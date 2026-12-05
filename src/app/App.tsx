import { CompareDialog } from "../features/compare/CompareDialog";
import { BookmarkEditor } from "../features/bookmarks/BookmarkEditor";
import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  History,
  Info,
  LoaderCircle,
  LockKeyhole,
  RefreshCw,
  RotateCcw,
  Save,
  X,
  FileText,
} from "lucide-react";
import { selectedCommentIds, useWorkspace } from "../stores/workspace";
import { pastesComments } from "../features/annotations/comment-clipboard";
import { FORM_REMINDER, ViewerController } from "../features/viewer/controller";
import { updatePreferences } from "../features/settings/update-preferences";
import { ViewerHost } from "../features/viewer/ViewerHost";
import { Sidebar } from "../features/viewer/Sidebar";
import { Properties } from "../features/annotations/Properties";
import { Home } from "../features/home/Home";
import { GettingStarted } from "../features/help/GettingStarted";
import { Settings } from "../features/settings/Settings";
import { Dialog } from "../components/Dialog";
import { RootErrorBoundary } from "../components/RootErrorBoundary";
import { ToolErrorBoundary } from "../components/ToolErrorBoundary";
import { native } from "../services/native";
import { Toolbar, Statusbar, QuickToolRail, NavigationRail } from "./Toolbar";
import { useDocumentSession } from "./useDocumentSession";
import { CommandPalette } from "../features/tools/CommandPalette";
import { ToolPanel } from "../features/tools/ToolPanel";
import { PageWorkspace } from "../features/pages/PageWorkspace";
import { PrintDialog } from "../features/pages/PrintDialog";
import { RenameDocumentDialog } from "../features/document/RenameDocumentDialog";
import { CreatePdfDialog } from "../features/pages/CreatePdfDialog";
import { AnnotationToolbar } from "../features/annotations/AnnotationToolbar";
import { AnnotationNoteDialog } from "../features/annotations/AnnotationNoteDialog";
import { SnapshotTool } from "../features/annotations/SnapshotTool";
import { ContentEditor } from "../features/editor/ContentEditor";
import { LinkDialog } from "../features/editor/LinkDialog";
import { ObjectEditor } from "../features/editor/ObjectEditor";
import { DecorationsDialog } from "../features/decorations/DecorationsDialog";
import { AttachmentsDialog } from "../features/attachments/AttachmentsDialog";
import { FormManager } from "../features/forms/FormManager";
import { FillAndSign } from "../features/signatures/FillAndSign";
import { OcrPanel } from "../features/ocr/OcrPanel";
import { ExportDialog } from "../features/convert/ExportDialog";
import { OfficeExport, type Format as OfficeFormat } from "../features/convert/OfficeExport";
import { RedactionTool } from "../features/redact/RedactionTool";
import { CompressDialog } from "../features/compress/CompressDialog";
import { ProtectDialog } from "../features/protect/ProtectDialog";
import { CertificateSignature } from "../features/signatures/CertificateSignature";
import { DesignTools } from "../features/design/DesignTools";
import { ExportOptions } from "../features/convert/ExportOptions";
import { DOCUMENT_TOOL_DIALOGS } from "../features/tools/document-tools";
import { PropertiesDialog } from "../features/document/PropertiesDialog";
import { applyTheme } from "../services/theme";
import { pageColorsFor } from "../features/viewer/page-colors";
import { AboutDialog } from "../features/help/AboutDialog";
import { Presentation } from "../features/viewer/Presentation";

/** Menu and modal identifiers for the editable export dialog and the format each selects. */
const OFFICE_EXPORT_FORMATS = new Map<string, OfficeFormat>([
  ["office-export", "docx"],
  ["office-pptx", "pptx-text"],
  ["office-xlsx", "xlsx"],
  ["office-rtf", "rtf"],
  ["office-html", "html"],
]);

function officeFormat(modal: string | null): OfficeFormat {
  if (!modal) return "docx";
  return OFFICE_EXPORT_FORMATS.get(modal) ?? "docx";
}

/** Page turns for keys that do not scroll a single-page view. */
const singlePageKeys = new Map<string, -1 | 1>([
  ["PageUp", -1],
  ["ArrowLeft", -1],
  ["PageDown", 1],
  ["ArrowRight", 1],
]);

