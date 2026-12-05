# PDFCraft capability comparison

Reference: `storytold/pdfcraft` at `f0c9901c398372782a4eb001c95638289a5edab0`, inspected October 16, 2026.
Pre-integration NavPDF baseline: `d3963457a3bfbe0d85555c0f0e2657e4333e295e`.
The upstream `parity/acrobat-features.toml` contains 437 shipped and 93 partial entries.
Its other 308 entries are planned or not applicable, not implemented capabilities to port.
Upstream classifications describe upstream claims; they do not establish NavPDF gaps or successful interoperability.
This family-level comparison is a starting inventory, not a completed assessment of all 530 entries.

[ADR 0016](adr/0016-pdfcraft-capability-integration.md) records the architecture decision.
The two batches merged in PR 68 as `c09576f`; this comparison still describes a partial inventory.
The [delivery tracker](DELIVERY-PHASES.md) owns progress; the [verification ledger](VERIFICATION.md) owns acceptance evidence.
The [November gap programme](PDFCRAFT-NOVEMBER-GAPS.md) compares upstream `5644d56` and plans batches 12 to 17.
The [mid-November gap programme](PDFCRAFT-MID-NOVEMBER-GAPS.md) compares upstream `a11ea7a` and records batches 18 to 20.
The [December gap programme](PDFCRAFT-DECEMBER-GAPS.md) compares upstream `dc3ad35` and records batches 21 to 23.

| Family | Shipped or partial upstream entries | Source comparison and remaining work |
| --- | ---: | --- |
| Core | 46 | Upstream `crates/cos`, `crypt` and `engine` versus NavPDF native commands, filesystem and security modules. NavPDF already has bounded opening, atomic saving, undo and recovery. Encrypted editing/recovery, revision browsing, repair reporting and session reopening need individual implementation and fidelity checks. |
| Viewing | 66 | Upstream renderer and `ui-egui` versus `src/features/viewer` and the app shell. Both have navigation, layers, search and layouts. The first batch adds shared-catalog command search. Tabs, column selection, fit-visible, deep-zoom behavior and rendering edge cases remain unassessed at behavior level. |
| Editing | 39 | Upstream `crates/edit` versus NavPDF editor and document tools. Existing text/image editing is limited. Paragraph reflow, spacing, image transforms, object operations and action editing require separate behavior comparisons. |
| Organization | 51 | Upstream `crates/organize` versus NavPDF page workspace and PDF command services. The first batch adds top-level bookmark and measured-size ZIP splitting plus saved initial-view settings. Page transitions and preservation of fields, layers, attachments and navigation through composition remain open comparisons. |
| Comments | 55 | Upstream `crates/annot`, `xfdf` and `measure` versus NavPDF annotation tools and comment summaries. Existing annotations are not a missing feature family. Callouts, clouds, insertion/replacement marks, attachment comments, annotation XFDF/FDF, measurement snapping and dynamic stamps require further work. Form XFDF in the first batch does not implement annotation exchange. |
| Forms | 67 | Upstream forms, XFA and script crates versus NavPDF form manager and form-data services. The first batch adds editable-field XFDF import/export using existing validation. The second batch adds field alignment/distribution; additional field types, formatting, detection and XFA remain open. Embedded scripts and script-backed calculations are excluded by the retained safety policy. |
| Protection | 26 | Upstream crypt/redact/audit versus native `engine/protect.rs` and `engine/redact.rs`. Password protection and secure-redaction paths already exist. Encryption-option differences, redaction codes and faux-redaction auditing require independent output checks before equivalence claims. |
| Signatures | 33 | Upstream `crates/sign` versus native `engine/sign.rs` and signature UI. NavPDF already signs using local PKCS #12 files. Local DocMDP certification already exists under ADR 0009. Platform certificate stores, timestamps, revocation, long-term validation and trust management are not supplied by these batches. Network services need a separately scoped architecture decision. |
| OCR | 12 | Upstream OCR crate versus NavPDF local Vision integration. Recognition already exists. Batch OCR, preprocessing, camera perspective and cross-platform language behavior require comparison and native acceptance. |
| Creation/export | 16 | Upstream create/export versus NavPDF creation and conversion modules. NavPDF already supports images, Office-style exports, HTML, text and raster formats. Clipboard/text creation, batch behavior and fidelity remain to compare; format names alone do not prove equivalence. |
| Optimization | 25 | Upstream optimize/preflight versus NavPDF compression and sanitization. The second batch adds estimated space auditing; PDF/A validation/conversion, output intents and selective cleanup remain open. No PDF/A conformance claim is made. |
| Printing | 17 | Upstream print crate versus NavPDF system printing and imposition. The first batch adds bounded poster tiles with overlap. Poster output includes page content only. Annotation/form inclusion, grayscale, print preview and platform printer controls still need native comparisons. |
| Accessibility | 49 | Upstream `crates/a11y` versus NavPDF accessibility services/dialog. The first batch adds heading/list/table/nested-alt/formula structure checks and escaped HTML reports. Tag remediation, reading order, autotagging and remaining checker rules are open. Neither checker alone certifies PDF/UA compliance. |
| Automation/platform | 28 | Upstream automation, command registry, CLI and UI versus NavPDF typed native adapters and React shell. CLI/MCP, batch action workflows, UI control, localization and installer differences are separate unimplemented interfaces or unverified capabilities. No remote service or control channel is introduced. |

