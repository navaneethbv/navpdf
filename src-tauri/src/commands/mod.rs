pub mod actions;
pub mod engine;
pub mod export;
pub mod lifecycle;
pub mod open_queue;
mod recovery;
pub mod rename;
pub mod trust;

use crate::{
    engine::redact,
    filesystem, logging, security,
    signatures::{LibraryListing, SignatureAsset, SignatureStore},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, Emitter, Manager, State, WebviewWindow,
};
use tempfile::NamedTempFile;
use url::Url;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ThemeOverrides {
    pub background: Option<String>,
    pub accent: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    pub tour_completed: bool,
    pub show_startup_tips: bool,
    pub theme: String,
    pub light_palette: String,
    pub dark_palette: String,
    pub light_overrides: ThemeOverrides,
    pub dark_overrides: ThemeOverrides,
    pub default_zoom: String,
    pub layout: String,
    pub remember_page: bool,
    pub autosave: bool,
    pub recent_files: bool,
    pub network_access: bool,
    pub save_behavior: String,
    pub confirm_on_delete: bool,
    pub annotation_color: String,
    pub annotation_stroke_width: f32,
    pub ocr_language: String,
    pub ocr_scope: String,
    pub page_colors: String,
    pub page_foreground: String,
    pub page_background: String,
    pub reload_changed_files: bool,
    pub reopen_session: bool,
    /// Colour, width and opacity new annotations of each kind start with.
    pub annotation_defaults: std::collections::BTreeMap<String, AnnotationDefault>,
    /// Guided actions the user saved.
    pub actions: Vec<actions::SavedAction>,
    /// How many recent files to keep, from 0 to `MAX_RECENTS`.
    pub recent_limit: u32,
    /// Reopen a file at the page, zoom and layout it was last shown with.
    pub restore_last_view: bool,
    /// Keep a drawing tool selected after each shape.
    pub keep_annotation_tool: bool,
    /// Tools pinned to the toolbar, in order.
    pub pinned_tools: Vec<String>,
    /// "system" (Apple Vision) or "tesseract", an installed program run for each page.
    pub ocr_engine: String,
    /// The Tesseract program's full path, or empty to find `tesseract` on the search path.
    pub tesseract_path: String,
    /// Tesseract language codes such as "eng" or "eng+deu".
    pub tesseract_language: String,
    /// Rulers along the top and left of the page area.
    pub show_rulers: bool,
    /// Outline each page's own art, trim and bleed boxes on screen.
    pub show_page_boxes: bool,
    /// Show a reminder when a document has fillable fields.
    pub show_form_reminder: bool,
    /// Escape ends a presentation; when off, only Command-L or Control-L ends it.
    pub present_escape_ends: bool,
    /// Seconds between pages when presenting; 0 waits for a click.
    pub present_advance: u32,
    /// Go back to the first page after the last when presenting.
    pub present_loop: bool,
}