/** Only the page or document, so arrow keys still work in toolbars and dialogs. */
function targetsPage(target: EventTarget | null): boolean {
  return (
    target === document.body || (target instanceof Element && !!target.closest(".viewer-frame"))
  );
}

/** Home/End, Previous/Next View and single-page turns; returns true when the key was used. */
function handlePageKey(event: KeyboardEvent, controller: ViewerController): boolean {
  const state = useWorkspace.getState();
  if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    if (event.key === "Home") controller.goToFirst();
    else controller.goToLast();
    return true;
  }
  if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    event.preventDefault();
    if (event.key === "ArrowLeft") controller.goBack();
    else controller.goForward();
    return true;
  }
  const turn = singlePageKeys.get(event.key);
  if (!turn || event.altKey || state.layout !== "single" || !targetsPage(event.target))
    return false;
  event.preventDefault();
  controller.goTo(state.page + turn);
  return true;
}

function handleEscape(controller: ViewerController | null) {
  const state = useWorkspace.getState();
  if (state.autoScroll) {
    controller?.autoScroll.stop();
    return;
  }
  if (state.readMode) {
    state.set({ readMode: false });
    return;
  }
  state.set({ selectedAnnotationId: null, hasSelection: false });
  controller?.setTool("select");
}

function handleWorkspaceNavigation(event: KeyboardEvent, controller: ViewerController | null) {
  if (controller?.pdf && handlePageKey(event, controller)) return;
  if (event.key === "Escape") handleEscape(controller);
}

function handleAnnotationKey(event: KeyboardEvent, controller: ViewerController | null): boolean {
  let right = 0;
  let down = 0;
  switch (event.key) {
    case "ArrowLeft":
      right = -1;
      break;
    case "ArrowRight":
      right = 1;
      break;
    case "ArrowDown":
      down = 1;
      break;
    case "ArrowUp":
      down = -1;
      break;
    case "Delete":
    case "Backspace":
      event.preventDefault();
      void controller?.deleteSelectedAnnotation();
      return true;
    default:
      return false;
  }
  event.preventDefault();
  // Each press is one undo step: 1 point, or 10 with Shift or Command (Control).
  const distance = event.shiftKey || event.metaKey || event.ctrlKey ? 10 : 1;
  void controller?.nudgeSelected(right * distance, down * distance);
  return true;
}

type WorkspaceState = ReturnType<typeof useWorkspace.getState>;

function toggleComments(state: WorkspaceState, controller: ViewerController | null) {
  void controller
    ?.setCommentsHidden(!state.commentsHidden)
    .catch((error: unknown) =>
      state.set({ error: error instanceof Error ? error.message : String(error) }),
    );
}
type SessionActions = ReturnType<typeof useDocumentSession>;

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

function handleShortcut(
  event: KeyboardEvent,
  state: WorkspaceState,
  controller: ViewerController | null,
  session: SessionActions,
  open: () => void,
): boolean {
  if (!(event.ctrlKey || event.metaKey)) return false;
  // Reader commands that need Shift are matched first so plain Cmd/Ctrl keys such as Copy
  // keep their normal behavior.
  const readerActions = new Map<string, () => void>([
    [
      "n",
      () => {
        state.set({ pageFocus: state.pageFocus + 1 });
      },
    ],
    ["h", () => controller?.autoScroll.toggle()],
    ["v", () => void controller?.readOutLoud(false)],
    ["b", () => void controller?.readOutLoud(true)],
    ["c", () => controller?.toggleReadAloudPause()],
    ["e", () => controller?.readAloud.stop()],
  ]);
  const readerAction =
    event.shiftKey && state.document ? readerActions.get(event.key.toLowerCase()) : undefined;
  if (readerAction) {
    event.preventDefault();
    readerAction();
    return true;
  }
  const actions = new Map<string, () => void>([
    ["o", () => open()],
    [
      "k",
      () => {
        if (!state.activeModal) state.set({ activeModal: "command-palette" });
      },
    ],
    ["s", () => void session.save(event.shiftKey)],
    [
      "f",
      () => {
        if (state.document) state.set({ sidebar: "search", searchFocus: state.searchFocus + 1 });
      },
    ],
    [
      "g",
      () => {
        if (state.document && state.searchQuery) {
          state.set({ sidebar: "search" });
          controller?.search(true, event.shiftKey);
        }
      },
    ],
    [
      "p",
      () => {
        if (state.document) state.set({ activeModal: "print" });
      },
    ],
    ["w", () => session.home()],
    ["z", () => (event.shiftKey ? controller?.redo() : controller?.undo())],
    ["y", () => controller?.redo()],
    ["tab", () => session.stepTabs(event.shiftKey ? -1 : 1)],
    ["[", () => controller?.goBack()],
    ["]", () => controller?.goForward()],
    [",", () => state.set({ settingsOpen: true })],
    ["0", () => controller?.zoom("page-fit")],
    ["3", () => void controller?.fitVisible()],
    ["+", () => controller?.zoom((state.zoom / 100) * 1.15)],
    ["=", () => controller?.zoom((state.zoom / 100) * 1.15)],
    ["-", () => controller?.zoom(state.zoom / 100 / 1.15)],
  ]);
  const action = actions.get(event.key.toLowerCase());
  if (!action) return false;
  event.preventDefault();
  action();
  return true;
}