## Second batch mapping

The second batch was compared against the upstream checklist at `9e5b70d1c231d7db558e278a2622b519ca063494`, inspected October 16, 2026.
Each row names the upstream entry, the NavPDF implementation and its scoped limits.

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `edit.links-from-urls` | Link Tools, `services/pdf/link-tools.ts` and `features/editor/url-links.ts` | http, https and www addresses within one text item; addresses split across items or lines are not linked; link areas are estimated from text positions. |
| `edit.remove-all-links` | Link Tools | Removes link annotations only; bookmarks are unchanged. |
| `optimize.remove-invalid-links` | Link Tools | Removes internal links whose destination reaches no page and clears dead bookmark destinations while keeping titles and children; unreferenced named destinations are not pruned. |
| `organize.bookmarks-from-structure` | Bookmarks from Headings | Font-size heuristic over the text layer with up to four levels, reviewed before saving; document tags are not read. |
| `form.align-distribute-fields` | Move & Resize Fields arrangement | Align, centre, distribute and match sizes for widgets on one page relative to an anchor field; dragging on the page remains open. |
| `comment.measure-export` | Measure dialog Export CSV | Lists saved Line, PolyLine and Polygon annotations with a /Measure dictionary using their recorded captions. |
| `protect.redact-word-lists` | Redact PDF word list | Plain-text list of up to 500 entries searched in one pass; every entry is also audited after redaction. Redaction codes are not implemented because overlay text requires native redaction changes. |
| `optimize.audit-space` | Space Usage | Estimated serialized object sizes by content category with CSV export; not exact byte ranges of the original file. |
| `form.merge-to-spreadsheet` | Form Data merge action | One CSV row per filled PDF form with the union of editable fields; FDF and XFDF inputs are not merged. |
| `misc.compare-report` | Compare PDF Versions report | Printable PDF of counts and changed-text excerpts; characters outside the built-in Latin font print as "?". |

Replacing page colours (`a11y.replace-page-colors`) was assessed and deferred because PDF.js accepts page colours only when the viewer is constructed, so it needs viewer lifecycle work with its own acceptance.

## Remaining gap programme

On October 21, 2026 the upstream checklist at `416495145354828a9efefc39df381ba3ee8f864f` listed 438 shipped and 94 partial entries.
Since the previous reference it adds `organize.reverse-pages`, which NavPDF already provides, and `organize.custom-properties`.
A source review of `main` at `8e9b310` found the gaps below; items marked "decision" conflict with the repository's safety rules and proceed only with an accepted ADR, disabled by default.
The user asked for every gap, including the decision items, delivered in batches on one draft PR.

