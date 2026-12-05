//! Renaming an open document's file in its own folder. The tab, unsaved edits and view stay; the
//! next save writes to the new name, and recent files, remembered views and the reopened session
//! follow it. Names follow the same rules on every system, so a synced folder stays usable.

use super::{document, filesystem, lifecycle, AppState};
use serde::Serialize;
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

/// The longest file name, in bytes, and full path, in bytes, NavPDF will create.
pub const MAX_NAME_BYTES: usize = 255;
pub const MAX_PATH_BYTES: usize = 1024;

const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    pub name: String,
}

/// The new file name for `typed`, keeping `current`'s extension, or the reason it is refused.
pub fn file_name(current: &str, typed: &str) -> Result<String, String> {
    let typed = typed.trim();
    let extension = Path::new(current)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("pdf");
    let suffix = format!(".{extension}");
    let name = if typed.to_lowercase().ends_with(&suffix.to_lowercase()) {
        typed.to_owned()
    } else {
        format!("{typed}{suffix}")
    };
    let stem = &name[..name.len() - suffix.len()];
    if stem.trim().is_empty() {
        return Err("Enter a name.".into());
    }
    if let Some(bad) = name.chars().find(|c| {
        c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
    }) {
        let shown = if bad.is_control() {
            "control characters".to_owned()
        } else {
            format!("\"{bad}\"")
        };
        return Err(format!("File names cannot contain {shown}."));
    }
    if stem.ends_with('.') || stem.ends_with(' ') || stem.starts_with(' ') {
        return Err("File names cannot start with a space or end with a dot or space.".into());
    }
    let device = stem.split('.').next().unwrap_or(stem).to_ascii_uppercase();
    if RESERVED.contains(&device.as_str()) {
        return Err(format!(
            "\"{device}\" is reserved by Windows and cannot be a file name."
        ));
    }
    if name.len() > MAX_NAME_BYTES {
        return Err(format!(
            "File names can be at most {MAX_NAME_BYTES} bytes long."
        ));
    }
    Ok(name)
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Moves `from` to `to` without replacing another file. A hard link claims the new name, so a
/// file that appears there first is never overwritten; where links are not supported the name
/// is checked just before an ordinary rename, which another program could still race.
pub fn rename_no_clobber(from: &Path, to: &Path) -> io::Result<()> {
    // A change of letter case alone names the same file on case-insensitive systems.
    if same_file(from, to) {
        return fs::rename(from, to);
    }
    if to.symlink_metadata().is_ok() {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    match fs::hard_link(from, to) {
        Ok(()) => {
            if let Err(error) = fs::remove_file(from) {
                let _ = fs::remove_file(to);
                return Err(error);
            }
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Err(error),
        Err(_) => {
            if to.symlink_metadata().is_ok() {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            fs::rename(from, to)
        }
    }
}

/// Renames the file behind document `id` to `typed` in the same folder.
pub fn rename(state: &AppState, id: &str, typed: &str) -> Result<RenameResult, String> {
    let doc = document(state, id)?;
    if *state.saving.lock().map_err(|_| "Save state unavailable.")? {
        return Err("Wait for the save to finish before renaming.".into());
    }
    let Some((source, hash)) = lifecycle::saved_source(&state.root, &doc)? else {
        return Err("Save this document as a file before renaming it.".into());
    };
    let status = lifecycle::source_status_of(&state.root, &doc)?;
    if status.missing {
        return Err("The file was moved or deleted, so it cannot be renamed.".into());
    }
    if status.changed {
        return Err("Another app changed the file. Reload or save it before renaming.".into());
    }
    let current = source
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Document.pdf".into());
    let name = file_name(&current, typed)?;
    let folder = source
        .parent()
        .ok_or("The file's folder cannot be found.")?;
    let target: PathBuf = folder.join(&name);
    if target.as_os_str().len() > MAX_PATH_BYTES {
        return Err("The full path would be too long.".into());
    }
    if name == current {
        return Ok(RenameResult { name });
    }
    rename_no_clobber(&source, &target).map_err(|error| match error.kind() {
        io::ErrorKind::AlreadyExists => {
            format!("A file named \"{name}\" is already in this folder.")
        }
        io::ErrorKind::PermissionDenied => "NavPDF is not allowed to rename this file.".to_owned(),
        _ => "The file could not be renamed.".to_owned(),
    })?;
    *doc.source
        .lock()
        .map_err(|_| "Document state unavailable.")? = (target.clone(), hash);
    if let Ok(mut stamp) = doc.stamp.lock() {
        *stamp = lifecycle::stamp(&target);
    }
    if let Ok(mut guard) = doc.name.lock() {
        *guard = name.clone();
    }
    {
        let mut local = state.local.lock().map_err(|_| "Settings unavailable.")?;
        for recent in local.recents.iter_mut().filter(|r| r.path == source) {
            recent.path = target.clone();
            recent.name = name.clone();
        }
        for view in local.views.iter_mut().filter(|v| v.path == source) {
            view.path = target.clone();
        }
        // The file is already renamed; a settings write that fails leaves old entries that no
        // longer open, which is reported nowhere worse than a missing recent file.
        let _ = filesystem::private_json(&state.root.join("settings.json"), &*local);
    }
    let _ = lifecycle::record_session(state);
    Ok(RenameResult { name })
}

#[tauri::command]
pub async fn rename_document(
    app: AppHandle,
    id: String,
    name: String,
) -> Result<RenameResult, String> {
    tauri::async_runtime::spawn_blocking(move || rename(&app.state::<AppState>(), &id, &name))
        .await
        .map_err(|_| "The file could not be renamed.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{engine, imported, opened, LocalData, Recent};
    use std::{collections::HashMap, sync::Mutex};

    fn state(root: &Path) -> AppState {
        AppState {
            documents: Mutex::new(HashMap::new()),
            local: Mutex::new(LocalData::default()),
            root: root.to_path_buf(),
            dirty: Mutex::new(false),
            saving: Mutex::new(false),
            engine: engine::EngineState::default(),
        }
    }

    #[test]
    fn names_windows_or_other_systems_refuse_are_refused() {
        assert_eq!(
            file_name("a.pdf", "Report 2026").unwrap(),
            "Report 2026.pdf"
        );
        assert_eq!(file_name("a.pdf", " notes.PDF ").unwrap(), "notes.PDF");
        assert_eq!(file_name("a.pdf", "v1.2 draft").unwrap(), "v1.2 draft.pdf");
        assert_eq!(file_name("a.pdf", "Résumé").unwrap(), "Résumé.pdf");
        for bad in [
            "",
            "  ",
            ".pdf",
            "a/b",
            "a\\b",
            "a:b",
            "a*b",
            "a?b",
            "a\"b",
            "a<b",
            "a>b",
            "a|b",
            "tab\there",
            "trailing.",
            "space .pdf",
            "CON",
            "con.backup",
            "LPT9",
            "Nul",
        ] {
            assert!(
                file_name("a.pdf", bad).is_err(),
                "{bad:?} should be refused"
            );
        }
        assert!(file_name("a.pdf", &"x".repeat(252)).is_err());
        assert!(file_name("a.pdf", &"x".repeat(251)).is_ok());
        // Names near reserved ones are fine.
        assert!(file_name("a.pdf", "CONSOLE").is_ok());
        assert!(file_name("a.pdf", "COM10").is_ok());
    }

    #[test]
    fn renaming_never_replaces_another_file() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("one.pdf");
        let to = dir.path().join("two.pdf");
        fs::write(&from, b"one").unwrap();
        fs::write(&to, b"two").unwrap();
        assert_eq!(
            rename_no_clobber(&from, &to).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&to).unwrap(), b"two");
        assert_eq!(fs::read(&from).unwrap(), b"one");
        let free = dir.path().join("three.pdf");
        rename_no_clobber(&from, &free).unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(&free).unwrap(), b"one");
    }

    #[test]
    fn renaming_moves_the_file_and_what_remembers_it() {
        let root = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        let state = state(root.path());
        state.local.lock().unwrap().preferences.reopen_session = true;
        let path = files.path().join("draft.pdf");
        let original = filesystem::tests::fixture();
        fs::write(&path, &original).unwrap();
        let id = opened(&state, path.clone(), false).unwrap().id;
        state.local.lock().unwrap().recents.push(Recent {
            id: "r".into(),
            name: "draft.pdf".into(),
            path: path.clone(),
            opened_at: 1,
            page: 3,
        });

        let result = rename(&state, &id, "Final report").unwrap();
        assert_eq!(result.name, "Final report.pdf");
        let target = files.path().join("Final report.pdf");
        assert!(!path.exists());
        assert_eq!(fs::read(&target).unwrap(), original);
        let doc = document(&state, &id).unwrap();
        assert_eq!(doc.source.lock().unwrap().0, target);
        assert_eq!(*doc.name.lock().unwrap(), "Final report.pdf");
        assert_eq!(
            lifecycle::source_status_of(&state.root, &doc).unwrap(),
            lifecycle::SourceStatus {
                changed: false,
                missing: false
            }
        );
        let local = state.local.lock().unwrap().clone();
        assert_eq!(local.recents[0].path, target);
        assert_eq!(local.recents[0].name, "Final report.pdf");
        assert_eq!(local.recents[0].page, 3);
        assert_eq!(local.session[0].path, target);
        let saved: LocalData =
            serde_json::from_slice(&fs::read(root.path().join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved.recents[0].path, target);
    }

    #[test]
    fn renaming_refuses_what_it_must() {
        let root = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        let state = state(root.path());
        let path = files.path().join("draft.pdf");
        let original = filesystem::tests::fixture();
        fs::write(&path, &original).unwrap();
        fs::write(files.path().join("taken.pdf"), b"keep").unwrap();
        let id = opened(&state, path.clone(), false).unwrap().id;

        let taken = rename(&state, &id, "taken").unwrap_err();
        assert!(taken.contains("already in this folder"), "{taken}");
        assert_eq!(fs::read(files.path().join("taken.pdf")).unwrap(), b"keep");
        assert!(rename(&state, &id, "a/b").is_err());
        assert!(path.exists());

        *state.saving.lock().unwrap() = true;
        assert!(rename(&state, &id, "later").unwrap_err().contains("save"));
        *state.saving.lock().unwrap() = false;

        fs::write(&path, [original.as_slice(), b"% elsewhere\n"].concat()).unwrap();
        assert!(rename(&state, &id, "later")
            .unwrap_err()
            .contains("Another app"));

        let import = imported(&state, &original, "new.pdf".into()).unwrap().id;
        assert!(rename(&state, &import, "named")
            .unwrap_err()
            .contains("Save"));
        assert!(rename(&state, "missing", "x").is_err());
    }
}
