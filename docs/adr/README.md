# Architecture decisions

| Decision | Status |
| --- | --- |
| [0001: Tauri and PDF.js foundation](0001-tauri-pdfjs-foundation.md) | Accepted for Phase 1 |
| [0002: Standard text markup adapter](0002-standard-text-markup-adapter.md) | Accepted for Phase 2 |
| [0003: Secure signature storage](0003-secure-signature-storage.md) | Accepted for Phase 3 |
| [0004: Page mutation engine](0004-page-mutation-engine.md) | Accepted for Phase 4 |
| [0005: Local OCR engine](0005-local-ocr-engine.md) | Accepted for Phase 6 |
| [0006: Native PDF engine for protection, compression, edits and redaction](0006-native-pdf-engine.md) | Accepted for Phase 7 |
| [0007: Genuine Office export from the PDF text layer](0007-office-export.md) | Accepted for Phase 8 |
| [0008: Model-based local tools deferred](0008-local-intelligence-deferred.md) | Accepted for Phase 8 (scope decision) |
| [0009: Local certificate signatures from a PKCS #12 identity](0009-local-certificate-signatures.md) | Accepted for Phase 10 |
| [0010: Hosted and specialist integrations declined for this release](0010-optional-services-declined.md) | Accepted for Phase 10 (scope decision) |
| [0011: pdf-lib maintenance boundary and exit path](0011-pdf-lib-maintenance-and-exit.md) | Accepted for the pdf-lib maintenance boundary |
| [0012: GLib string iterator security backport](0012-glib-security-backport.md) | Accepted for September 20 security remediation |
| [0013: Local image import and document tool extensions](0013-imageio-import-and-document-tools.md) | Accepted for local macOS import and tools |
| [0014: Additional local export formats](0014-additional-export-formats.md) | Accepted for scoped text and raster exports |
| [0015: Document review and preparation tools](0015-document-review-tools.md) | Accepted for local review tools |
| [0016: Selective PDFCraft capability integration](0016-pdfcraft-capability-integration.md) | Accepted; broader comparison and acceptance remain open |
| [0017: Protection options, redaction labels and faux-redaction detection](0017-protection-options-and-redaction-labels.md) | Accepted for PDFCraft gap batch 5 |
| [0018: Local signature trust, inspection and visible appearances](0018-local-signature-trust-and-inspection.md) | Accepted for PDFCraft gap batch 8 |
| [0019: Tag editing, artifacts and automatic tagging](0019-tag-editing-and-autotagging.md) | Accepted for PDFCraft gap batch 9 |
| [0020: PDF/A checks, conversion and output intents](0020-pdfa-validation-and-conversion.md) | Accepted for PDFCraft gap batch 10 |
| [0021: Present mode, pinned tools, 3D models and an installed OCR engine](0021-presentation-pinned-tools-3d-and-external-ocr.md) | Accepted for PDFCraft gap batch 17; supersedes ADR 0010 for 3D authoring only |
| [0022: Regular expressions, text links and print production](0022-regular-expressions-text-links-and-print-production.md) | Accepted for PDFCraft gap batches 18 to 20 |
| [0023: File renaming, field locks and trust lists](0023-file-rename-field-locks-and-trust-lists.md) | Accepted for PDFCraft gap batches 21 to 23 |

Use the [template](template.md) for a new decision.
Dated context explains the original choice; later ADRs and the [delivery tracker](../DELIVERY-PHASES.md) determine current scope and acceptance.