| Batch | Gaps | Status |
| --- | --- | --- |
| 3 | Cut, copy and paste pages; thumbnail size; trim, bleed and art boxes; page transitions; custom document properties; fonts list; polygon, connected-line, cloud and callout comments; insert and replace proposals; file attachment comments | Implemented; see the third batch mapping |
| 4 | List box, date and image fields; date picker; rename and lock; duplicate across pages; tab order; tooltip and appearance properties; naming from nearby labels; field detection; form preview | Implemented; see the fourth batch mapping |
| 5 | Encryption level and unencrypted metadata choices; password strength; whole-page redaction; redaction fill, overlay text and codes; faux-redaction audit | Implemented; see the fifth batch mapping |
| 6 | Print preview, grayscale, markups or fields only, print as image, odd/even/reverse; clipboard creation, batch conversion, GIF, BMP and JPEG 2000 input; multi-file OCR, skipping text pages, OCR preprocessing; finer optimizer discards | Implemented; see the sixth batch mapping |
| 7 | Document tabs, revert, reload on external change, session reopening; marquee zoom, fit visible, column selection, image copy, page-size hover, About; show or hide comments; high-contrast page colours; link appearance, layer and field actions; watermark or background from a file; ink eraser; line endings and dashed or cloudy borders; tool defaults; sign-here and image stamps | Implemented; see the seventh batch mapping |
| 8 | Trusted certificates, certificate viewer, changes after signing, signed-version view, signature appearance | Implemented; see the eighth batch mapping |
| 9 | Tags panel, reading order, autotagging, artifacts, untagged content | Implemented; see the ninth batch mapping |
| 10 | Guided actions and batch processing; PDF/A validation and conversion, output intents, standards panel | Implemented; see the tenth batch mapping |
| 11 (decision) | Form JavaScript and formatting scripts, XFA, network timestamps and long-term validation, command-line and MCP control, update checks, encrypted saving and autosave, localization, platform certificate stores and installers | Requires ADRs before implementation |

## Third batch mapping

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `organize.cut-copy-paste-pages` | Organize Pages Copy, Cut and Paste with Cmd/Ctrl+C, X and V | Copied pages are held in memory as a small PDF and can be pasted into another open document; extraction carries the same form and outline limits as Extract. |
| `organize.thumbnail-size` | Organize Pages thumbnail slider | 75% to 200%, with matching render resolution; not persisted between sessions. |
| `organize.page-boxes` (trim, bleed, art) | Page Boxes & Transitions | Margins are measured on the displayed page and mapped through rotation; boxes describe print production and never hide content. |
| `organize.page-transitions` | Page Boxes & Transitions | Standard /Trans dictionaries and /Dur advance times; NavPDF stores but does not animate transitions. |
| `organize.custom-properties` | Document Properties | Text entries in the information dictionary with names limited to letters, digits, `-`, `_` and `.`; XMP mirrors only standard fields. |
| `organize.fonts-list` | Document Properties fonts table | Fonts referenced by page and form XObject resources, with type, encoding and embedding; annotation appearance fonts are not listed. |
| `comment.polygon`, `comment.polyline` | Annotation toolbar point tools | Click points and finish with double-click or Enter; appearances are generated. |
| `comment.cloud` | Annotation toolbar cloud | Dragged rectangles saved as polygons with a cloudy border effect and generated scalloped appearance. |
| `comment.callout` | Annotation toolbar callout | FreeText callout with leader, knee and arrow; text uses the built-in Latin font, so other scripts are rejected. |
| `comment.insert-text`, `comment.replace-text` | Propose Text Edit | Caret for insertions; replacements group a strikeout with a caret carrying the new text. A selection across pages uses its first page. |
| `comment.attach-file-comment` | Attach File as Comment | Embedded file up to 50 MB at a corner or centre of the page; NavPDF never opens it automatically. |

Showing or hiding all comments moved to batch 7 because PDF.js fixes its annotation mode when the viewer is constructed, the same lifecycle work as high-contrast page colours.