const CREATE_TABS: Record<string, "blank" | "text"> = {
  "create-pdf": "blank",
  "create-text": "text",
};
const creationMenuActions = new Set([
  "create-pdf",
  "import-pdf",
  "combine-pdf",
  "create-text",
  "open-recent",
]);
const documentMenuActions = new Set([
  "edit-objects",
  "page-workspace",
  ...OFFICE_EXPORT_FORMATS.keys(),
  "convert",
  "compress",
  "protect",
  "properties",
  "ocr",
  "forms",
  "fill-sign",
]);

function handleLayoutMenuAction(
  payload: string,
  state: WorkspaceState,
  controller: ViewerController | null,
): boolean {
  const layoutActions = new Map<string, () => void>([
    ["layout-single", () => controller?.setLayout("single")],
    ["layout-continuous", () => controller?.setLayout("continuous")],
    ["layout-spread", () => controller?.setLayout("spread")],
  ]);
  const layoutAction = layoutActions.get(payload);
  if (layoutAction) {
    layoutAction();
    return true;
  }
  const panelActions = new Map<string, () => void>([
    ["panel-pages", () => state.set({ sidebar: "pages", propertiesVisible: false })],
    ["panel-bookmarks", () => state.set({ sidebar: "bookmarks", propertiesVisible: false })],
    ["panel-comments", () => state.set({ sidebar: "comments", propertiesVisible: false })],
  ]);
  const panelAction = panelActions.get(payload);
  if (panelAction) {
    panelAction();
    return true;
  }
  return false;
}

