# PDFCraft December gap programme

Reviewed December 5, 2026.
Previous reference: `storytold/pdfcraft` at `a11ea7ad8570871bac9e57cff62b0348a0b077f7`, committed November 15, 2026.
New reference: `storytold/pdfcraft` at `dc3ad35f9cb282fb92bc0b36c32205bd4a61bbac`, committed December 5, 2026.
NavPDF baseline: `4effd98` on `main`.

## How the gaps were found

Upstream made 1,855 commits between the two references.
Its `parity/acrobat-features.toml` checklist went from 473 shipped, 126 partial, 237 planned and 23 not-applicable entries to 476 shipped, 134 partial, 229 planned and 23 not-applicable entries.
No entry was removed.
Three entries are new and 11 existing entries changed status.
Each of those 14 entries was compared with NavPDF source by name, service and user interface.
Upstream classifications describe upstream claims; they do not establish NavPDF gaps or successful interoperability.
No upstream code was copied; each feature was written for NavPDF's own services and dialogs.
The [mid-November gap programme](PDFCRAFT-MID-NOVEMBER-GAPS.md) holds batches 18 to 20; the [delivery tracker](DELIVERY-PHASES.md) owns progress.

On December 5 the user asked for the latest upstream changes to be brought in.
Eleven entries are implemented in batches 21 to 23, two are deferred with the reason recorded, and one is declined under the safety rules.

## Batch 21: viewer aids and preferences

| Upstream entry | NavPDF behaviour | Status |
| --- | --- | --- |
| `view.rulers` | View, Rulers, and a toolbar button: horizontal and vertical rulers along the page area, in the measuring tool's units, with tick spacing that follows the zoom. | Implemented in `src/features/viewer/Rulers.tsx` and `ruler-ticks.ts`. Rulers measure from the visible page's top left corner; there are no guides to drag out of them. |
| `view.show-page-boxes` | View, Art, Trim and Bleed Boxes, and a toolbar button: outlines of the art (red), trim (green) and bleed (blue) boxes a page sets, clipped to the crop box. | Implemented in `src/features/viewer/page-boxes.ts`. Only boxes the page sets itself are drawn, and nothing is written to the file. |
| `misc.prefs-full-screen` | Settings: whether Escape ends a presentation. Present mode remembers its automatic advance interval and looping after the last page. Command or Control L always ends it. | Implemented as saved preferences; the interval is validated natively against the offered choices. Transitions are not offered. |
| `misc.prefs-forms` | Settings: whether the "This document has fields you can fill in." reminder appears; the reminder also has a "Don't show again" button. | Implemented. The reminder counts text, choice and check fields, not signature fields or push buttons, and a safety notice takes its place. |

## Batch 22: forms, bookmarks and text

| Upstream entry | NavPDF behaviour | Status |
| --- | --- | --- |
| `form.copy-paste-fields` | Form tools: Copy or Add to copied on chosen fields, then Paste as new fields on a chosen page. Each copy is a field of its own with the next free name, its source's value, flags and look, and separate appearance streams. On its source's page a copy moves one step right and down as shown. | Implemented in `src/services/pdf/field-clipboard.ts`. Signature fields are refused, the clipboard lasts for the session only, and structure parent numbers are dropped from copies rather than added to the tag tree. |
| `organize.suggest-outline` | Bookmarks from text styles now suggests headings from the document's tags when it is tagged, falls back to text size, skips captions and bare numbers, and lets each suggestion be unticked before bookmarks are added. | Implemented in `heading-bookmarks.ts`. Font weight is not read, and a tagged document's suggestions follow its tags even when they are poor. |
| `edit.line-paragraph-spacing` | Text style controls take any line spacing from 0.5 to 4 and a space after paragraphs, up to 144 points. | Implemented for text NavPDF places. Existing page text is not reflowed. |

## Batch 23: files, printing and signatures

| Upstream entry | NavPDF behaviour | Status |
| --- | --- | --- |
| `core.rename-file` | File, Rename, or a double-click or context menu on the document's tab: renames the saved file in its folder, keeping its extension, and updates recents, saved views and the session. | Implemented in `src-tauri/src/commands/rename.rs`. Unsaved and imported documents, files changed or missing on disk and names that are unsafe on any desktop system are refused. An existing file is not replaced; a hard link gives no-clobber where the file system supports it, and the fallback has a short check-then-rename race. Path length is not checked beyond the name. |
| `print.print-marks-bleeds` | Print, Marks and bleeds: the same printer marks as Print Production, drawn on the copy sent to the printer only. | Implemented in `PrintDialog.tsx` with the native prepress engine; desktop only. Physical printing and interaction with Print as Image were not checked. |
| `sign.field-mdp` | Signature checks read field locks from a signature field's `/Lock` and FieldMDP references in its value, in the signed revision, and mark the signature invalid when a locked field's value or widgets changed or the field was removed. An unreadable lock gives an unsupported result. | Implemented in `src-tauri/src/engine/sign/locks.rs`. Widget changes are compared by their printed entries, so a reordered but equivalent dictionary would also count as a change. Locks are not applied when signing. |
| `sign.eutl` | Certificate Signature, Trust lists: load up to four certificate files exported from trust lists, such as an EU or national list, as PEM or DER. A listed certificate vouches for a signature only through a chain of CA certificates, and the result names the list. | Implemented under [ADR 0023](adr/0023-file-rename-field-locks-and-trust-lists.md). Lists are never downloaded or updated, the ETSI XML format and its signature are not read, and service status and history are not checked. |

## Deferred entries

| Upstream entry | Reason |
| --- | --- |
| `comment.connector-lines` | Connector lines join on-page pop-up windows to their markups; NavPDF does not yet draw on-page pop-ups, which the mid-November programme also deferred. |
| `organize.page-templates` | Listing named page templates, adding pages from them and hiding them is possible without scripts, but field renaming on spawned pages and the effect on forms and tags need their own interoperability evidence. NavPDF will not run the template script path. |

## Declined entries

| Upstream entry | Reason |
| --- | --- |
| `misc.ui-screenshots` | Upstream takes window screenshots through an automation control channel. NavPDF has no external control channel, and adding one would let another process read document content from the window. |

## Verification

Each batch has focused unit and native tests listed in [verification](VERIFICATION.md#december-5-pdfcraft-december-gap-batches-21-to-23).
Packaged NavPDF, Preview and Acrobat acceptance were not run for these batches; the Linux container cannot run the macOS bundle.