## Fourth batch mapping

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `form.add-listbox` | Prepare Form, List Box | Options, default selection and optional multiple selection. |
| `form.add-date-field`, `form.date-picker` | Prepare Form, Date; viewer date picker | A text field carrying Acrobat's `AFDate_FormatEx` and `AFDate_KeystrokeEx` actions for readers that run form scripts. NavPDF reads the format name, never runs the actions, and swaps the field to a native date input while focused; text that is not a date in the field's format stays editable as text. |
| `form.add-image-field` | Prepare Form, Image | A push button showing a chosen PNG or JPEG; choosing a new image while filling needs form scripts and is not provided. |
| `form.props-general`, `form.props-appearance`, `form.rename-lock-fields` | Form Field Properties | Name (last segment), tooltip on the field and its widgets, font size, alignment, maximum length, comb, border and fill colours, the Locked and Hidden flags. Actions, format and validation properties belong to the script batch. |
| `form.duplicate-fields` | Form Field Properties, Duplicate across pages | Widgets sharing one value at the first widget's position; radio groups and signature fields are rejected. |
| `form.tab-order` | Form Field Properties, Tab order | Row, column or structure order for every page; manual per-field ordering is not provided. |
| `form.auto-detect-fields` | Detect & Name Fields | Underscore runs and box characters in horizontal text, skipping places already covered by a field. Drawn boxes and scanned forms without OCR are not detected. |
| `form.auto-name-fields` | Detect & Name Fields | The nearest label to the left on the same line, or just above, renamed as one edit. |
| `form.preview-form` | Prepare Form, Preview | Moves to the first field and focuses it for Tab-driven testing; forms are always fillable in NavPDF, so no separate mode is needed. |

## Fifth batch mapping

[ADR 0017](adr/0017-protection-options-and-redaction-labels.md) records the decisions.

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `protect.encryption-level` | Password Protect PDF, Encryption | AES-256 (default), AES-128, RC4 128-bit and RC4 40-bit; legacy levels accept passwords of at most 32 ASCII characters. |
| `protect.encrypt-except-metadata`, `core.unencrypted-metadata` | Password Protect PDF metadata option | AES levels only; the metadata stream stays readable to anyone holding the file. |
| `protect.password-strength` | Strength meter on both passwords | A local estimate from length, character variety and common patterns, not a guarantee. |
| `protect.redact-pages` | Redact PDF, Mark whole pages | Marks the displayed page bounds for each page in a range. |
| `protect.redaction-properties`, `protect.redaction-codes` | Redact PDF appearance | Fill colour and overlay text of up to 60 printable ASCII characters in Helvetica; US FOIA, Privacy Act and general code sets. The audit accepts only the exact label in its own font inside its region. |
| `protect.audit-faux-redactions` | Find Fake Redactions | Filled paths over text, unapplied Redact annotations and filled Square or Circle annotations; findings can be marked for redaction. Images, clipping and transparency are not analysed. |

## Sixth batch mapping

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `print.odd-even-reverse` | Print, Subset and Reverse page order | Parity follows page numbers within the chosen range. |
| `print.comments-and-forms` | Print, Comments and forms | Document and markups, document only, document and stamps, or form fields only; links stay because they draw nothing. Form fields only replaces page content with an empty stream in the printed copy. |
| `print.print-preview` | Print, Preview | Renders the prepared print copy, with the same pages, order, content and raster options that will be sent. |
| `print.grayscale`, `print.print-as-image` | Print, grayscale and Print as image | Pages are rendered with PDF.js at 150 or 300 dpi (limited to 16 megapixels and 8,192 pixels per edge) and rebuilt as JPEG pages; grayscale always uses this raster path, so printed text is not selectable. |
| `optimize.discard-javascript`, `discard-thumbnails`, `discard-tags`, `discard-bookmarks`, `discard-print-settings`, `discard-alternate-images`, `discard-comments`, `discard-metadata`, `discard-attachments`, `discard-private-data` | Compress PDF, Discard objects | Native discards before compression, each off by default and reported with a count. Fidelity checks compare against the document after the chosen discards. Multimedia covers Screen, Movie, Sound, RichMedia and 3D annotations. |
| `optimize.flatten-form-fields` | Compress PDF, Flatten form fields | Uses the existing flattener before compression; a flattening is kept even when compression saves no space. Signed documents are refused. |
| `create.from-images` (GIF, BMP, JPEG 2000) | Import / Convert to PDF | GIF, BMP and WebP are decoded by the web view, using the first frame of an animation. JPEG 2000 uses the macOS ImageIO decoder alongside HEIC and TIFF, with the same size limits; that Swift change is not compiled or tested in the Linux container. |
| `create.from-text` | Create PDF from Text or Clipboard | Typed text or a text file up to 5 MB, wrapped at word boundaries, with form feeds starting pages; built-in Helvetica or Courier, so characters outside Windows Latin 1 are rejected with the characters named. |
| `create.from-clipboard` | Create PDF from Text or Clipboard | Clipboard text, or a PNG or JPEG image pasted into the dialog or read with the clipboard API; the web view may ask for or deny clipboard access. |
| `create.create-multiple` | Import / Convert to PDF, Convert each file to its own PDF | Each listed file or page range becomes its own PDF in one ZIP archive with duplicate names numbered. |
| `ocr.recognize-multiple` | OCR Multiple Files | Up to 50 PDFs of up to 200 MB each, saved as searchable copies in a ZIP archive with a per-file result; password-protected files are reported as failures. |
| `ocr.skip-renderable-text` | Scan & OCR and OCR Multiple Files, Skip pages that already have text | Uses the existing digital-text check, which ignores earlier NavPDF OCR layers. |
| `ocr.despeckle`, `ocr.background-removal` | Scan & OCR and OCR Multiple Files, image cleanup | Grayscale, percentile contrast stretch, Otsu black and white (which drops light backgrounds) and isolated-speck removal, applied only to the image sent for recognition. Deskew, edge shadow and perspective correction are not provided. |