function menuActions(
  state: WorkspaceState,
  controller: ViewerController | null,
  session: SessionActions,
  open: () => void,
): Map<string, () => void> {
  return new Map([
    ["first-page", () => controller?.goToFirst()],
    ["previous-view", () => controller?.goBack()],
    ["next-view", () => controller?.goForward()],
    [
      "go-to-page",
      () => {
        if (state.document) state.set({ pageFocus: state.pageFocus + 1 });
      },
    ],
    [
      "auto-scroll",
      () => {
        if (state.document) controller?.autoScroll.toggle();
      },
    ],
    ["read-page", () => void controller?.readOutLoud(false)],
    ["read-to-end", () => void controller?.readOutLoud(true)],
    ["read-pause", () => controller?.toggleReadAloudPause()],
    ["read-stop", () => controller?.readAloud.stop()],
    ["last-page", () => controller?.goToLast()],
    [
      "next-page",
      () => {
        if (state.document) controller?.goTo(Math.min(state.page + 1, state.info?.pages ?? 1));
      },
    ],
    [
      "previous-page",
      () => {
        if (state.document) controller?.goTo(Math.max(state.page - 1, 1));
      },
    ],
    [
      "rotate-view",
      () => {
        if (state.document) controller?.rotateView(90);
      },
    ],
    ["actual-size", () => controller?.zoom(1)],
    [
      "read-mode",
      () => {
        if (state.document) state.set({ readMode: !state.readMode });
      },
    ],
    [
      "toggle-comments",
      () => {
        if (state.document) toggleComments(state, controller);
      },
    ],
    [
      "toggle-rulers",
      () => void updatePreferences({ showRulers: !state.local.preferences.showRulers }),
    ],
    [
      "toggle-page-boxes",
      () => void updatePreferences({ showPageBoxes: !state.local.preferences.showPageBoxes }),
    ],
    [
      "night-mode",
      () => {
        if (state.document) state.set({ nightMode: !state.nightMode });
      },
    ],
    ["all-tools", () => state.set({ toolMode: state.toolMode ? null : "all" })],
    ["quick-tools", () => state.set({ quickRailVisible: !state.quickRailVisible })],
    ["open", open],
    ["save", () => void session.save()],
    ["save-as", () => void session.save(true)],
    [
      "revert",
      () => {
        if (state.document) session.revert();
      },
    ],
    [
      "rename-document",
      () => {
        if (state.document) state.set({ activeModal: "rename-document" });
      },
    ],
    [
      "print",
      () => {
        if (state.document) state.set({ activeModal: "print" });
      },
    ],
    ["home", () => session.home()],
    ["next-tab", () => session.stepTabs(1)],
    ["previous-tab", () => session.stepTabs(-1)],
    [
      "organize",
      () => {
        if (state.document) state.set({ activeModal: "page-workspace" });
      },
    ],
    ["undo", () => controller?.undo()],
    ["redo", () => controller?.redo()],
    [
      "find",
      () => {
        state.set({ sidebar: "search", searchFocus: state.searchFocus + 1 });
      },
    ],
    ["settings", () => state.set({ settingsOpen: true })],
    [
      "highlight",
      () => {
        if (!state.info?.encrypted) controller?.setTool("highlight");
      },
    ],
    ["select", () => controller?.setTool("select")],
    [
      "tools:add-text",
      () => {
        if (state.document) state.set({ activeModal: "add-text" });
      },
    ],
    [
      "tools:add-image",
      () => {
        if (state.document) state.set({ activeModal: "add-image" });
      },
    ],
    [
      "tools:annotations",
      () => {
        if (state.document) state.set({ activeModal: "annotations" });
      },
    ],
    [
      "tools:redact",
      () => {
        if (state.document) state.set({ activeModal: "redact" });
      },
    ],
    ["fit-page", () => controller?.zoom("page-fit")],
    ["fit-width", () => controller?.zoom("page-width")],
    ["fit-visible", () => void controller?.fitVisible()],
    ["marquee-zoom", () => controller?.setTool("marquee")],
    ["about", () => state.set({ activeModal: "about" })],
    ["zoom-in", () => controller?.zoom((state.zoom / 100) * 1.15)],
    ["zoom-out", () => controller?.zoom(state.zoom / 100 / 1.15)],
  ]);
}

function handleMenuAction(
  payload: string,
  state: WorkspaceState,
  controller: ViewerController | null,
  session: SessionActions,
  open: () => void,
) {
  // Menu Undo and Redo never revert a document change while a text field, including one inside
  // a dialog, has focus.
  if ((payload === "undo" || payload === "redo") && isEditableTarget(document.activeElement))
    return;
  if (["help", "tour", "tips", "shortcuts", "command-palette"].includes(state.activeModal ?? ""))
    return;
  if (state.busy || state.settingsOpen || session.password || session.confirm || state.activeModal)
    return;
  const documentAction =
    documentMenuActions.has(payload) || Object.hasOwn(DOCUMENT_TOOL_DIALOGS, payload);
  if (creationMenuActions.has(payload) || (state.document && documentAction)) {
    state.set({ activeModal: payload });
    return;
  }
  if (state.document && handleLayoutMenuAction(payload, state, controller)) return;
  if (payload === "tour" || payload === "tips") {
    state.set({ activeModal: payload });
    return;
  }
  menuActions(state, controller, session, open).get(payload)?.();
}