/// Seconds between pages a presentation can advance by itself; 0 waits for a click.
pub const PRESENT_ADVANCE_SECONDS: [u32; 7] = [0, 3, 5, 10, 20, 30, 60];
/// The most recent files that can be kept.
pub const MAX_RECENTS: u32 = 50;
/// The most files whose last view is remembered.
pub const MAX_VIEWS: usize = 100;

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationDefault {
    pub color: String,
    pub width: f32,
    pub opacity: f32,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            tour_completed: false,
            show_startup_tips: true,
            theme: "system".into(),
            light_palette: "default".into(),
            dark_palette: "default".into(),
            light_overrides: ThemeOverrides::default(),
            dark_overrides: ThemeOverrides::default(),
            default_zoom: "page-fit".into(),
            layout: "continuous".into(),
            remember_page: true,
            autosave: true,
            recent_files: true,
            network_access: false,
            save_behavior: "ask".into(),
            confirm_on_delete: true,
            annotation_color: "#f5cf58".into(),
            annotation_stroke_width: 2.0,
            ocr_language: "en-US".into(),
            ocr_scope: "current".into(),
            page_colors: "off".into(),
            page_foreground: "#000000".into(),
            page_background: "#ffffff".into(),
            reload_changed_files: true,
            reopen_session: false,
            annotation_defaults: std::collections::BTreeMap::new(),
            actions: Vec::new(),
            recent_limit: 15,
            restore_last_view: true,
            keep_annotation_tool: false,
            pinned_tools: Vec::new(),
            ocr_engine: "system".into(),
            tesseract_path: String::new(),
            tesseract_language: "eng".into(),
            show_rulers: false,
            show_page_boxes: false,
            show_form_reminder: true,
            present_escape_ends: true,
            present_advance: 0,
            present_loop: false,
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub opened_at: u64,
    pub page: u32,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalData {
    pub preferences: Preferences,
    pub recents: Vec<Recent>,
    /// Documents open when NavPDF last closed, kept only while session reopening is on.
    #[serde(default)]
    pub session: Vec<lifecycle::SessionEntry>,
    /// The last view of recently shown files, newest first, kept while view restoring is on.
    #[serde(default)]
    pub views: Vec<ViewRecord>,
}

/// How a file was last shown: its page, zoom and page layout.
#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LastView {
    pub page: u32,
    pub zoom: String,
    pub layout: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewRecord {
    pub path: PathBuf,
    #[serde(flatten)]
    pub view: LastView,
}

/// Zoom values the viewer accepts: named fits or a scale from 10% to 1000%.
fn valid_zoom(zoom: &str) -> bool {
    ["page-fit", "page-width", "page-actual", "auto"].contains(&zoom)
        || zoom
            .parse::<f64>()
            .is_ok_and(|scale| scale.is_finite() && (0.1..=10.0).contains(&scale))
}

/// Validate a view before it is stored or applied.
pub fn validate_view(view: &LastView) -> Result<(), String> {
    if view.page == 0
        || !valid_zoom(&view.zoom)
        || !["continuous", "single", "spread"].contains(&view.layout.as_str())
    {
        return Err("Invalid view.".into());
    }
    Ok(())
}

/// Record a file's view, newest first, keeping at most `MAX_VIEWS` files.
pub fn record_view(views: &mut Vec<ViewRecord>, path: PathBuf, view: LastView) {
    views.retain(|record| record.path != path);
    views.insert(0, ViewRecord { path, view });
    views.truncate(MAX_VIEWS);
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub name: String,
    pub size: u64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionInfo {
    pub revision_id: String,
    pub page_count: u32,
    pub timestamp: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionStatus {
    pub current_revision_id: String,
    pub saved_revision_id: String,
    pub page_count: u32,
    pub is_dirty: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRevisionResult {
    pub revision_id: String,
    pub page_count: u32,
    pub size: u64,
}

pub struct Opened {
    pub file: Mutex<File>,
    pub _snapshot: NamedTempFile,
    pub working_file: Mutex<Option<NamedTempFile>>,
    pub source: Mutex<(PathBuf, Vec<u8>)>,
    pub length: Mutex<u64>,
    pub name: Mutex<String>,
    pub current_revision: Mutex<RevisionInfo>,
    pub saved_revision: Mutex<String>,
    /// Set after unlocking an encrypted document: no recovery copy or working file is written.
    pub sensitive: Mutex<bool>,
    /// Set after redaction or unlocking so a plain Save cannot overwrite the source.
    pub force_save_as: Mutex<bool>,
    /// Set when the source file was encrypted when opened.
    pub source_encrypted: Mutex<bool>,
    pub redaction_audit: Mutex<RedactionAudit>,
    /// Size and modification time of the source when it was last known to match `source`.
    pub stamp: Mutex<Option<lifecycle::SourceStamp>>,
    /// The page last shown, for reopening the session.
    pub page: Mutex<u32>,
    /// Opening order, so a reopened session keeps its document order.
    pub sequence: u64,
}
/// Redaction audits that a save must pass, because the renderer re-serializes redacted output.
#[derive(Default)]
pub struct RedactionAudit {
    /// Regions and terms of redactions whose output was committed; cleared by a successful save.
    pub armed: Option<redact::AuditSpec>,
    /// SHA-256 of the latest redacted output and its audit, until those bytes are committed.
    pub candidate: Option<(Vec<u8>, redact::AuditSpec)>,
}
pub struct AppState {
    pub documents: Mutex<HashMap<String, Arc<Opened>>>,
    pub local: Mutex<LocalData>,
    pub root: PathBuf,
    pub dirty: Mutex<bool>,
    pub saving: Mutex<bool>,
    pub engine: engine::EngineState,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTokenEvent {
    pub token: Option<String>,
    pub error: Option<String>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Descriptor {
    pub unsaved: bool,
    pub id: String,
    pub name: String,
    pub size: u64,
    pub revision_id: String,
    /// How this file was last shown, when view restoring is on and it was shown before.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_view: Option<LastView>,
}
fn time() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|t| t.as_secs())
        .unwrap_or(0)
}
fn document(state: &AppState, id: &str) -> Result<Arc<Opened>, String> {
    state
        .documents
        .lock()
        .map_err(|_| "Document state unavailable.")?
        .get(id)
        .cloned()
        .ok_or("This document is no longer open.".into())
}
pub fn refuse_plaintext_overwrite(doc: &Opened, target: &std::path::Path) -> Result<(), String> {
    let sensitive = *doc
        .sensitive
        .lock()
        .map_err(|_| "Document state unavailable.")?;
    let source_encrypted = *doc
        .source_encrypted
        .lock()
        .map_err(|_| "Document state unavailable.")?;
    if !sensitive && !source_encrypted {
        return Ok(());
    }
    let (source, _) = doc
        .source
        .lock()
        .map_err(|_| "Document state unavailable.")?
        .clone();
    if filesystem::same_file(&source, target) {
        return Err("This document was opened from an encrypted file. Choose a different name to save an unencrypted copy.".into());
    }
    Ok(())
}
/// The name proposed for a copy with applied redactions: `contract.pdf` gives
/// `contract_Redacted.pdf`, and a name that already ends in `_Redacted` is kept.
pub fn redacted_name(name: &str) -> String {
    let path = std::path::Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.is_empty())
        .unwrap_or("Document");
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("pdf");
    if stem.ends_with("_Redacted") {
        format!("{stem}.{extension}")
    } else {
        format!("{stem}_Redacted.{extension}")
    }
}
fn opened(state: &AppState, path: PathBuf, remember: bool) -> Result<Descriptor, String> {
    // Taken before the snapshot, so a change during it is reported later rather than missed.
    let stamp = lifecycle::stamp(&path);
    let (snapshot, hash, length) = filesystem::snapshot(&path)?;
    let file = snapshot
        .reopen()
        .map_err(|_| "Unable to open working copy.")?;
    let source_encrypted = match lopdf::Document::load(snapshot.path()) {
        Ok(doc) => doc.is_encrypted(),
        Err(_) => fs::read(snapshot.path())
            .map(|b| b.windows(8).any(|w| w == b"/Encrypt"))
            .unwrap_or(false),
    };
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Document.pdf".into());
    let id = uuid::Uuid::new_v4().to_string();
    let revision_id = uuid::Uuid::new_v4().to_string();
    let entry = Arc::new(Opened {
        file: Mutex::new(file),
        _snapshot: snapshot,
        working_file: Mutex::new(None),
        source: Mutex::new((path.clone(), hash)),
        length: Mutex::new(length),
        name: Mutex::new(name.clone()),
        current_revision: Mutex::new(RevisionInfo {
            revision_id: revision_id.clone(),
            page_count: 0,
            timestamp: time(),
        }),
        saved_revision: Mutex::new(revision_id.clone()),
        sensitive: Mutex::new(false),
        force_save_as: Mutex::new(false),
        source_encrypted: Mutex::new(source_encrypted),
        redaction_audit: Mutex::new(RedactionAudit::default()),
        stamp: Mutex::new(stamp),
        page: Mutex::new(1),
        sequence: lifecycle::next_sequence(),
    });
    state
        .documents
        .lock()
        .map_err(|_| "Document state unavailable.")?
        .insert(id.clone(), entry);
    let last_view = {
        let local = state.local.lock().map_err(|_| "Settings unavailable.")?;
        local
            .preferences
            .restore_last_view
            .then(|| local.views.iter().find(|record| record.path == path))
            .flatten()
            .map(|record| record.view.clone())
    };
    if remember {
        let mut local = state.local.lock().map_err(|_| "Settings unavailable.")?;
        if local.preferences.recent_files {
            let page = local
                .recents
                .iter()
                .find(|r| r.path == path)
                .map(|r| r.page)
                .unwrap_or(1);
            local.recents.retain(|r| r.path != path);
            local.recents.insert(
                0,
                Recent {
                    id: uuid::Uuid::new_v4().to_string(),
                    name: name.clone(),
                    path,
                    opened_at: time(),
                    page,
                },
            );
            let limit = local.preferences.recent_limit as usize;
            local.recents.truncate(limit);
            filesystem::private_json(&state.root.join("settings.json"), &*local)?;
        }
    }
    logging::record(&state.root, "open_document", false);
    Ok(Descriptor {
        unsaved: false,
        id,
        name,
        size: length,
        revision_id,
        last_view,
    })
}
// Generated documents have no user-selected destination. Keep the source
// private and force the first save through the native Save As picker.
fn imported(state: &AppState, bytes: &[u8], name: String) -> Result<Descriptor, String> {
    if bytes.is_empty() || bytes.len() as u64 > filesystem::MAX_FILE_BYTES {
        return Err("Choose a PDF smaller than 1 GB.".into());
    }
    let mut input = NamedTempFile::new().map_err(|_| "Unable to create a private working copy.")?;
    input
        .write_all(bytes)
        .map_err(|_| "Unable to import PDF. Check free disk space.")?;
    let mut descriptor = opened(state, input.path().to_path_buf(), false)?;
    let doc = document(state, &descriptor.id)?;
    let mut source = doc
        .source
        .lock()
        .map_err(|_| "Document state unavailable.")?;
    source.0 = doc._snapshot.path().to_path_buf();
    *doc.name.lock().map_err(|_| "Document state unavailable.")? = name.clone();
    descriptor.name = name;
    descriptor.unsaved = true;
    Ok(descriptor)
}

#[tauri::command]
pub async fn import_document(app: AppHandle, request: Request<'_>) -> Result<Descriptor, String> {
    let bytes = payload(&request)?;
    let name: String = serde_json::from_str(&header(&request, "x-document-name")?)
        .map_err(|_| "Invalid document name.")?;
    let name = std::path::Path::new(&name)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("Untitled.pdf")
        .to_owned();
    tauri::async_runtime::spawn_blocking(move || imported(&app.state::<AppState>(), &bytes, name))
        .await
        .map_err(|_| "Importing the PDF failed.")?
}

#[tauri::command]
pub async fn open_document(app: AppHandle) -> Result<Option<Descriptor>, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .add_filter("PDF", &["pdf"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let path = file.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || opened(&app.state::<AppState>(), path, true))
        .await
        .map_err(|_| "Opening the PDF failed.")?
        .map(Some)
}

fn is_pdf_path(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
}

/// Retain operating-system requests until the renderer opens or dismisses them.
/// Source paths stay native; notifications only wake the renderer's queue reader.
pub fn register_open_paths(app: &AppHandle, paths: Vec<PathBuf>) {
    let result = app
        .state::<open_queue::PendingOpenRequests>()
        .0
        .lock()
        .map_err(|_| "Open queue unavailable.".to_string())
        .and_then(|mut queue| queue.push(paths));
    let event = match result {
        Ok(_) => OpenTokenEvent {
            token: None,
            error: None,
        },
        Err(error) => OpenTokenEvent {
            token: None,
            error: Some(error),
        },
    };
    let _ = app.emit("open-token", event);
}

#[tauri::command]
pub fn pending_open_requests(
    state: State<open_queue::PendingOpenRequests>,
) -> Result<Vec<open_queue::OpenRequest>, String> {
    Ok(state
        .0
        .lock()
        .map_err(|_| "Open queue unavailable.")?
        .pending())
}

#[tauri::command]
pub fn dismiss_open_request(
    state: State<open_queue::PendingOpenRequests>,
    token: String,
) -> Result<(), String> {
    state
        .0
        .lock()
        .map_err(|_| "Open queue unavailable.")?
        .dismiss(&token);
    Ok(())
}

#[tauri::command]
pub async fn open_document_from_token(app: AppHandle, token: String) -> Result<Descriptor, String> {
    let path = app
        .state::<open_queue::PendingOpenRequests>()
        .0
        .lock()
        .map_err(|_| "Open queue unavailable.")?
        .take(&token)?;
    if !is_pdf_path(&path) {
        return Err("Only PDF files can be opened.".into());
    }
    tauri::async_runtime::spawn_blocking(move || opened(&app.state::<AppState>(), path, true))
        .await
        .map_err(|_| "Opening the PDF failed.")?
}

pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| "Malformed external link.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") {
        return Err("Only http, https, and mailto links can be opened.".into());
    }
    Ok(parsed.to_string())
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let url = validate_external_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let result = std::process::Command::new("open").arg(&url).status();
        #[cfg(target_os = "windows")]
        let result = std::process::Command::new("explorer").arg(&url).status();
        #[cfg(all(unix, not(target_os = "macos")))]
        let result = std::process::Command::new("xdg-open").arg(&url).status();
        #[cfg(not(any(unix, target_os = "windows")))]
        let result: std::io::Result<std::process::ExitStatus> =
            Err(std::io::Error::other("unsupported platform"));
        result
            .map_err(|_| "The system could not open this link.".to_string())?
            .success()
            .then_some(())
            .ok_or_else(|| "The system could not open this link.".to_string())
    })
    .await
    .map_err(|_| "The system link task failed.".to_string())?
}
#[tauri::command]
pub async fn open_recent(app: AppHandle, id: String) -> Result<Descriptor, String> {
    let path = app
        .state::<AppState>()
        .local
        .lock()
        .map_err(|_| "Settings unavailable.")?
        .recents
        .iter()
        .find(|r| r.id == id)
        .map(|r| r.path.clone())
        .ok_or("This recent document is no longer available.")?;
    tauri::async_runtime::spawn_blocking(move || opened(&app.state::<AppState>(), path, true))
        .await
        .map_err(|_| "Opening the PDF failed.")?
}
#[tauri::command]
pub async fn read_range(
    app: AppHandle,
    id: String,
    begin: u64,
    end: u64,
) -> Result<Response, String> {
    let doc = document(&app.state::<AppState>(), &id)?;
    let length = *doc.length.lock().map_err(|_| "Document is busy.")?;
    if !security::valid_range(begin, end, length) {
        return Err("Invalid PDF byte range.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut file = doc.file.lock().map_err(|_| "Document is busy.")?;
        file.seek(SeekFrom::Start(begin))
            .map_err(|_| "Unable to read PDF range.")?;
        let mut bytes = vec![0; (end - begin) as usize];
        file.read_exact(&mut bytes)
            .map_err(|_| "Unable to read PDF range.")?;
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|_| "Unable to read PDF.")?
}
#[tauri::command]
pub fn close_document(state: State<AppState>, id: String) -> Result<(), String> {
    state
        .documents
        .lock()
        .map_err(|_| "Document state unavailable.")?
        .remove(&id);
    Ok(())
}
fn header(request: &Request<'_>, name: &str) -> Result<String, String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(String::from)
        .ok_or("Invalid save request.".into())
}
fn payload(request: &Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        InvokeBody::Raw(bytes) if bytes.len() as u64 <= filesystem::MAX_FILE_BYTES => {
            Ok(bytes.clone())
        }
        _ => Err("Invalid PDF save payload.".into()),
    }
}
#[tauri::command]
pub async fn save_document(
    app: AppHandle,
    request: Request<'_>,
) -> Result<Option<SaveResult>, String> {
    let id = header(&request, "x-document-id")?;
    let save_as = header(&request, "x-save-as")? == "true";
    let pages: u32 = header(&request, "x-page-count")?
        .parse()
        .map_err(|_| "Invalid page count.")?;
    let bytes = payload(&request)?;
    let doc = document(&app.state::<AppState>(), &id)?;
    {
        let state = app.state::<AppState>();
        let mut saving = state.saving.lock().map_err(|_| "Save state unavailable.")?;
        if *saving {
            return Err("A save is already in progress.".into());
        }
        *saving = true;
    }
    let result = async {
        let (source, hash) = doc
            .source
            .lock()
            .map_err(|_| "Document state unavailable.")?
            .clone();
        let current_name = doc
            .name
            .lock()
            .map(|n| n.clone())
            .unwrap_or_else(|_| "Document.pdf".into());
        let force_save_as = doc.force_save_as.lock().map(|flag| *flag).unwrap_or(true);
        let sensitive = *doc
            .sensitive
            .lock()
            .map_err(|_| "Document state unavailable.")?;
        let source_encrypted = *doc
            .source_encrypted
            .lock()
            .map_err(|_| "Document state unavailable.")?;
        let armed_audit = doc
            .redaction_audit
            .lock()
            .map_err(|_| "Document state unavailable.")?
            .armed
            .clone();
        // A copy with applied redactions is proposed under its own name, so the picker does
        // not start on the unredacted original.
        let proposed_name = if armed_audit.is_some() {
            redacted_name(&current_name)
        } else {
            current_name.clone()
        };
        let suggested_name = if sensitive || source_encrypted {
            let stem = std::path::Path::new(&proposed_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Document");
            format!("{stem}-unlocked.pdf")
        } else {
            proposed_name
        };
        let target = if save_as
            || force_save_as
            || sensitive
            || source_encrypted
            || source == doc._snapshot.path()
            || recovery::entry_for(&app.state::<AppState>().root, &source).is_some()
        {
            let Some(file) = rfd::AsyncFileDialog::new()
                .add_filter("PDF", &["pdf"])
                .set_file_name(&suggested_name)
                .save_file()
                .await
            else {
                return Ok(None);
            };
            let chosen = file.path().to_path_buf();
            // Another spelling of the open file is the open file, so it is checked as one.
            if filesystem::same_file(&chosen, &source) {
                source.clone()
            } else {
                chosen
            }
        } else {
            source.clone()
        };
        refuse_plaintext_overwrite(&doc, &target)?;
        let check = if target == source {
            Some(hash)
        } else if target.exists() {
            Some(filesystem::fingerprint(&target)?)
        } else {
            None
        };
        let worker_app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let new_hash =
                filesystem::atomic_save_with(&target, &bytes, check.as_deref(), |candidate| {
                    filesystem::validate_pdf(candidate, pages)?;
                    verify_redactions(candidate, armed_audit.as_ref())
                })?;
            *doc.source
                .lock()
                .map_err(|_| "Document state unavailable.")? = (target.clone(), new_hash);
            if let Ok(mut stamp) = doc.stamp.lock() {
                *stamp = lifecycle::stamp(&target);
            }
            let target_name = target
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "Document.pdf".into());
            if let Ok(mut name_guard) = doc.name.lock() {
                *name_guard = target_name.clone();
            }
            if let Ok(mut flag) = doc.force_save_as.lock() {
                *flag = false;
            }
            if target != source {
                if let Ok(mut enc_guard) = doc.source_encrypted.lock() {
                    *enc_guard = false;
                }
            }
            let size = bytes.len() as u64;
            let state = worker_app.state::<AppState>();
            if let Ok(mut local) = state.local.lock() {
                if local.preferences.recent_files {
                    let page = local
                        .recents
                        .iter()
                        .find(|r| r.path == source || r.path == target)
                        .map(|r| r.page)
                        .unwrap_or(1);
                    local.recents.retain(|r| r.path != target);
                    local.recents.insert(
                        0,
                        Recent {
                            id: uuid::Uuid::new_v4().to_string(),
                            name: target_name.clone(),
                            path: target.clone(),
                            opened_at: time(),
                            page,
                        },
                    );
                    let limit = local.preferences.recent_limit as usize;
                    local.recents.truncate(limit);
                    let _ = filesystem::private_json(&state.root.join("settings.json"), &*local);
                }
            }
            retire_recovery(&state.root, &id, &source);
            if let Ok(mut audit) = doc.redaction_audit.lock() {
                audit.armed = None;
            }
            if let Ok(mut saved_guard) = doc.saved_revision.lock() {
                if let Ok(rev_guard) = doc.current_revision.lock() {
                    *saved_guard = rev_guard.revision_id.clone();
                }
            }
            logging::record(&state.root, "save_document", false);
            Ok(Some(SaveResult {
                name: target_name,
                size,
            }))
        })
        .await
        .map_err(|_| "Saving failed. The original file is unchanged.")?
    }
    .await;
    if let Ok(mut saving) = app.state::<AppState>().saving.lock() {
        *saving = false;
    }
    if result.is_err() {
        logging::record(&app.state::<AppState>().root, "save_document", true);
    }
    result
}