## Seventh batch mapping

Batch 7 is delivered in three parts on a new draft PR after PR 71 merged: viewer, document lifecycle and editing.

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `comment.show-hide-comments` | View options and View, Show/Hide, Hide or Show All Comments | Pages are drawn from a copy without comments and pop-ups, keeping fields and links; the copy is never saved. Fields cannot be filled while comments are hidden, page-view drawing tools show comments first, and any edit shows them again. Per-type hiding is not provided, and thumbnails still show comments. |
| `a11y.replace-page-colors` | Settings, Page colours | Off by default; four high-contrast presets or custom text and page colours with a contrast warning below 4.5:1. PDF.js draws text and line art in the text colour and fills pages with the page colour; images keep their colours. The document is unchanged. |
| `view.zoom-fit-visible` | View options, View, Zoom, Fit Visible and Command-3 | The current page's inked area, found by a render of at most 480 pixels with view rotation, spans the window width with a small margin; a blank page fits its width. |
| `view.marquee-zoom` | View options and View, Zoom, Marquee Zoom | Drag an area to fill the window with it, click to zoom in by 25% or Option-click to zoom out, both around the pointer, within the 25% to 500% zoom range. |
| `view.column-select` | Alt-drag (Option-drag) with the Select tool | Copies the text inside the rectangle, line by line, with Copy or the context menu. Characters of a span crossing the rectangle are chosen by position assuming even widths. Text markup from a column selection is not provided. |
| `view.copy-image` | Right-click an image, Copy image or Save image as PNG | The topmost image XObject under the pointer, following page, save and form matrices, is copied or saved as PNG at its own resolution. Inline images, image masks and shading are not found; the original JPEG bytes are not kept. |
| `view.page-size-hover` | Page size label | While the pointer is in the lower-left quarter of the page view, a label shows the current page's size after /Rotate and /UserUnit in inches and millimetres. |
| `view.about-dialog` | NavPDF, About NavPDF and the command palette | Application version, PDF.js version and a statement that PDF scripts are never run. |
| `view.document-tabs` | Tabs in the title bar, Window, Show Next or Previous Tab, and Control-Tab | Opening a document adds a tab and keeps the others open with their own undo history, page, zoom, rotation, view position and layer visibility; a new tab starts at the top. Closing a tab shows its neighbour, a background tab with unsaved changes is shown before it can close, and closing the window lists unsaved background tabs. Tabs cannot be reordered or moved to another window. |
| `core.revert` | File, Revert and the command palette | Asks first, then opens the saved file again at the same page with a new undo history. Unsaved imports and recovery copies have no saved file to revert to. |
| `core.reload-changed-files` | Settings, Reload a document when another app changes its file | On by default. Every 2 seconds the file's size and modification time are compared, and only a difference leads to comparing its SHA-256 hash with the version opened or saved. A document without unsaved changes reloads at the same page; one with unsaved changes asks whether to reload or keep it, and a moved or deleted file is reported once. A change that keeps the size and modification time is not noticed. |
| `core.reopen-last-session` | Settings, Reopen documents from the last session at startup | Off by default. Closing NavPDF records the saved files open in its tabs and their pages, and the next start reopens them in tabs once, skipping files that are gone. Unsaved imports and recovery copies are not recorded, and a password-protected file asks for its password again. |
| `comment.stamps-sign-here` | Add Stamp, Sign here | Sign Here, Initial Here, Witness, Accepted and Rejected as filled tags pointing left as the page is displayed, upright on rotated pages, named /NavPDFSignHere and so on. |
| `comment.stamps-custom` | Add Stamp, Picture or PDF page | A PNG, JPEG or a page of another PDF becomes a stamp appearance at the chosen size, keeping its shape and upright on rotated pages. Pictures are chosen each time; a saved stamp library is not provided. |
| `edit.watermark-add-file`, `edit.background-add` | Document Decorations, Watermark or Background, Picture or PDF page | Centred on the visible page at 10% to 100% of its displayed width, upright on rotated pages, with opacity and rotation; a watermark can go in front of or behind the content, a background always behind. Remove Decorations takes them away. There is no offset from the centre. |
| `comment.eraser` | Annotation toolbar, Ink eraser | Cuts freehand ink strokes where the eraser passes, 4 to 72 pixels across on screen, adding points along long segments so a cut falls between stored points; an emptied drawing and its pop-up are deleted. Each drag is one undo step. The remaining strokes are redrawn as straight segments, not curves. |
| `comment.line-endings` | Annotation properties, Start and End, Border | All ten /LE styles on lines and connected lines, and solid, dashed or cloudy borders (cloudy for rectangles, ovals and polygons), with an appearance NavPDF draws and redraws after later edits. Connected lines and polygons now appear in the comment list so they can be selected. |
| `comment.default-properties` | Annotation properties, Use this style for new ... annotations | Colour, width and opacity become the starting style for that shape kind, kept in settings. |
| `edit.action-set-ocg-state`, `edit.action-show-hide-field` | Add Link, Layers and Form Fields | Links that show, hide or toggle layers, show or hide form fields, or reset fields to their defaults. PDF.js runs the layer and reset actions; NavPDF runs show or hide on screen, reading the document only for pages with such links, and that change is not saved. Push-button field actions and other triggers are not provided, and scripts are never created. |
| Link appearance | Add Link, Border and When clicked | Invisible, solid, dashed or underline borders in a chosen colour, and invert, outline, push or no highlight on click. |

