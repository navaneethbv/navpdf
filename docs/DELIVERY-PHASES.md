# Delivery tracker

Updated December 17, 2026 against `15c5689` on `main`.
This is the single current-status and handoff document.
The [acceptance checklist](phases/README.md) defines phase gates; the [verification ledger](VERIFICATION.md) records dated evidence.
The [product specification](PRODUCT-SPEC.txt) describes the original goals, with subsequent scope decisions in [ADRs](adr/README.md).
Implemented controls and passing automated tests do not establish complete native acceptance or Acrobat/PDFCraft parity.

## Current delivery

PR [66](https://github.com/navaneethbv/navpdf/pull/66) merged twenty local workflow additions and quality corrections as `d396345`.
PR [68](https://github.com/navaneethbv/navpdf/pull/68) merged two PDFCraft-compatible tool batches as `c09576f` on October 16.
GitHub records successful CI, native acceptance scripts, CodeQL, Codacy and SonarCloud Code Analysis for PR 68's final head.
The optional SonarCloud CI analysis job was skipped; it is separate from the successful automatic analysis.
These results do not close the outstanding native UI, parity or distribution gates.

The latest additions are tool search, poster tiling, saved initial-view preferences, bookmark/size splitting, form XFDF, expanded accessibility checks and HTML reports, link cleanup and creation, heading-based bookmarks, form-field arrangement, measurement CSV, redaction word lists, space auditing, merged form CSV and comparison reports.
[PDFCraft comparison](PDFCRAFT-COMPARISON.md) records their scope and remaining gaps.
The upstream checklist's 530 shipped or partial entries have not all received an individual NavPDF assessment.
On October 21 the user asked for every remaining PDFCraft gap, including items that need safety-rule decisions, on one draft PR in batches.
The [remaining gap programme](PDFCRAFT-COMPARISON.md#remaining-gap-programme) lists the batches and their status.
Batch 3 adds page clipboard operations, thumbnail sizing, print boxes, page transitions, custom properties, a fonts list and six comment types.
Batch 4 adds list box, date and image fields, a script-free date picker, field properties, duplication across pages, tab order, field detection, label-based naming and form preview.
Batch 5 adds RC4 and AES-128 encryption choices, unencrypted metadata, password strength, whole-page redaction, redaction colours, labels and code sets, and faux-redaction detection under [ADR 0017](adr/0017-protection-options-and-redaction-labels.md).
Batch 6 adds print subsets, reverse order, content choices, grayscale and image printing with a preview, optimizer discards with form flattening, GIF, BMP, WebP and JPEG 2000 input, text and clipboard creation, separate-file conversion, multi-file OCR, skipping pages with text and OCR image cleanup.
PR [71](https://github.com/navaneethbv/navpdf/pull/71) merged batches 3 to 6 on October 24; on the same day the user asked for batches 7 to 10 on a new draft PR.
Batch 7's viewer part adds hiding all comments, replacement page colours, Fit Visible, marquee zoom, Alt-drag column selection, copying or saving an image from the page, a page-size label and an About dialog.
Batch 7's lifecycle part adds document tabs, Revert, reloading a document whose file changed on disk and reopening the last session's documents.
Batch 7's editing part adds sign-here and picture stamps, watermarks and backgrounds from a picture or PDF page, an ink eraser, all ten line endings with dashed and cloudy borders, saved shape styles, and links that change layers or form fields with chosen borders.
Batch 8 adds a local trusted-certificate list, certificate details, changes after signing with certification checks, opening a signed version and visible signature appearances under [ADR 0018](adr/0018-local-signature-trust-and-inspection.md).
Batch 9 adds a Tags and Reading Order dialog with tag properties, reordering, artifacts, untagged content and automatic tagging under [ADR 0019](adr/0019-tag-editing-and-autotagging.md).
Batch 10's PDF/A part adds PDF/A-2 and PDF/A-3 checks and conversion, sRGB output intents and a standards panel under [ADR 0020](adr/0020-pdfa-validation-and-conversion.md); its actions part adds guided actions that run saved or built-in step sequences on the open document or on several files.
On November 8 the user asked for every capability added upstream since October 21; the [November gap programme](PDFCRAFT-NOVEMBER-GAPS.md) records each feature's scope, limits and status.
Batch 12 adds Markdown export, a recent-file limit, per-file view restoring, layer reset, compare filters and header and footer shrinking.
Batch 13 adds comment multi-selection, copy and paste, rotation-aware nudging, drag previews, reshape handles, Shift ortho drawing, part opacity, text-box border shapes and keeping drawing tools selected.
Batch 14 adds bookmark cut, copy and paste, bookmark JSON exchange, bookmarks from text styles, comment import from another PDF and export of selected comments.
Batch 15 adds image arranging and copy and paste, superscript and subscript text, field grids and Bates numbering across files.
Batch 16 adds PDF version compatibility, object stream control, CCITT Group 4 images, OCR straightening and turn detection, a low-confidence review and rich-text copying.
Batch 17 adds Present mode, pinned tools, 3D model authoring and listing and an optional installed Tesseract engine under [ADR 0021](adr/0021-presentation-pinned-tools-3d-and-external-ocr.md).
On November 15 the user asked for the latest upstream features; the [mid-November gap programme](PDFCRAFT-MID-NOVEMBER-GAPS.md) records each of the 25 changed entries as implemented, deferred or declined.
Batch 18 adds three optimizer discards, attachment descriptions, form tab numbers, a `_Redacted` save name, clickable plain-text web addresses and web bookmarks.
Batch 19 adds redaction marks by regular expression and batch 20 adds printer marks, hairline fixing and device colour conversion under [ADR 0022](adr/0022-regular-expressions-text-links-and-print-production.md).
The [November 15 code review](CODE-REVIEW-2026-11-15.md) lists open findings; none is fixed by claim alone.
A December 17 follow-up fixes findings 1, 6, 10, 12 and 14, records finding 11 as resolved by dependency updates, and adds a lint step for finding 4 that keeps the remaining unstyled class names in a shrinking list.
On December 5 the user asked for the latest upstream changes again; the [December gap programme](PDFCRAFT-DECEMBER-GAPS.md) records each of the 14 changed entries as implemented, deferred or declined.
Batch 21 adds rulers, page box outlines, presentation preferences and a form reminder preference.
Batch 22 adds form field copy and paste, reviewed bookmark suggestions from tags or text size, and free line and paragraph spacing for placed text.
Batch 23 adds renaming the open file, printer marks on the print copy, field lock checks for signatures and loaded trust lists under [ADR 0023](adr/0023-file-rename-field-locks-and-trust-lists.md).

## Phase status and remaining gates

Phase numbers preserve the original delivery order.
Historical acceptance applies only to the source and artifacts recorded in the ledger.
Reopened phases stay open until their remaining native and independent-reader gates are recorded.

| Phase | Implemented scope | Acceptance status and remaining work |
| --- | --- | --- |
| 1: Reader and file safety | Viewing, search, immutable range snapshots, validated atomic saves, recovery and replacement guards. | Historical native safety and 500-page round trips exist; renew changed lifecycle paths on the release candidate. |
| 2: Local annotations | Text markup, notes, ink, shapes, properties, comments, snapshots and local review exchange. | Historical native/reader evidence exists; broader rotated/cropped, non-ASCII and repeated-edit acceptance remains relevant after changes. |
| 3: Forms and Fill & Sign | Supported widgets, field creation/editing, numeric geometry and arrangement, form-data exchange, signature appearances and Keychain-backed storage. | Reopened: locked-Keychain/migration and combined native form/signature acceptance remain open; on-page field dragging and additional authoring/formatting are incomplete. |
| 4: Page operations | Create/import, reorder, rotate, crop, insert, extract, merge, split, native revisions and macOS printing. | Reopened: combined revision, undo/redo, save/reopen and preservation acceptance remains open; later merge evidence covers only the recorded subset. |
| 5: Content and decoration | Scoped text/image placement, transforms, headers/footers, watermarks, Bates numbering, links and attachments. | Historical evidence exists; verify repeated updates preserve source content and declared font/geometry support on changed paths. |
| 6: OCR and basic export | Real local Apple Vision recognition, searchable layers, review/correction, text and image exports. | Reopened: six native corpus samples and later saved-output checks exist; representative scan quality, latency, memory and full native acceptance remain open. |
| 7: Existing edits, protection and redaction | Simple-font text/image edits, AES-256 protected copies, measured compression and audited redaction. | Dedicated adversarial and historical native checks exist; keep per-operation independent audits and explicit rejection limits. |
| 8: Conversion and local tools | Genuine text-based Office and other exports; extractive passage retrieval. | Approved export subset has independent evidence; Office import and higher-fidelity conversion are absent, model generation/translation deferred by ADR 0008. |
| 9: Distribution and platforms | Historical unsigned Apple silicon app and DMG builds. | Open: current release packaging, clean-account installation, signing/notarization, physical printing, native accessibility/performance and Windows/Linux acceptance. |
| 10: Optional integrations | Local PKCS #12 signatures and DocMDP certification with independent integrity checks. | Approved signing subset has evidence; trust/revocation/timestamps remain outside it, remote services and specialist media declined by ADR 0010. |

## Next acceptance work

1. Resolve the release-only Rust E0463 macro-loading failure, rebuild the exact current app and DMG, and verify the disk image.
   Debug builds and earlier packages do not establish a current release package.
2. Complete native save, close and reopen in NavPDF and Preview for both PR 68 batches.
   Only tool-search interaction and the initial-view workflow have native development-build evidence; initial view has independent Preview inspection.
   Poster output has independent service-level checks, while XFDF, ZIP splits, accessibility reports and all second-batch native workflows remain open.
3. Finish the per-entry PDFCraft comparison, map source/tests and deliberate exclusions, then scope remaining compatible implementations in delivery order.
   Batches 12 to 17 need native save, close and reopen checks in NavPDF and Preview, Acrobat checks for 3D annotations, and Tesseract checks on Windows and Linux.
   Batches 21 to 23 need native rendering checks for rulers and page boxes, pasted fields and spacing in Preview and Acrobat, renaming on macOS and Windows file systems, physical printing with marks, and Acrobat comparison of field-lock and trust-list results.
4. Renew combined form, signature-storage, revision, OCR and save/recovery workflows on the current native build.
   Include rotated/cropped pages, mixed sizes, non-ASCII text, long-lived sessions and independent appearance checks.
5. Complete Phase 9 release gates against that candidate without treating automated acceptance scripts as GUI or distribution acceptance.

## Known limitations and follow-up

- Release packaging failed while loading `cssparser_macros` and, in fresh release targets, `time_macros`.
  The root cause remains unresolved; logs and toolchains are recorded in the ledger.
- A native comparison once stalled at Reading original page 1 and succeeded after relaunch.
  Its cause remains unresolved; retest repeated comparisons and sleep/wake in a long-lived session.
- Preview opens the PR 68 initial-view artifact on page 1 despite the saved page-2 destination.
  The preference is saved correctly, but readers can override it.
- Preview replaced sole top-level outline labels with the filename and showed inconsistent OCR search-result status in September 26 checks.
  PDFKit confirmed stored hierarchy and text matches; separately labeled Reviewed scan navigation remains unverified in Preview.
- Native compact layout, focus appearance and contrast acceptance is incomplete for recent tools.
  The October 16 capture did not reliably reflect the modal accessibility tree.
- Scanner acquisition, automatic document-edge/perspective correction, arbitrary text reflow, PDF/A conversion/validation, accessibility remediation and additional annotation/form tools remain broader capability gaps.
  OCR correction edits app-owned layers; Office exports reconstruct text and do not preserve general source layout.
- Operating system trust stores, trusted list XML and its signatures, revocation, timestamps and long-term validation, automation interfaces, localization and docking remain outside the delivered PDFCraft subset.
  Embedded-script execution and automatic external actions remain excluded.
- Large-document native revision recycling, timer/serialization cost and process memory still need measurement.
  Use `npm run perf:fixture`, `npm run perf:probe` and `npm run perf:drive`; earlier measurements are not current performance results.
  Domain/controller refactors and the production chunk-size advisory remain maintenance follow-up, not prerequisites to invent a new engine.
- Existing-file replacement has a fingerprint-to-rename race and is not a cross-process compare-and-swap.
  POSIX modes do not establish ACL, ownership or extended-attribute preservation.
  The real constrained-volume disk-full test remains ignored unless its disposable environment is available.

## Evidence rules

For each persisted tool change, record source revision, executable hash, synthetic fixture, actions, expected/actual result, saved output/hash and independent-reader results.
Retain source data, dirty state and recovery until a replacement or save commits.
Use the repository's required checks for application changes; documentation-only changes need content, link, instruction-parity and whitespace checks.
Report local checks, hosted checks, quality analysis, review policy, merge and distribution separately.
A skipped scan or a successful app-only build does not satisfy its separate analysis or DMG gate.