#[tauri::command]
pub async fn commit_working_revision(
    app: AppHandle,
    request: Request<'_>,
) -> Result<CommitRevisionResult, String> {
    let id = header(&request, "x-document-id")?;
    let base_revision_id = header(&request, "x-base-revision-id")?;
    let pages: u32 = header(&request, "x-page-count")?
        .parse()
        .map_err(|_| "Invalid page count.")?;
    let bytes = payload(&request)?;
    let doc = document(&app.state::<AppState>(), &id)?;

    tauri::async_runtime::spawn_blocking(move || {
        let result = commit_revision(&doc, &base_revision_id, &bytes, pages)?;
        *app.state::<AppState>()
            .dirty
            .lock()
            .map_err(|_| "Document state unavailable.")? = true;
        Ok(result)
    })
    .await
    .map_err(|_| "Failed to commit revision.")?
}

fn commit_revision(
    doc: &Opened,
    base_revision_id: &str,
    bytes: &[u8],
    pages: u32,
) -> Result<CommitRevisionResult, String> {
    filesystem::validate_pdf_structure(bytes, pages).map_err(|err| err.for_commit())?;

    // Keep the base check and publication under one lock so competing commits cannot both succeed.
    let mut current = doc
        .current_revision
        .lock()
        .map_err(|_| "Revision state unavailable.")?;
    if current.revision_id != base_revision_id {
        return Err("Stale base revision. The document has been modified elsewhere.".into());
    }
    let sensitive = *doc
        .sensitive
        .lock()
        .map_err(|_| "Document state unavailable.")?;
    let mut working = doc.working_file.lock().map_err(|_| "Document is busy.")?;
    let candidate = if sensitive {
        None
    } else {
        let mut temp = NamedTempFile::new()
            .map_err(|_| "Unable to create working revision temporary file.")?;
        temp.write_all(bytes)
            .map_err(|_| "Unable to write revision bytes.")?;
        temp.as_file()
            .sync_all()
            .map_err(|_| "Unable to flush revision bytes.")?;
        Some(temp)
    };
    let revision_id = uuid::Uuid::new_v4().to_string();
    *working = candidate;
    *current = RevisionInfo {
        revision_id: revision_id.clone(),
        page_count: pages,
        timestamp: time(),
    };
    promote_redaction_audit(doc, bytes)?;
    // doc.file and doc.length belong to the immutable source range transport.
    Ok(CommitRevisionResult {
        revision_id,
        page_count: pages,
        size: bytes.len() as u64,
    })
}

