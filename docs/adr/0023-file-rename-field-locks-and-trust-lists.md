# ADR 0023: File renaming, field locks and trust lists

Date: December 5, 2026.
Status: accepted for PDFCraft gap batches 21 to 23; native, independent-reader and packaging acceptance remain open.

## Context

The [December gap programme](../PDFCRAFT-DECEMBER-GAPS.md) compared PDFCraft at `dc3ad35` and listed three capabilities that need a decision rather than a tool inside existing scope.
Renaming the open file changes a file on disk outside a save.
Field locks change when an existing signature is reported as invalid.
Trust lists widen which certificates can make a signature trusted.

## Decision

Renaming runs natively behind the document handle, never from a path supplied by the interface.
Only the name part changes; the folder and the extension stay.
Names with path separators, characters that are reserved on Windows, control characters, a leading space, a trailing dot or space, Windows device names or more than 255 bytes are refused on every system, so a file renamed on one desktop opens on another.
A document with unsaved changes, an imported document and a file that changed or disappeared since it was opened are refused, so recovery data and the saved source stay in step.
An existing file is never replaced: a hard link to the new name, followed by removing the old one, fails when the new name exists.
Where hard links are unavailable a checked rename is used, which leaves a short race with another process; this is not a compare-and-swap.

Field locks are read from the signature field's `/Lock` dictionary and from FieldMDP references in the signature value, both in the signed revision.
A lock added after signing therefore cannot make an earlier signature fail.
A locked field whose value or widgets changed, or that was removed, makes the signature invalid and is named in the result.
A lock that is present but unreadable gives an unsupported result rather than a pass.
Signing another signature field is not counted as a change to the form.

Trust lists are certificate files the user loads, as PEM blocks or concatenated DER, up to 16 MiB and 5,000 certificates each, and up to four lists.
They are stored on this device apart from individually trusted certificates and are never downloaded, refreshed or sent anywhere.
A listed certificate vouches for a signature only when every certificate between the signer and it is a CA certificate allowed to sign certificates, and the result names the list.
Certificates the user trusts individually are checked first.

## Alternatives

Renaming through the system file dialog was rejected because it cannot keep the document handle, recents and recovery data in step.
Reading the ETSI trusted list XML was rejected for this batch: it needs an XML parser, XML signature checks and service status and history rules, each with its own evidence.
Downloading the EU list of trusted lists was rejected because it adds a network service without an architecture decision for one.
Treating every listed certificate as a trust anchor for any chain was rejected because qualified service lists include certificates that should not vouch for unrelated end entities.

## Consequences

Users can rename a saved file without leaving NavPDF, but not one with unsaved edits.
Form changes forbidden by a signature's locks now show as invalid signatures; documents that relied on readers ignoring locks will report differently.
A trust list must be exported to certificate files before it can be loaded, and a revoked or withdrawn service still vouches until the user loads a newer list.
Renaming was tested on Linux; macOS and Windows file systems, Preview and Acrobat acceptance remain open.