## Eighth batch mapping

Batch 8 extends the certificate signature dialog under [ADR 0018](adr/0018-local-signature-trust-and-inspection.md).

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `sign.trusted-certificates` | Certificate Signature, Trusted certificates | Up to 64 certificates added from a DER or PEM file or from a signature in the open document, kept on this device; Stop Trusting removes one. A signature is trusted when its verified chain reaches one of them and each certificate up to it was valid at the stated signing time. Platform certificate stores, revocation and timestamps are not used. |
| `sign.certificate-viewer` | Certificate details in each signature | Subject, issuer, validity dates, serial number and SHA-256 fingerprint for the signer and each issuer found, with trust buttons. Extensions and policies are not shown. |
| `sign.changes-after-signing` | Changes after this signature | Page count and content changes, comments, form field values and signatures added after a signature, at most 20, with whether a certified document's permission level allows them. Unexplained bytes are listed as other changes. |
| `sign.view-signed-version` | Open Signed Version | Opens the file as it was when that signature was applied, as an unsaved document in a new tab; refused for encrypted documents and for signatures that do not verify. |
| `sign.signature-appearance` | Appearance, Show the signature on a page | A framed Helvetica block with the signer's name, UTC time and reason in a chosen corner of a chosen page, upright on rotated pages. Non-Latin-1 characters print as "?", and images or handwritten marks are not offered. |

## Ninth batch mapping