/// Arms the save-time redaction audit once the committed bytes are the audited redaction
/// output, so a failed attach never blocks saving the unredacted document.
fn promote_redaction_audit(doc: &Opened, bytes: &[u8]) -> Result<(), String> {
    let mut audit = doc
        .redaction_audit
        .lock()
        .map_err(|_| "Document state unavailable.")?;
    let committed = audit
        .candidate
        .as_ref()
        .is_some_and(|(hash, _)| hash.as_slice() == Sha256::digest(bytes).as_slice());
    if let Some((_, spec)) = committed.then(|| audit.candidate.take()).flatten() {
        match audit.armed.as_mut() {
            Some(armed) => armed.merge(spec),
            None => audit.armed = Some(spec),
        }
    }
    Ok(())
}

/// Re-runs armed redaction audits on bytes about to replace a file on disk.
fn verify_redactions(bytes: &[u8], audit: Option<&redact::AuditSpec>) -> Result<(), String> {
    let Some(spec) = audit else {
        return Ok(());
    };
    if redact::audit(bytes, &spec.regions, &spec.labels, &spec.terms)?.passed {
        Ok(())
    } else {
        Err("Saving was blocked because this copy no longer passes the redaction audit: content was found inside a redacted area or a redaction term is present again. The file on disk is unchanged.".into())
    }
}

#[tauri::command]
pub async fn get_revision(app: AppHandle, id: String) -> Result<RevisionStatus, String> {
    let state = app.state::<AppState>();
    let doc = document(&state, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let current = doc
            .current_revision
            .lock()
            .map_err(|_| "Revision state unavailable.")?;
        let saved = doc
            .saved_revision
            .lock()
            .map_err(|_| "Saved revision state unavailable.")?;
        Ok(RevisionStatus {
            current_revision_id: current.revision_id.clone(),
            saved_revision_id: saved.clone(),
            page_count: current.page_count,
            is_dirty: current.revision_id != *saved,
        })
    })
    .await
    .map_err(|_| "The revision state could not be read.")?
}
#[tauri::command]
pub fn local_state(state: State<AppState>) -> Result<serde_json::Value, String> {
    let recoveries = recovery::list(&state.root);
    let local = state.local.lock().map_err(|_| "Settings unavailable.")?;
    Ok(serde_json::json!({
        "preferences": local.preferences,
        "recents": local.recents.iter().map(|r| serde_json::json!({
            "id": r.id,
            "name": r.name,
            "openedAt": r.opened_at,
            "page": r.page,
        })).collect::<Vec<_>>(),
        "recoveries": recoveries,
    }))
}
#[tauri::command]
pub fn save_preferences(state: State<AppState>, preferences: Preferences) -> Result<(), String> {
    persist_preferences(&state, preferences)
}

fn persist_preferences(state: &AppState, mut preferences: Preferences) -> Result<(), String> {
    const PALETTES: [&str; 15] = [
        "default", "amber", "coral", "ocean", "violet", "acrobat", "midnight", "graphite", "rose",
        "crimson", "mint", "teal", "lime", "sepia", "slate",
    ];
    if !PALETTES.contains(&preferences.light_palette.as_str())
        || !PALETTES.contains(&preferences.dark_palette.as_str())
    {
        return Err("Invalid color palette.".into());
    }
    if !["system", "light", "dark"].contains(&preferences.theme.as_str())
        || !["continuous", "single", "spread"].contains(&preferences.layout.as_str())
    {
        return Err("Invalid preference value.".into());
    }
    if !["page-fit", "page-width", "1", "1.5", "2"].contains(&preferences.default_zoom.as_str()) {
        return Err("Invalid default zoom.".into());
    }
    if !["ask", "save-as"].contains(&preferences.save_behavior.as_str())
        || !["current", "all"].contains(&preferences.ocr_scope.as_str())
        || !(1.0..=20.0).contains(&preferences.annotation_stroke_width)
    {
        return Err("Invalid preference value.".into());
    }
    const PAGE_COLORS: [&str; 6] = [
        "off",
        "white-on-black",
        "yellow-on-black",
        "green-on-black",
        "black-on-white",
        "custom",
    ];
    if !PAGE_COLORS.contains(&preferences.page_colors.as_str()) {
        return Err("Invalid preference value.".into());
    }
    const ANNOTATION_KINDS: [&str; 8] = [
        "Square", "Circle", "Line", "Arrow", "Cloud", "Callout", "Polygon", "PolyLine",
    ];
    for (kind, default) in &preferences.annotation_defaults {
        if !ANNOTATION_KINDS.contains(&kind.as_str())
            || !(0.5..=20.0).contains(&default.width)
            || !(0.1..=1.0).contains(&default.opacity)
        {
            return Err("Invalid annotation default.".into());
        }
    }
    actions::validate(&preferences.actions)?;
    let custom = [&preferences.light_overrides, &preferences.dark_overrides]
        .into_iter()
        .flat_map(|overrides| [&overrides.background, &overrides.accent])
        .flatten()
        .chain([
            &preferences.annotation_color,
            &preferences.page_foreground,
            &preferences.page_background,
        ])
        .chain(
            preferences
                .annotation_defaults
                .values()
                .map(|default| &default.color),
        );
    for color in custom {
        if color.len() != 7
            || !color.starts_with('#')
            || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
        {
            return Err("Custom colors must use six-digit hexadecimal values.".into());
        }
    }
    if preferences.recent_limit > MAX_RECENTS
        || !PRESENT_ADVANCE_SECONDS.contains(&preferences.present_advance)
    {
        return Err("Invalid preference value.".into());
    }
    let mut seen = std::collections::HashSet::new();
    if preferences.pinned_tools.len() > 12
        || !preferences.pinned_tools.iter().all(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && seen.insert(id.clone())
        })
    {
        return Err("Invalid pinned tools.".into());
    }
    if !["system", "tesseract"].contains(&preferences.ocr_engine.as_str())
        || !crate::ocr::tesseract::valid_language(&preferences.tesseract_language)
        || preferences.tesseract_path.len() > 4096
        || (!preferences.tesseract_path.is_empty()
            && !std::path::Path::new(&preferences.tesseract_path).is_absolute())
    {
        return Err("Invalid OCR engine settings.".into());
    }
    preferences.network_access = false;
    let mut local = state.local.lock().map_err(|_| "Settings unavailable.")?;
    let mut candidate = local.clone();
    candidate.preferences = preferences;
    if !candidate.preferences.recent_files {
        candidate.recents.clear();
    }
    candidate
        .recents
        .truncate(candidate.preferences.recent_limit as usize);
    if !candidate.preferences.restore_last_view {
        candidate.views.clear();
    }
    filesystem::private_json(&state.root.join("settings.json"), &candidate)?;
    *local = candidate;
    Ok(())
}
#[tauri::command]
pub fn clear_recents(state: State<AppState>) -> Result<(), String> {
    persist_cleared_recents(&state)
}

