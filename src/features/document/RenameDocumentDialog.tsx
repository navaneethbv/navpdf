import { useId, useState } from "react";
import { FilePen } from "lucide-react";
import { ToolDialog } from "../../components/ToolDialog";
import { renameDocument } from "../../services/native";
import { useWorkspace } from "../../stores/workspace";

/** The name without its extension, which the rename keeps. */
export function nameStem(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Renames the open document's file in its own folder. Unsaved changes stay open and the next
 * save goes to the new name.
 */
export function RenameDocumentDialog({ onClose }: Readonly<{ onClose: () => void }>) {
  const id = useId();
  const document = useWorkspace((state) => state.document);
  const [name, setName] = useState(() => nameStem(document?.name ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const extension = document?.name.slice(nameStem(document.name).length) ?? "";

  const rename = async () => {
    if (!document) return;
    setBusy(true);
    setError("");
    try {
      const result = await renameDocument(document.id, name);
      const state = useWorkspace.getState();
      if (state.document?.id === document.id)
        state.set({
          document: { ...state.document, name: result.name },
          status: `Renamed to ${result.name}`,
        });
      useWorkspace.getState().set({
        tabs: useWorkspace
          .getState()
          .tabs.map((tab) => (tab.id === document.id ? { ...tab, name: result.name } : tab)),
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ToolDialog
      title="Rename File"
      icon={<FilePen size={18} />}
      onClose={onClose}
      busy={busy}
      error={error}
      primaryLabel="Rename"
      busyLabel="Renaming…"
      primaryDisabled={!name.trim() || !document}
      onPrimary={() => void rename()}
    >
      <label className="setting-title" htmlFor={`${id}-name`}>
        New name
      </label>
      <div className="inline-field">
        <input
          id={`${id}-name`}
          className="text-input"
          value={name}
          data-autofocus
          maxLength={255}
          disabled={busy}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        <span>{extension}</span>
      </div>
      <p className="field-hint">
        The file is renamed in its own folder and keeps its extension. Unsaved changes stay open and
        are saved under the new name. Names cannot contain / \ : * ? " &lt; &gt; |.
      </p>
    </ToolDialog>
  );
}