Batch 9 adds Tags and Reading Order to the Tools catalog under [ADR 0019](adr/0019-tag-editing-and-autotagging.md).

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `a11y.tags-panel` | Tags and Reading Order list | Indirect tags reachable from the root as a collapsible hierarchy with page, content and annotation counts; finding by type or title keeps ancestors; selecting a tag goes to its page. Up to 20,000 tags are read and 400 rows drawn at once. New tags and deletion are not offered. |
| `a11y.tag-properties` | Selected tag fields | Type with standard suggestions, title, alternate text, actual text and language, one undoable change. Role-mapped types show their standard type. |
| `a11y.order-panel`, `a11y.reading-order-tool` | Move Earlier and Move Later | Moves a tag one place among its parent's children; moving across parents and a visual page order view are not provided. |
| `a11y.content-panel` | Content line under the selected tag | Text inside the tag's own marked content on its page, read through PDF.js. |
| `a11y.artifact-marking` | Mark as Artifact | For a tag that directly owns content on its page, the content becomes an artifact, its parent-tree slots are cleared and the tag is removed. Tags with child tags, annotations or content in form XObjects are refused. |
| `a11y.autotag`, `a11y.autotag-fields` | Tag Automatically | For an untagged document: P for text objects, Figure for images and forms, artifacts for other drawing, and Form, Link and Annot tags for annotations in drawing order, with a parent tree and structure tab order. No headings, lists or tables are detected. |
| `a11y.find-untagged` | Find Untagged Content | Per page, drawing operations outside tags and artifacts, and comments, links or fields without tags; up to 500 pages listed. |

## Tenth batch mapping

Batch 10 adds PDF/A and Standards under [ADR 0020](adr/0020-pdfa-validation-and-conversion.md) and Guided Actions to the Tools catalog.

| Upstream entry | NavPDF implementation | Scope and limits |
| --- | --- | --- |
| `optimize.pdfa-validate` | PDF/A and Standards, Check | PDF/A-2 and PDF/A-3 at levels b, u and a against the structural rules in ADR 0020, with counts, examples and a list of what is not checked. Not a certified validator; PDF/A-1 and PDF/A-4 are not offered. |
| `optimize.pdfa-convert` | Convert to PDF/A | Fixes metadata, identification, actions, annotation flags and appearance states, images, LZW, layers and attachments, adds an sRGB output intent, and keeps the result only when the check passes. Refused when fonts are not embedded, text lacks Unicode mapping, level a needs tags or language, or CMYK needs a CMYK intent. |
| `optimize.pdfa-accessible-levels` | Levels 2a and 3a, 2u and 3u | Level a also requires tags and a language; level u requires Unicode mapping for fonts that need it. |
| `optimize.output-intents` | Add sRGB Output Intent | A generated sRGB ICC profile as a GTS_PDFA1 intent; other conditions are not offered. |
| `optimize.standards-panel` | Standards this document declares | Declared PDF/A, PDF/UA and PDF/X with each output intent's condition and colour components. |
| `optimize.remove-standards-id` | Remove Standards Identification | Removes PDF/A and PDF/UA identification from XMP and PDF/X keys from the document information, keeping other metadata and output intents. |
| `misc.action-wizard-run` | Guided Actions, Run on This Document or Several files | Runs the steps in order on the open document as one undoable change, or on up to 50 files of up to 200 MB each, saved as copies in a ZIP archive with a result per file. A failing step stops that file and names the step; cancelling stops after the current step and saves nothing. Results are not written to a chosen folder. |
| `misc.action-wizard-create` | New Action, Copy and Edit | Up to 20 steps from nine kinds: text watermark, header and footer with page tokens, document properties, flattening, removing hidden information, compression, OCR (macOS), automatic tagging and PDF/A conversion. Watermark and header steps replace NavPDF decorations added before the action. Scripts and form detection are not offered. |
| `misc.action-wizard-manage` | Edit and Delete, kept in settings | Up to 50 saved actions, checked natively before they are stored; four built-in actions can be run or copied but not changed. Actions cannot be exported or shared. |
| `optimize.batch-optimize` | Guided Actions with a Reduce file size step | Any action, including compression and hidden-information removal, runs over several files at once. |

## Acceptance boundary

The additions are independent implementations using the established PDF engines and a dedicated XML parser, not copied upstream modules.
Tests cover their current contracts, including malformed input and stale results, but do not prove the entire upstream feature family.
Before full parity can be claimed, each shipped/partial upstream entry needs a NavPDF source/test mapping, a deliberate policy exclusion, or a completed implementation with native and independent-reader evidence.
The requested full outcome remains open.