fn persist_cleared_recents(state: &AppState) -> Result<(), String> {
    let mut local = state.local.lock().map_err(|_| "Settings unavailable.")?;
    let mut candidate = local.clone();
    candidate.recents.clear();
    filesystem::private_json(&state.root.join("settings.json"), &candidate)?;
    *local = candidate;
    Ok(())
}
/// Remember how a saved file is shown, so opening it again restores the view.
#[tauri::command]
pub fn remember_view(state: State<AppState>, id: String, view: LastView) -> Result<(), String> {
    validate_view(&view)?;
    let doc = document(&state, &id)?;
    // Imported documents have no file of the user's yet; their private source is not recorded.
    if *doc
        .force_save_as
        .lock()
        .map_err(|_| "Document unavailable.")?
    {
        return Ok(());
    }
    let source = doc
        .source
        .lock()
        .map_err(|_| "Document unavailable.")?
        .0
        .clone();
    let mut local = state.local.lock().map_err(|_| "Settings unavailable.")?;
    if !local.preferences.restore_last_view {
        return Ok(());
    }
    if local
        .views
        .first()
        .is_some_and(|record| record.path == source && record.view == view)
    {
        return Ok(());
    }
    record_view(&mut local.views, source, view);
    filesystem::private_json(&state.root.join("settings.json"), &*local)
}
#[tauri::command]
pub fn remember_page(state: State<AppState>, id: String, page: u32) -> Result<(), String> {
    record_page(&state, &id, page)
}
fn record_page(state: &AppState, id: &str, page: u32) -> Result<(), String> {
    let page = page.max(1);
    let doc = document(state, id)?;
    *doc.page.lock().map_err(|_| "Document unavailable.")? = page;
    let source = doc
        .source
        .lock()
        .map_err(|_| "Document unavailable.")?
        .0
        .clone();
    let mut local = state.local.lock().map_err(|_| "Settings unavailable.")?;
    if local.preferences.remember_page {
        if let Some(recent) = local.recents.iter_mut().find(|r| r.path == source) {
            recent.page = page;
        }
        filesystem::private_json(&state.root.join("settings.json"), &*local)?;
    }
    Ok(())
}
#[tauri::command]
pub async fn write_recovery(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let id = header(&request, "x-document-id")?;
    let pages: u32 = header(&request, "x-page-count")?
        .parse()
        .map_err(|_| "Invalid recovery page count.")?;
    let bytes = payload(&request)?;
    let doc = document(&app.state::<AppState>(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let autosave = state
            .local
            .lock()
            .map_err(|_| "Settings unavailable.")?
            .preferences
            .autosave;
        store_recovery(&state.root, &id, &doc, pages, &bytes, autosave)
    })
    .await
    .map_err(|_| "Recovery could not be saved.")?
}
#[tauri::command]
pub async fn open_recovery(app: AppHandle, id: String) -> Result<Descriptor, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let path = recovery::path_for(&state.root, &id)?;
        opened(&state, path, false)
    })
    .await
    .map_err(|_| "Recovery could not be opened.")?
}
#[tauri::command]
pub fn discard_recovery(state: State<AppState>, id: String) -> Result<(), String> {
    recovery::discard(&state.root, &id)
}

/// Writes one document's recovery copy unless its session is sensitive or autosave is off.
fn store_recovery(
    root: &std::path::Path,
    id: &str,
    doc: &Opened,
    pages: u32,
    bytes: &[u8],
    autosave: bool,
) -> Result<(), String> {
    if doc.sensitive.lock().map(|flag| *flag).unwrap_or(true) {
        // Never leave decrypted recovery copies of encrypted documents.
        return recovery::discard(root, id);
    }
    if !autosave {
        return Ok(());
    }
    let name = doc
        .name
        .lock()
        .map(|name| name.clone())
        .unwrap_or_else(|_| "Document.pdf".into());
    let entry = recovery::RecoveryEntry {
        id: id.to_owned(),
        name,
        pages,
        saved_at: time(),
    };
    recovery::write(root, &entry, bytes)
}

