import { useEffect, useId, useRef, useState } from "react";
import { Heading } from "lucide-react";
import { ToolDialog } from "../../components/ToolDialog";
import { loadBookmarks, saveBookmarks } from "../../services/pdf/bookmarks";
import type { DocumentToolProps } from "../tools/document-tools";
import { errorMessage, useDocumentEdit } from "../document/use-document-edit";
import {
  headingBookmarks,
  suggestHeadings,
  type HeadingCandidate,
  type HeadingOrigin,
} from "./heading-bookmarks";

/** The most suggestions listed for review; longer lists are kept whole but listed in part. */
const LISTED = 200;

export function HeadingBookmarksDialog({ controller, onClose }: Readonly<DocumentToolProps>) {
  const id = useId();
  const [levels, setLevels] = useState(2);
  const [mode, setMode] = useState<"replace" | "append">("replace");
  const [headings, setHeadings] = useState<HeadingCandidate[] | null>(null);
  const [origin, setOrigin] = useState<HeadingOrigin>("size");
  /** Indexes of suggestions left out by the reviewer. */
  const [skipped, setSkipped] = useState<ReadonlySet<number>>(new Set());
  const [progress, setProgress] = useState("");
  const [loadError, setLoadError] = useState("");
  const { apply, busy, error } = useDocumentEdit(controller);
  const source = useRef(controller?.pdf);

  useEffect(() => {
    const pdf = controller?.pdf;
    source.current = pdf;
    if (!pdf) return;
    const abort = new AbortController();
    setHeadings(null);
    setSkipped(new Set());
    setLoadError("");
    suggestHeadings(pdf, levels, {
      signal: abort.signal,
      onProgress: (page, total) => setProgress(`Reading page ${page} of ${total}`),
    })
      .then((found) => {
        if (abort.signal.aborted) return;
        setOrigin(found.origin);
        setHeadings(found.headings);
      })
      .catch((cause: unknown) => {
        if (!abort.signal.aborted) setLoadError(errorMessage(cause));
      })
      .finally(() => {
        if (!abort.signal.aborted) setProgress("");
      });
    return () => abort.abort();
  }, [controller, levels]);

  const kept = headings?.filter((_, index) => !skipped.has(index)) ?? [];
  const toggle = (index: number) => {
    setSkipped((old) => {
      const next = new Set(old);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  };

  const save = async () => {
    if (!kept.length) return;
    const created = headingBookmarks(kept);
    const detectedFrom = source.current;
    const saved = await apply(`Created ${kept.length} bookmarks from headings`, async (bytes) => {
      if (detectedFrom !== controller?.pdf)
        throw new Error("The document changed after the headings were found. Reopen this tool.");
      const existing = mode === "append" ? await loadBookmarks(bytes) : [];
      return saveBookmarks(bytes, [...existing, ...created]);
    });
    if (saved) onClose();
  };

  return (
    <ToolDialog
      title="Bookmarks from Headings"
      icon={<Heading size={18} />}
      onClose={onClose}
      busy={busy}
      error={error || loadError}
      primaryLabel="Create Bookmarks"
      busyLabel="Creating…"
      primaryDisabled={!kept.length}
      onPrimary={() => void save()}
    >
      <div className="setting-group">
        <label className="setting-title" htmlFor={`${id}-levels`}>
          Heading levels
        </label>
        <select
          id={`${id}-levels`}
          className="text-input"
          value={levels}
          disabled={busy}
          onChange={(event) => setLevels(Number(event.target.value))}
        >
          {[1, 2, 3, 4].map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
        <label className="setting-title" htmlFor={`${id}-mode`}>
          Existing bookmarks
        </label>
        <select
          id={`${id}-mode`}
          className="text-input"
          value={mode}
          disabled={busy}
          onChange={(event) => setMode(event.target.value as "replace" | "append")}
        >
          <option value="replace">Replace them</option>
          <option value="append">Keep them and add the headings after</option>
        </select>
      </div>
      {progress && <output aria-live="polite">{progress}</output>}
      {headings && !headings.length && (
        <p className="field-hint">
          No headings were found. Headings are recognised by text larger than the body text.
        </p>
      )}
      {headings && headings.length > 0 && (
        <>
          <p className="field-hint" aria-live="polite">
            {origin === "tags"
              ? "Suggested from the document's heading tags."
              : "Suggested from text size; this document has no heading tags."}{" "}
            {kept.length} of {headings.length} will become bookmarks.
          </p>
          <ol className="check-list" aria-label="Suggested bookmarks">
            {headings.slice(0, LISTED).map((heading, index) => (
              <li
                key={`${heading.page}-${index}`}
                style={{ paddingLeft: `${(heading.level - 1) * 16}px` }}
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={!skipped.has(index)}
                    disabled={busy}
                    onChange={() => {
                      toggle(index);
                    }}
                  />
                  <span>
                    {heading.title} <span className="field-hint">page {heading.page}</span>
                  </span>
                </label>
              </li>
            ))}
            {headings.length > LISTED && <li>… and {headings.length - LISTED} more</li>}
          </ol>
        </>
      )}
      <p className="field-hint">
        Heading tags are used when the document has them; otherwise text larger than the body text,
        leaving out captions and bare numbers. Font weight is not read. Clear the ones you do not
        want, and rename or rearrange the bookmarks afterwards in Edit Bookmarks.
      </p>
    </ToolDialog>
  );
}