export default function App() {
  const [controller, setController] = useState<ViewerController | null>(null),
    [passwordValue, setPasswordValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const s = useWorkspace();
  const ActiveTool =
    s.activeModal && Object.hasOwn(DOCUMENT_TOOL_DIALOGS, s.activeModal)
      ? DOCUMENT_TOOL_DIALOGS[s.activeModal]
      : null;
  const session = useDocumentSession(controller);
  const ready = useCallback((value: ViewerController) => setController(value), []);
  // The app owns document lifetime. A render boundary can remove ViewerHost
  // while its controller must remain available to the emergency Save a copy.
  useEffect(() => () => controller?.destroy(), [controller]);
  const open = useCallback(() => {
    if (native) session.open();
    else input.current?.click();
  }, [session]);
  useEffect(() => {
    if (s.settingsOpen) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      applyTheme(s.local.preferences.theme, media.matches, s.local.preferences);
    };
    apply();
    media.addEventListener("change", apply);
    return () => {
      media.removeEventListener("change", apply);
    };
  }, [s.local.preferences, s.settingsOpen]);
  useEffect(() => {
    if (controller?.pdf) controller.setLayout(s.layout);
  }, [controller, s.layout]);
  const { pageColors, pageForeground, pageBackground } = s.local.preferences;
  useEffect(() => {
    controller?.setPageColors(pageColorsFor({ pageColors, pageForeground, pageBackground }));
  }, [controller, pageColors, pageForeground, pageBackground]);
  useEffect(() => {
    function key(event: KeyboardEvent) {
      const state = useWorkspace.getState();
      if (
        state.settingsOpen ||
        session.password ||
        session.confirm ||
        ["help", "tour", "tips", "shortcuts", "command-palette", "present"].includes(
          state.activeModal ?? "",
        )
      )
        return;
      if (state.busy) {
        const cancellation =
          event.target instanceof HTMLElement &&
          event.target.closest("button[data-cancel-operation]") &&
          ["Enter", " "].includes(event.key) &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey;
        if (event.key === "Tab" || cancellation) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (isEditableTarget(event.target)) return;
      if (handleShortcut(event, state, controller, session, open)) return;
      if (state.selectedAnnotationId && handleAnnotationKey(event, controller)) return;
      handleWorkspaceNavigation(event, controller);
    }
    window.addEventListener("keydown", key, true);
    function warn(event: BeforeUnloadEvent) {
      if (useWorkspace.getState().dirty) {
        event.preventDefault();
      }
    }
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("beforeunload", warn);
    };
  }, [session, controller, open]);
  useEffect(() => {
    // Copy and Paste in the Edit menu reach the page as copy and paste events.
    function copy(event: ClipboardEvent) {
      const state = useWorkspace.getState();
      if (!controller?.pdf || state.activeModal || isEditableTarget(event.target)) return;
      if (selectedCommentIds(state).length === 0) return;
      if (window.getSelection()?.toString()) return;
      event.preventDefault();
      // The system clipboard must be written during the event; the copy itself follows.
      const marker = controller.commentClipboardText();
      event.clipboardData?.setData("text/plain", marker);
      void controller
        .copySelectedComments(marker)
        .catch((error: unknown) => state.set({ error: String(error) }));
    }
    function paste(event: ClipboardEvent) {
      const state = useWorkspace.getState();
      if (!controller?.pdf || state.activeModal || isEditableTarget(event.target)) return;
      const text = event.clipboardData ? event.clipboardData.getData("text/plain") : null;
      if (!pastesComments(text)) return;
      event.preventDefault();
      void controller
        .pasteComments()
        .catch((error: unknown) => state.set({ error: String(error) }));
    }
    document.addEventListener("copy", copy);
    document.addEventListener("paste", paste);
    return () => {
      document.removeEventListener("copy", copy);
      document.removeEventListener("paste", paste);
    };
  }, [controller]);
  useEffect(() => {
    if (!native) return;
    let cleanup: (() => void) | undefined;
    let disposed = false;
    void listen<string>("menu-action", ({ payload }) => {
      handleMenuAction(payload, useWorkspace.getState(), controller, session, open);
    }).then((fn) => {
      if (disposed) fn();
      else cleanup = fn;
    });
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [controller, session, open]);
  return (
    <div
      className={`app-shell ${s.readMode ? "read-mode" : ""} ${s.nightMode ? "night-mode" : ""}`}
    >
      <Toolbar
        controller={controller}
        open={open}
        save={(as) => void session.save(as)}
        home={session.home}
        switchTab={(id) => void session.switchTab(id)}
        closeTab={(id) => void session.closeBackground(id)}
      />
      {s.error && (
        <div className="error-banner" role="alert">
          <AlertCircle size={17} />
          <span>{s.error}</span>
          <button
            type="button"
            className="icon-button"
            onClick={() => s.set({ error: "" })}
            aria-label="Dismiss error"
          >
            <X size={16} />
          </button>
        </div>
      )}
      {s.formNotice && (
        <div className="error-banner notice-banner">
          <Info size={17} />
          <span>{s.formNotice}</span>
          {s.formNotice === FORM_REMINDER && (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                s.set({ formNotice: null });
                void updatePreferences({ showFormReminder: false });
              }}
            >
              Don't show again
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            onClick={() => s.set({ formNotice: null })}
            aria-label="Dismiss form notice"
          >
            <X size={16} />
          </button>
        </div>
      )}
      <RootErrorBoundary
        controller={controller}
        document={s.document}
        resetKey={s.document?.id ?? "home"}
      >
        <div className={`workspace ${s.document ? "has-document" : ""}`} inert={s.busy}>
          {s.document && s.toolMode && (
            <ToolPanel mode={s.toolMode} onClose={() => s.set({ toolMode: null })} />
          )}
          <div className="document-stage">
            {s.document && <QuickToolRail controller={controller} />}
            <ViewerHost controller={controller} onReady={ready} />
          </div>
          {s.document && controller && s.navigationVisible && <Sidebar controller={controller} />}
          {s.document && controller && (s.propertiesVisible || s.selectedAnnotationId) && (
            <Properties controller={controller} />
          )}
          {s.document && <NavigationRail controller={controller} />}
        </div>
      </RootErrorBoundary>
      {!s.document && (
        <Home
          open={open}
          recent={session.recent}
          recover={session.recover}
          refresh={session.refreshLocal}
          onError={session.report}
        />
      )}
      <Statusbar controller={controller} />
      {s.busy && (
        <div className="busy-indicator" aria-hidden="true">
          <LoaderCircle size={16} className="spinner" />
          {s.status}
        </div>
      )}
      <input
        hidden
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) session.open(file);
        }}
      />
      <GettingStarted
        ready={session.preferencesReady && !!controller && !session.password && !session.confirm}
      />
      {s.settingsOpen && <Settings />}
      {s.activeModal === "open-recent" && (
        <Dialog
          title="Open Recent Files"
          icon={<History size={18} />}
          onClose={() => {
            s.set({ activeModal: null });
          }}
        >
          <div className="export-options">
            {s.local.recents.length ? (
              s.local.recents.map((item) => (
                <button
                  type="button"
                  className="button"
                  key={item.id}
                  onClick={() => {
                    s.set({ activeModal: null });
                    session.recent(item.id, item.page);
                  }}
                >
                  {item.name}
                </button>
              ))
            ) : (
              <p>No recent PDFs yet.</p>
            )}
          </div>
        </Dialog>
      )}
      {session.password && (
        <Dialog
          title="Unlock PDF"
          icon={<LockKeyhole size={18} />}
          onClose={session.cancelPassword}
          priority
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              session.password?.submit(passwordValue);
              setPasswordValue("");
            }}
          >
            <p>{session.password.name}</p>
            <label>
              Password{" "}
              <input
                data-autofocus
                type="password"
                autoComplete="off"
                value={passwordValue}
                onChange={(e) => setPasswordValue(e.target.value)}
              />
            </label>
            {session.password.reason === 2 && (
              <p className="error-text" role="alert">
                That password did not work. Try again.
              </p>
            )}
            <div className="dialog-actions">
              <button type="button" className="button" onClick={session.cancelPassword}>
                Cancel
              </button>
              <button type="submit" className="button primary">
                Unlock PDF
              </button>
            </div>
          </form>
        </Dialog>
      )}
      {session.unsavedTabs && (
        <Dialog
          title="Close with unsaved documents?"
          icon={<Save size={18} />}
          onClose={session.cancelClose}
          priority
        >
          <p>These open documents have unsaved changes: {session.unsavedTabs.join(", ")}.</p>
          <div className="dialog-actions">
            <button type="button" className="button" onClick={session.cancelClose}>
              Keep editing
            </button>
            <button type="button" className="button" onClick={session.discardUnsavedAndClose}>
              Discard them and close
            </button>
            <button type="button" className="button primary" onClick={session.reviewUnsaved}>
              Show the first one
            </button>
          </div>
        </Dialog>
      )}
      {session.revertPending && (
        <Dialog
          title="Revert to the saved version?"
          icon={<RotateCcw size={18} />}
          onClose={session.cancelRevert}
          priority
        >
          <p>
            NavPDF opens the saved file again. Unsaved changes and undo history for this document
            are discarded and cannot be restored.
          </p>
          <div className="dialog-actions">
            <button type="button" className="button" onClick={session.cancelRevert}>
              Cancel
            </button>
            <button
              type="button"
              className="button primary"
              onClick={() => void session.confirmRevert()}
            >
              Revert
            </button>
          </div>
        </Dialog>
      )}
      {session.externalChange && (
        <Dialog
          title="The file changed on disk"
          icon={<RefreshCw size={18} />}
          onClose={session.keepExternalChange}
          priority
        >
          <p>
            Another app changed {session.externalChange} while it has unsaved edits here. Reload the
            version on disk and discard your edits, or keep your version.
          </p>
          <div className="dialog-actions">
            <button type="button" className="button" onClick={session.keepExternalChange}>
              Keep my version
            </button>
            <button
              type="button"
              className="button primary"
              onClick={() => void session.reloadExternalChange()}
            >
              Reload from disk
            </button>
          </div>
        </Dialog>
      )}
      {session.confirm && (
        <Dialog
          title="Save your changes?"
          icon={<Save size={18} />}
          onClose={session.cancelConfirm}
          priority
        >
          <p>
            This document has unsaved edits. Save them before continuing, or discard this session's
            changes.
          </p>
          <div className="dialog-actions">
            <button type="button" className="button" onClick={session.cancelConfirm}>
              Keep editing
            </button>
            <button type="button" className="button" onClick={session.discardAndContinue}>
              Discard
            </button>
            <button
              type="button"
              className="button primary"
              disabled={s.busy}
              onClick={() => void session.saveAndContinue()}
            >
              Save and continue
            </button>
          </div>
        </Dialog>
      )}
      <ToolErrorBoundary
        resetKey={s.activeModal ?? s.toolMode ?? ""}
        onError={() =>
          s.set({
            activeModal: null,
            toolMode: null,
            activeSnapshot: false,
            error:
              "That tool stopped unexpectedly and was closed. The open document and its unsaved changes are kept.",
          })
        }
      >
        {!s.document && s.toolMode && (
          <ToolPanel mode={s.toolMode} onClose={() => s.set({ toolMode: null })} />
        )}
        {s.activeSnapshot && <SnapshotTool onClose={() => s.set({ activeSnapshot: false })} />}
        {(s.activeModal === "annotations" ||
          (s.document &&
            (s.tool === "highlight" ||
              s.tool === "draw" ||
              s.tool === "text" ||
              s.tool === "shape" ||
              s.tool === "eraser"))) && (
          <AnnotationToolbar
            controller={controller}
            onClose={() => {
              s.set({ activeModal: null });
              if (
                s.tool === "highlight" ||
                s.tool === "draw" ||
                s.tool === "text" ||
                s.tool === "shape" ||
                s.tool === "eraser"
              ) {
                s.set({ tool: "select" });
                controller?.setTool("select");
              }
            }}
          />
        )}
        {s.activeModal === "command-palette" && (
          <CommandPalette
            onClose={() => s.set({ activeModal: null })}
            commands={[
              {
                id: "open",
                label: "Open PDF",
                description: "Choose a document",
                category: "pages",
                icon: FileText,
                action: open,
              },
              {
                id: "save",
                label: "Save",
                description: "Save the current document",
                category: "edit",
                icon: Save,
                action: () => {
                  void session.save(false);
                },
                disabled: !s.document,
              },
              {
                id: "save-as",
                label: "Save As",
                description: "Save a copy to a chosen destination",
                category: "edit",
                icon: Save,
                action: () => {
                  void session.save(true);
                },
                disabled: !s.document,
              },
              {
                id: "revert",
                label: "Revert",
                description: "Go back to the last saved version",
                category: "edit",
                icon: RotateCcw,
                action: session.revert,
                disabled: !s.document || !!s.document.unsaved,
              },
              {
                id: "undo",
                label: "Undo",
                description: "Undo the last document change",
                category: "edit",
                icon: History,
                action: () => {
                  controller?.undo();
                },
                disabled: !s.canUndo,
              },
              {
                id: "redo",
                label: "Redo",
                description: "Redo the last undone change",
                category: "edit",
                icon: History,
                action: () => {
                  controller?.redo();
                },
                disabled: !s.canRedo,
              },
              {
                id: "settings",
                label: "Settings",
                description: "Change reader preferences",
                category: "review",
                icon: FileText,
                action: () => s.set({ settingsOpen: true }),
              },
              {
                id: "shortcuts",
                label: "Keyboard Shortcuts",
                description: "Browse keyboard commands",
                category: "review",
                icon: FileText,
                action: () => s.set({ activeModal: "shortcuts" }),
              },
              {
                id: "about",
                label: "About NavPDF",
                description: "Version and components",
                category: "review",
                icon: Info,
                action: () => s.set({ activeModal: "about" }),
              },
            ]}
          />
        )}
        {s.activeModal === "present" && controller?.pdf && (
          <Presentation controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "rename-document" && s.document && (
          <RenameDocumentDialog onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "page-workspace" && (
          <PageWorkspace controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "print" && (
          <PrintDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {["create-pdf", "import-pdf", "combine-pdf", "create-text"].includes(
          s.activeModal ?? "",
        ) && (
          <CreatePdfDialog
            initialTab={CREATE_TABS[s.activeModal ?? ""] ?? "combine"}
            onLoad={(file) => session.open(file)}
            onClose={() => s.set({ activeModal: null })}
          />
        )}
        {s.activeModal === "add-text" && (
          <ContentEditor
            controller={controller}
            type="text"
            onClose={() => s.set({ activeModal: null })}
          />
        )}
        {s.activeModal === "add-image" && (
          <ContentEditor
            controller={controller}
            type="image"
            onClose={() => s.set({ activeModal: null })}
          />
        )}
        {ActiveTool && (
          <ActiveTool controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "add-link" && (
          <LinkDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "sticky-note" && controller && (
          <AnnotationNoteDialog
            controller={controller}
            onClose={() => s.set({ activeModal: null })}
          />
        )}
        {s.activeModal === "decorations" && (
          <DecorationsDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "attachments" && (
          <AttachmentsDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "forms" && (
          <FormManager controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "fill-sign" && (
          <FillAndSign controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "ocr" && (
          <OcrPanel controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "convert" && (
          <ExportDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {OFFICE_EXPORT_FORMATS.has(s.activeModal ?? "") && (
          <OfficeExport
            controller={controller}
            initialFormat={officeFormat(s.activeModal)}
            onClose={() => s.set({ activeModal: null })}
          />
        )}
        {s.activeModal === "redact" && (
          <RedactionTool controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "edit-objects" && (
          <ObjectEditor controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "bookmarks-edit" && (
          <BookmarkEditor controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "compare" && (
          <CompareDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "compress" && (
          <CompressDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "protect" && (
          <ProtectDialog
            controller={controller}
            onClose={() => s.set({ activeModal: null })}
            onSaveUnprotected={() => session.save(true, true)}
          />
        )}
        {s.activeModal === "certificate-sign" && (
          <CertificateSignature
            controller={controller}
            onClose={() => s.set({ activeModal: null })}
            onOpen={(file) => session.open(file)}
          />
        )}
        {s.activeModal === "design" && (
          <DesignTools controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
        {s.activeModal === "export-options" && <ExportOptions />}
        {s.activeModal === "about" && <AboutDialog onClose={() => s.set({ activeModal: null })} />}
        {s.activeModal === "properties" && (
          <PropertiesDialog controller={controller} onClose={() => s.set({ activeModal: null })} />
        )}
      </ToolErrorBoundary>
    </div>
  );
}