/// Removes a saved document's own recovery entry and, when the document was opened from a
/// recovery copy, the entry it came from.
fn retire_recovery(root: &std::path::Path, id: &str, source: &std::path::Path) {
    let _ = recovery::discard(root, id);
    if let Some(entry) = recovery::entry_for(root, source) {
        let _ = recovery::discard(root, &entry);
    }
}
#[tauri::command]
pub fn mark_dirty(state: State<AppState>, dirty: bool) -> Result<(), String> {
    *state
        .dirty
        .lock()
        .map_err(|_| "Document state unavailable.")? = dirty;
    Ok(())
}
#[tauri::command]
pub fn close_window(window: WebviewWindow, state: State<AppState>) -> Result<(), String> {
    // A session that cannot be recorded must not stop the window from closing.
    let _ = lifecycle::record_session(&state);
    *state
        .dirty
        .lock()
        .map_err(|_| "Document state unavailable.")? = false;
    // Called only after the frontend's save/discard guard has completed.
    // Destroy bypasses CloseRequested, avoiding a second guard cycle.
    window
        .destroy()
        .map_err(|_| "Unable to close window.".into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSignatureRequest {
    pub name: String,
    #[serde(rename = "type")]
    pub asset_type: String,
    pub data_url: String,
}

#[tauri::command]
pub fn load_signatures(state: State<AppState>) -> Result<LibraryListing, String> {
    let store = SignatureStore::new(&state.root)?;
    store.list()
}

#[tauri::command]
pub fn save_signature(
    state: State<AppState>,
    request: SaveSignatureRequest,
) -> Result<SignatureAsset, String> {
    let store = SignatureStore::new(&state.root)?;
    store.save(request.name, request.asset_type, request.data_url)
}

#[tauri::command]
pub fn delete_signature(state: State<AppState>, id: String) -> Result<(), String> {
    let store = SignatureStore::new(&state.root)?;
    store.delete(&id)
}

#[tauri::command]
pub fn migrate_signatures(
    state: State<AppState>,
    items: Vec<SignatureAsset>,
) -> Result<Vec<SignatureAsset>, String> {
    let store = SignatureStore::new(&state.root)?;
    store.migrate(items)
}

pub fn emit_action(app: &AppHandle, action: &str) {
    let _ = app.emit("menu-action", action);
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::dictionary;

    fn view(page: u32, zoom: &str, layout: &str) -> LastView {
        LastView {
            page,
            zoom: zoom.into(),
            layout: layout.into(),
        }
    }

    #[test]
    fn last_views_are_validated_and_capped_newest_first() {
        assert!(validate_view(&view(3, "page-width", "single")).is_ok());
        assert!(validate_view(&view(1, "1.25", "continuous")).is_ok());
        assert!(validate_view(&view(0, "1", "continuous")).is_err());
        assert!(validate_view(&view(1, "11", "continuous")).is_err());
        assert!(validate_view(&view(1, "NaN", "continuous")).is_err());
        assert!(validate_view(&view(1, "1", "grid")).is_err());
        let mut views = Vec::new();
        for index in 0..(MAX_VIEWS + 5) {
            record_view(
                &mut views,
                PathBuf::from(format!("/f{index}.pdf")),
                view(1, "1", "single"),
            );
        }
        assert_eq!(views.len(), MAX_VIEWS);
        record_view(
            &mut views,
            PathBuf::from("/f50.pdf"),
            view(9, "page-fit", "spread"),
        );
        assert_eq!(views.len(), MAX_VIEWS);
        assert_eq!(views[0].path, PathBuf::from("/f50.pdf"));
        assert_eq!(views[0].view.page, 9);
        assert_eq!(
            views
                .iter()
                .filter(|r| r.path == std::path::Path::new("/f50.pdf"))
                .count(),
            1
        );
    }

    #[test]
    fn preferences_without_new_fields_keep_defaults() {
        let parsed: Preferences = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(parsed.recent_limit, 15);
        assert!(parsed.restore_last_view);
        assert!(!parsed.keep_annotation_tool);
        assert!(parsed.pinned_tools.is_empty());
        assert!(!parsed.show_rulers && !parsed.show_page_boxes);
        assert!(parsed.show_form_reminder && parsed.present_escape_ends);
        assert_eq!(parsed.present_advance, 0);
        let local: LocalData = serde_json::from_str(r#"{"preferences":{},"recents":[]}"#).unwrap();
        assert!(local.views.is_empty());
    }

    #[test]
    fn redacted_copies_are_proposed_under_a_suffixed_name() {
        assert_eq!(redacted_name("contract.pdf"), "contract_Redacted.pdf");
        assert_eq!(redacted_name("Résumé 日本.PDF"), "Résumé 日本_Redacted.PDF");
        assert_eq!(redacted_name("a.b.pdf"), "a.b_Redacted.pdf");
        assert_eq!(
            redacted_name("contract_Redacted.pdf"),
            "contract_Redacted.pdf"
        );
        assert_eq!(redacted_name("notes"), "notes_Redacted.pdf");
        assert_eq!(redacted_name(""), "Document_Redacted.pdf");
    }

    #[test]
    fn operating_system_open_tokens_accept_only_pdf_paths() {
        assert!(is_pdf_path(std::path::Path::new("report.PDF")));
        assert!(is_pdf_path(std::path::Path::new("/tmp/report.pdf")));
        assert!(!is_pdf_path(std::path::Path::new("report.pdf.exe")));
        assert!(!is_pdf_path(std::path::Path::new("report.txt")));
    }

    #[test]
    fn external_url_policy_allows_web_and_mail_links_only() {
        assert_eq!(
            validate_external_url(" https://example.org/a ").unwrap(),
            "https://example.org/a"
        );
        assert!(validate_external_url("mailto:person@example.org").is_ok());
        assert!(validate_external_url("file:///tmp/private.pdf").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn generated_document_owns_private_snapshot_and_requires_save_as() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState {
            documents: Mutex::new(HashMap::new()),
            local: Mutex::new(LocalData::default()),
            root: root.path().to_path_buf(),
            dirty: Mutex::new(false),
            saving: Mutex::new(false),
            engine: engine::EngineState::default(),
        };
        let bytes = b"%PDF-1.7\nprivate generated data";
        let descriptor = imported(&state, bytes, "Résumé-日本.pdf".into()).unwrap();
        assert!(descriptor.unsaved);
        assert_eq!(descriptor.name, "Résumé-日本.pdf");
        let doc = document(&state, &descriptor.id).unwrap();
        assert_eq!(doc.source.lock().unwrap().0, doc._snapshot.path());
        assert_eq!(fs::read(doc._snapshot.path()).unwrap(), bytes);
        assert!(state.local.lock().unwrap().recents.is_empty());
        assert!(imported(&state, b"", "empty.pdf".into()).is_err());
        assert!(imported(&state, b"not a PDF", "bad.pdf".into()).is_err());
    }

    #[test]
    fn revision_tracking_and_stale_base_rejection() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState {
            documents: Mutex::new(HashMap::new()),
            local: Mutex::new(LocalData::default()),
            root: root.path().to_path_buf(),
            dirty: Mutex::new(false),
            saving: Mutex::new(false),
            engine: engine::EngineState::default(),
        };
        let bytes = b"%PDF-1.7\nprivate generated data";
        let descriptor = imported(&state, bytes, "test.pdf".into()).unwrap();
        let initial_rev = descriptor.revision_id.clone();
        assert!(!initial_rev.is_empty());

        let doc = document(&state, &descriptor.id).unwrap();
        {
            let rev = doc.current_revision.lock().unwrap();
            assert_eq!(rev.revision_id, initial_rev);
            assert_eq!(*doc.saved_revision.lock().unwrap(), initial_rev);
        }

        let stale_base = "fake-base-revision-uuid";
        let current_rev_id = doc.current_revision.lock().unwrap().revision_id.clone();
        assert_ne!(current_rev_id, stale_base);

        let next_rev_id = uuid::Uuid::new_v4().to_string();
        *doc.current_revision.lock().unwrap() = RevisionInfo {
            revision_id: next_rev_id.clone(),
            page_count: 2,
            timestamp: time(),
        };
        assert_ne!(
            doc.current_revision.lock().unwrap().revision_id,
            *doc.saved_revision.lock().unwrap()
        );

        // Cargo tests must not depend on fixtures generated by npm's pretest hook.
        let mut pdf = lopdf::Document::with_version("1.7");
        let pages_id = pdf.new_object_id();
        let mut kids = Vec::new();
        for _ in 0..5 {
            let page_id = pdf.add_object(lopdf::dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            });
            kids.push(lopdf::Object::Reference(page_id));
        }
        pdf.objects.insert(
            pages_id,
            lopdf::dictionary! {
                "Type" => "Pages", "Kids" => kids, "Count" => 5,
            }
            .into(),
        );
        let catalog_id = pdf.add_object(lopdf::dictionary! {
            "Type" => "Catalog", "Pages" => pages_id,
        });
        pdf.trailer.set("Root", catalog_id);
        let mut candidate = Vec::new();
        pdf.save_to(&mut candidate).unwrap();
        assert!(commit_revision(&doc, stale_base, &candidate, 5).is_err());
        let committed = commit_revision(&doc, &next_rev_id, &candidate, 5).unwrap();
        assert_eq!(committed.page_count, 5);
        assert_eq!(*doc.length.lock().unwrap(), bytes.len() as u64);
        let mut source_bytes = Vec::new();
        let mut file = doc.file.lock().unwrap();
        file.seek(SeekFrom::Start(0)).unwrap();
        file.read_to_end(&mut source_bytes).unwrap();
        assert_eq!(source_bytes, bytes);
        assert_eq!(
            fs::read(doc.working_file.lock().unwrap().as_ref().unwrap().path()).unwrap(),
            candidate
        );
        assert!(commit_revision(&doc, &next_rev_id, &candidate, 5).is_err());
    }

    #[test]
    fn save_refuses_plaintext_over_encrypted_source() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState {
            documents: Mutex::new(HashMap::new()),
            local: Mutex::new(LocalData::default()),
            root: root.path().to_path_buf(),
            dirty: Mutex::new(false),
            saving: Mutex::new(false),
            engine: engine::EngineState::default(),
        };
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("secret.pdf");
        let plain = filesystem::tests::fixture();
        let password = uuid::Uuid::new_v4().simple().to_string();
        let encrypted = crate::engine::protect::protect(
            &plain,
            &crate::engine::protect::ProtectionRequest::user_only(password),
            1,
        )
        .unwrap();
        fs::write(&source_path, &encrypted).unwrap();

        let descriptor = opened(&state, source_path.clone(), false).unwrap();
        let doc = document(&state, &descriptor.id).unwrap();
        assert!(*doc.source_encrypted.lock().unwrap());

        let err = refuse_plaintext_overwrite(&doc, &source_path).unwrap_err();
        assert!(err.contains("unencrypted copy"), "{err}");
        let after = fs::read(&source_path).unwrap();
        assert!(lopdf::Document::load_mem(&after).unwrap().is_encrypted());
    }

    #[cfg(unix)]
    #[test]
    fn encrypted_source_is_not_overwritten_through_a_symlink() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("secret.pdf");
        let password = uuid::Uuid::new_v4().simple().to_string();
        let encrypted = crate::engine::protect::protect(
            &filesystem::tests::fixture(),
            &crate::engine::protect::ProtectionRequest::user_only(password),
            1,
        )
        .unwrap();
        fs::write(&source_path, &encrypted).unwrap();
        let alias = dir.path().join("alias.pdf");
        std::os::unix::fs::symlink(&source_path, &alias).unwrap();

        let descriptor = opened(&state, source_path.clone(), false).unwrap();
        let doc = document(&state, &descriptor.id).unwrap();
        let err = refuse_plaintext_overwrite(&doc, &alias).unwrap_err();
        assert!(err.contains("unencrypted copy"), "{err}");
        let dotted = dir.path().join(".").join("secret.pdf");
        assert!(refuse_plaintext_overwrite(&doc, &dotted).is_err());
        assert!(refuse_plaintext_overwrite(&doc, &dir.path().join("copy.pdf")).is_ok());
    }

    #[test]
    fn annotation_color_must_be_six_digit_hex() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        for color in ["#", "#fff", "#12345g", "#1234567", "red", "f5cf58x"] {
            let preferences = Preferences {
                annotation_color: color.into(),
                ..Preferences::default()
            };
            assert!(persist_preferences(&state, preferences).is_err(), "{color}");
        }
        assert!(!root.path().join("settings.json").exists());
        let valid = Preferences {
            annotation_color: "#A0b1C2".into(),
            ..Preferences::default()
        };
        persist_preferences(&state, valid).unwrap();
    }

    #[test]
    fn remembered_page_is_at_least_one() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pages.pdf");
        fs::write(&path, filesystem::tests::fixture()).unwrap();
        let descriptor = opened(&state, path.clone(), true).unwrap();
        record_page(&state, &descriptor.id, 0).unwrap();

        let doc = document(&state, &descriptor.id).unwrap();
        assert_eq!(*doc.page.lock().unwrap(), 1);
        let local = state.local.lock().unwrap();
        let recent = local.recents.iter().find(|r| r.path == path).unwrap();
        assert_eq!(recent.page, 1);
        let saved: LocalData =
            serde_json::from_slice(&fs::read(root.path().join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved.recents[0].page, 1);
    }

    fn test_state(root: &std::path::Path) -> AppState {
        AppState {
            documents: Mutex::new(HashMap::new()),
            local: Mutex::new(LocalData::default()),
            root: root.to_path_buf(),
            dirty: Mutex::new(false),
            saving: Mutex::new(false),
            engine: engine::EngineState::default(),
        }
    }

    fn seed_recent(state: &AppState) {
        state.local.lock().unwrap().recents.push(Recent {
            id: "synthetic".into(),
            name: "synthetic.pdf".into(),
            path: state.root.join("synthetic.pdf"),
            opened_at: 1,
            page: 1,
        });
    }

    #[test]
    fn failed_settings_writes_preserve_live_preferences_and_recents() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        seed_recent(&state);
        // A directory at the destination causes a real atomic replacement failure.
        fs::create_dir(root.path().join("settings.json")).unwrap();
        let before = serde_json::to_value(&*state.local.lock().unwrap()).unwrap();
        let preferences = Preferences {
            theme: "dark".into(),
            recent_files: false,
            ..Preferences::default()
        };
        assert!(persist_preferences(&state, preferences).is_err());
        assert_eq!(
            serde_json::to_value(&*state.local.lock().unwrap()).unwrap(),
            before
        );
        assert!(persist_cleared_recents(&state).is_err());
        assert_eq!(
            serde_json::to_value(&*state.local.lock().unwrap()).unwrap(),
            before
        );
        assert!(root.path().join("settings.json").is_dir());
    }

    #[test]
    fn settings_commit_round_trips_and_preserves_recents_unless_disabled() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        seed_recent(&state);
        let mut preferences = Preferences {
            theme: "dark".into(),
            light_palette: "amber".into(),
            dark_palette: "ocean".into(),
            tour_completed: true,
            show_startup_tips: false,
            network_access: true,
            ..Preferences::default()
        };
        persist_preferences(&state, preferences.clone()).unwrap();
        let saved: LocalData =
            serde_json::from_slice(&fs::read(root.path().join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved.preferences.theme, "dark");
        assert_eq!(saved.preferences.light_palette, "amber");
        assert_eq!(saved.preferences.dark_palette, "ocean");
        assert!(saved.preferences.tour_completed);
        assert!(!saved.preferences.show_startup_tips);
        assert!(!saved.preferences.network_access);
        assert_eq!(saved.recents.len(), 1);
        assert_eq!(
            serde_json::to_value(saved).unwrap(),
            serde_json::to_value(&*state.local.lock().unwrap()).unwrap()
        );
        preferences.recent_files = false;
        persist_preferences(&state, preferences).unwrap();
        let saved: LocalData =
            serde_json::from_slice(&fs::read(root.path().join("settings.json")).unwrap()).unwrap();
        assert!(saved.recents.is_empty());
        assert!(state.local.lock().unwrap().recents.is_empty());
        seed_recent(&state);
        persist_cleared_recents(&state).unwrap();
        let saved: LocalData =
            serde_json::from_slice(&fs::read(root.path().join("settings.json")).unwrap()).unwrap();
        assert!(saved.recents.is_empty());
        assert_eq!(saved.preferences.theme, "dark");
    }

    #[test]
    fn pinned_tools_and_recent_limits_are_validated_and_trim_recents() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let mut preferences = Preferences {
            pinned_tools: vec!["present".into(), "compress-pdf".into()],
            ..Preferences::default()
        };
        persist_preferences(&state, preferences.clone()).unwrap();
        for invalid in [
            vec!["Bad Id".to_string()],
            vec!["same".into(), "same".into()],
            (0..13).map(|i| format!("tool-{i}")).collect(),
            vec![String::new()],
        ] {
            let candidate = Preferences {
                pinned_tools: invalid,
                ..preferences.clone()
            };
            assert!(persist_preferences(&state, candidate).is_err());
        }
        preferences.recent_limit = MAX_RECENTS + 1;
        assert!(persist_preferences(&state, preferences.clone()).is_err());
        seed_recent(&state);
        preferences.recent_limit = 0;
        persist_preferences(&state, preferences).unwrap();
        assert!(state.local.lock().unwrap().recents.is_empty());
    }

    #[test]
    fn legacy_preferences_default_palettes_and_invalid_palettes_preserve_storage() {
        let legacy: LocalData =
            serde_json::from_str(r#"{"preferences":{"theme":"light"},"recents":[]}"#).unwrap();
        assert_eq!(legacy.preferences.theme, "light");
        assert!(!legacy.preferences.tour_completed);
        assert!(legacy.preferences.show_startup_tips);
        assert_eq!(legacy.preferences.light_palette, "default");
        assert_eq!(legacy.preferences.dark_palette, "default");
        assert!(legacy.preferences.light_overrides.background.is_none());
        assert!(legacy.preferences.dark_overrides.accent.is_none());
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        persist_preferences(&state, legacy.preferences.clone()).unwrap();
        let original = fs::read(root.path().join("settings.json")).unwrap();
        for light in [true, false] {
            let mut invalid = legacy.preferences.clone();
            if light {
                invalid.light_palette = "unknown".into();
            } else {
                invalid.dark_palette = "unknown".into();
            }
            assert!(persist_preferences(&state, invalid).is_err());
            assert_eq!(
                fs::read(root.path().join("settings.json")).unwrap(),
                original
            );
            assert_eq!(state.local.lock().unwrap().preferences.theme, "light");
        }
    }

    #[test]
    fn annotation_defaults_are_validated_per_kind() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let default = AnnotationDefault {
            color: "#3366cc".into(),
            width: 3.0,
            opacity: 0.5,
        };
        let mut preferences = Preferences::default();
        preferences
            .annotation_defaults
            .insert("Square".into(), default.clone());
        persist_preferences(&state, preferences.clone()).unwrap();
        let saved: LocalData =
            serde_json::from_slice(&fs::read(root.path().join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved.preferences.annotation_defaults["Square"], default);
        let invalid = [
            ("Script", default.clone()),
            (
                "Line",
                AnnotationDefault {
                    color: "blue".into(),
                    ..default.clone()
                },
            ),
            (
                "Line",
                AnnotationDefault {
                    width: 40.0,
                    ..default.clone()
                },
            ),
            (
                "Line",
                AnnotationDefault {
                    opacity: 0.0,
                    ..default.clone()
                },
            ),
        ];
        for (kind, value) in invalid {
            let mut candidate = preferences.clone();
            candidate.annotation_defaults.insert(kind.into(), value);
            assert!(persist_preferences(&state, candidate).is_err());
        }
    }

    #[test]
    fn presentation_advance_must_be_one_of_the_offered_intervals() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let kept = Preferences {
            present_advance: 10,
            present_loop: true,
            present_escape_ends: false,
            ..Preferences::default()
        };
        persist_preferences(&state, kept.clone()).unwrap();
        let original = fs::read(root.path().join("settings.json")).unwrap();
        for seconds in [1, 7, 61, u32::MAX] {
            let invalid = Preferences {
                present_advance: seconds,
                ..kept.clone()
            };
            assert!(persist_preferences(&state, invalid).is_err());
            assert_eq!(
                fs::read(root.path().join("settings.json")).unwrap(),
                original
            );
        }
        let saved = state.local.lock().unwrap().preferences.clone();
        assert_eq!(saved.present_advance, 10);
        assert!(saved.present_loop && !saved.present_escape_ends);
    }

    #[test]
    fn page_colour_preferences_default_off_and_reject_invalid_values() {
        let legacy: LocalData =
            serde_json::from_str(r#"{"preferences":{"theme":"light"},"recents":[]}"#).unwrap();
        assert_eq!(legacy.preferences.page_colors, "off");
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let custom = Preferences {
            page_colors: "custom".into(),
            page_foreground: "#FFEE00".into(),
            page_background: "#101010".into(),
            ..Preferences::default()
        };
        persist_preferences(&state, custom.clone()).unwrap();
        let original = fs::read(root.path().join("settings.json")).unwrap();
        let invalid = [
            Preferences {
                page_colors: "sepia".into(),
                ..custom.clone()
            },
            Preferences {
                page_foreground: "yellow".into(),
                ..custom.clone()
            },
            Preferences {
                page_background: "#12345".into(),
                ..custom.clone()
            },
        ];
        for preferences in invalid {
            assert!(persist_preferences(&state, preferences).is_err());
            assert_eq!(
                fs::read(root.path().join("settings.json")).unwrap(),
                original
            );
        }
        assert_eq!(
            state.local.lock().unwrap().preferences.page_colors,
            "custom"
        );
    }

    #[test]
    fn custom_theme_colors_roundtrip_and_invalid_colors_preserve_saved_state() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let preferences = Preferences {
            light_palette: "acrobat".into(),
            dark_palette: "midnight".into(),
            light_overrides: ThemeOverrides {
                background: Some("#FFFFff".into()),
                accent: Some("#ff8800".into()),
            },
            dark_overrides: ThemeOverrides {
                background: Some("#102030".into()),
                accent: None,
            },
            ..Preferences::default()
        };
        persist_preferences(&state, preferences.clone()).unwrap();
        let original = fs::read(root.path().join("settings.json")).unwrap();
        let saved: LocalData = serde_json::from_slice(&original).unwrap();
        assert_eq!(
            saved.preferences.light_overrides.background.as_deref(),
            Some("#FFFFff")
        );
        assert_eq!(
            saved.preferences.light_overrides.accent.as_deref(),
            Some("#ff8800")
        );
        assert_eq!(
            saved.preferences.dark_overrides.background.as_deref(),
            Some("#102030")
        );
        assert!(saved.preferences.dark_overrides.accent.is_none());
        for color in ["red", "#fff", "#1234567", "#gggggg", "url(bad)", "#12é45"] {
            for field in 0..4 {
                let mut invalid = preferences.clone();
                let target = match field {
                    0 => &mut invalid.light_overrides.background,
                    1 => &mut invalid.light_overrides.accent,
                    2 => &mut invalid.dark_overrides.background,
                    _ => &mut invalid.dark_overrides.accent,
                };
                *target = Some(color.into());
                assert!(persist_preferences(&state, invalid).is_err());
                assert_eq!(
                    fs::read(root.path().join("settings.json")).unwrap(),
                    original
                );
                assert_eq!(
                    state
                        .local
                        .lock()
                        .unwrap()
                        .preferences
                        .light_overrides
                        .accent
                        .as_deref(),
                    Some("#ff8800")
                );
            }
        }
        let mut reset = preferences;
        reset.light_overrides = ThemeOverrides::default();
        persist_preferences(&state, reset).unwrap();
        let saved: LocalData =
            serde_json::from_slice(&fs::read(root.path().join("settings.json")).unwrap()).unwrap();
        assert!(saved.preferences.light_overrides.background.is_none());
        assert!(saved.preferences.light_overrides.accent.is_none());
        assert_eq!(
            saved.preferences.dark_overrides.background.as_deref(),
            Some("#102030")
        );
    }

    #[test]
    fn protecting_in_place_marks_sensitive_and_removes_recovery() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("doc.pdf");
        let plain = filesystem::tests::fixture();
        fs::write(&source_path, &plain).unwrap();
        let descriptor = opened(&state, source_path.clone(), false).unwrap();
        let doc = document(&state, &descriptor.id).unwrap();
        *doc.working_file.lock().unwrap() = Some(NamedTempFile::new().unwrap());
        store_recovery(&state.root, &descriptor.id, &doc, 1, &plain, true).unwrap();
        assert_eq!(recovery::list(&state.root).len(), 1);

        engine::adopt_protected_source(&doc, &state.root, &descriptor.id, source_path, vec![7])
            .unwrap();

        assert!(*doc.sensitive.lock().unwrap());
        assert!(*doc.source_encrypted.lock().unwrap());
        assert!(*doc.force_save_as.lock().unwrap());
        assert!(doc.working_file.lock().unwrap().is_none());
        assert_eq!(doc.source.lock().unwrap().1, vec![7]);
        assert!(recovery::list(&state.root).is_empty());
        // Later autosave ticks must not recreate a plaintext copy.
        store_recovery(&state.root, &descriptor.id, &doc, 1, &plain, true).unwrap();
        assert!(recovery::list(&state.root).is_empty());
    }

    #[test]
    fn recovery_is_retired_per_document_and_skipped_when_not_allowed() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let dir = tempfile::tempdir().unwrap();
        let plain = filesystem::tests::fixture();
        let open = |name: &str| {
            let path = dir.path().join(name);
            fs::write(&path, &plain).unwrap();
            let descriptor = opened(&state, path, false).unwrap();
            let doc = document(&state, &descriptor.id).unwrap();
            (descriptor.id, doc)
        };
        let (a_id, a) = open("a.pdf");
        let (b_id, b) = open("b.pdf");
        store_recovery(&state.root, &a_id, &a, 1, &plain, true).unwrap();
        store_recovery(&state.root, &b_id, &b, 1, &plain, true).unwrap();

        // Saving A retires only A's entry.
        retire_recovery(&state.root, &a_id, &dir.path().join("a.pdf"));
        let remaining: Vec<String> = recovery::list(&state.root)
            .into_iter()
            .map(|entry| entry.id)
            .collect();
        assert_eq!(remaining, vec![b_id.clone()]);

        // Saving a document opened from a recovery copy retires the entry it came from.
        let copy = recovery::path_for(&state.root, &b_id).unwrap();
        let recovered = opened(&state, copy.clone(), false).unwrap();
        retire_recovery(&state.root, &recovered.id, &copy);
        assert!(recovery::list(&state.root).is_empty());

        // Autosave off and sensitive sessions never write a copy.
        store_recovery(&state.root, &a_id, &a, 1, &plain, false).unwrap();
        *b.sensitive.lock().unwrap() = true;
        store_recovery(&state.root, &b_id, &b, 1, &plain, true).unwrap();
        assert!(recovery::list(&state.root).is_empty());
    }

    #[test]
    fn committed_redaction_output_arms_an_audit_that_saving_must_pass() {
        let root = tempfile::tempdir().unwrap();
        let state = test_state(root.path());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("doc.pdf");
        fs::write(&path, filesystem::tests::fixture()).unwrap();
        let descriptor = opened(&state, path, false).unwrap();
        let doc = document(&state, &descriptor.id).unwrap();
        let page = |content: &str| {
            let (mut pdf, _) =
                crate::engine::content::tests::page_document(content, dictionary! {});
            crate::engine::save(&mut pdf).unwrap()
        };
        let leaked = page("BT /F1 12 Tf 72 700 Td (SECRET-CANARY) Tj ET");
        let redacted = page("BT /F1 12 Tf 72 700 Td (Nothing to see) Tj ET");
        let spec = redact::AuditSpec {
            regions: Default::default(),
            terms: vec!["SECRET-CANARY".into()],
            labels: Default::default(),
        };
        doc.redaction_audit.lock().unwrap().candidate =
            Some((Sha256::digest(&redacted).to_vec(), spec));

        // Committing other bytes, as when attaching the redacted output failed, arms nothing.
        let base = doc.current_revision.lock().unwrap().revision_id.clone();
        let unrelated = commit_revision(&doc, &base, &leaked, 1).unwrap();
        let armed = doc.redaction_audit.lock().unwrap().armed.clone();
        assert!(armed.is_none());
        assert!(verify_redactions(&leaked, armed.as_ref()).is_ok());

        commit_revision(&doc, &unrelated.revision_id, &redacted, 1).unwrap();
        let armed = doc.redaction_audit.lock().unwrap().armed.clone();
        assert!(armed.is_some());
        assert!(doc.redaction_audit.lock().unwrap().candidate.is_none());
        assert!(verify_redactions(&redacted, armed.as_ref()).is_ok());
        let error = verify_redactions(&leaked, armed.as_ref()).unwrap_err();
        assert!(
            error.contains("redaction audit") && !error.contains("SECRET"),
            "{error}"
        );
    }
}

#[tauri::command]
pub async fn print_document(app: AppHandle, request: Request<'_>) -> Result<bool, String> {
    let bytes = payload(&request)?;
    let pages: u32 = header(&request, "x-page-count")?
        .parse()
        .map_err(|_| "Invalid print page count.")?;
    tauri::async_runtime::spawn_blocking(move || {
        filesystem::validate_pdf_structure(&bytes, pages).map_err(|err| err.for_print())?;
        #[cfg(target_os = "macos")]
        {
            let (send, receive) = std::sync::mpsc::channel();
            app.run_on_main_thread(move || {
                let result = (|| {
                    use objc2::{AnyThread, MainThreadMarker};
                    use objc2_foundation::NSData;
                    use objc2_app_kit::NSPrintInfo;
                    use objc2_pdf_kit::{PDFDocument, PDFPrintScalingMode};
                    let mtm = MainThreadMarker::new().ok_or("Printing requires the main thread.")?;
                    let data = NSData::with_bytes(&bytes);
                    // PDFKit retains its data and the document stays alive for the
                    // entire modal operation. No source file is written or launched.
                    let document = unsafe { PDFDocument::initWithData(PDFDocument::alloc(), &data) }
                        .ok_or("The print copy could not be opened.")?;
                    let print_info = NSPrintInfo::sharedPrintInfo();
                    let operation = unsafe {
                        document.printOperationForPrintInfo_scalingMode_autoRotate(
                            Some(&print_info), PDFPrintScalingMode::PageScaleDownToFit, true, mtm,
                        )
                    }.ok_or("The system print operation could not be created.")?;
                    Ok(operation.runOperation())
                })();
                let _ = send.send(result);
            }).map_err(|_| "The system print dialog could not be opened.")?;
            receive.recv().map_err(|_| "The print operation was interrupted.")?
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = app;
            Err("Native printing is currently supported on macOS. Save a copy and print from your system PDF viewer.".into())
        }
    }).await.map_err(|_| "Preparing the print copy failed.")?
}

/// The OCR engine chosen in Settings.
fn ocr_engine(state: &AppState) -> Result<crate::ocr::Engine, String> {
    let local = state.local.lock().map_err(|_| "Settings unavailable.")?;
    let preferences = &local.preferences;
    Ok(if preferences.ocr_engine == "tesseract" {
        crate::ocr::Engine::Tesseract {
            program: preferences.tesseract_path.clone(),
            language: preferences.tesseract_language.clone(),
        }
    } else {
        crate::ocr::Engine::System
    })
}

#[tauri::command]
pub async fn ocr_recognize_page(
    state: State<'_, AppState>,
    request: Request<'_>,
) -> Result<crate::ocr::OcrPageResult, String> {
    let image_bytes = payload(&request).map_err(|_| "Invalid OCR image payload.".to_string())?;
    let options: crate::ocr::OcrOptions = serde_json::from_str(&header(&request, "x-ocr-options")?)
        .map_err(|_| "Invalid OCR options.".to_string())?;
    let engine = ocr_engine(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::ocr::recognize_with(&engine, &image_bytes, &options)
    })
    .await
    .map_err(|_| "OCR recognition task failed.".to_string())?
}

#[tauri::command]
pub async fn ocr_get_engine_info(
    state: State<'_, AppState>,
) -> Result<crate::ocr::OcrEngineInfo, String> {
    let engine = ocr_engine(&state)?;
    tauri::async_runtime::spawn_blocking(move || crate::ocr::engine_info(&engine))
        .await
        .map_err(|_| "The OCR engine could not be described.".to_string())?
}

#[tauri::command]
pub async fn import_image_frames(request: Request<'_>) -> Result<tauri::ipc::Response, String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) if bytes.len() <= 25 * 1024 * 1024 => bytes.clone(),
        _ => return Err("Image import requires raw bytes up to 25 MB.".into()),
    };
    let result = tauri::async_runtime::spawn_blocking(move || crate::image_import::decode(&bytes))
        .await
        .map_err(|_| "Image decoder task failed.".to_owned())??;
    Ok(tauri::ipc::Response::new(result))
}
