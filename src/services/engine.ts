import { invoke } from "@tauri-apps/api/core";
import { native } from "./native";
import type {
  CertificateDetails,
  TrustListSummary,
  CertificateSummary,
  CompressionPreset,
  CompressionReport,
  DiscardOptions,
  StructureOptions,
  EditReport,
  EditRequest,
  EngineResult,
  PageObjects,
  ProtectedSave,
  ProtectionRequest,
  CoverUpReport,
  RedactionReport,
  RedactionRequest,
  SignatureInfo,
  SignedSave,
  SignRequest,
  DocumentStandards,
  PdfaLevel,
  PdfaReport,
  PrepressEdit,
  PrepressReport,
  StandardsEdit,
  TagEdit,
  TagReport,
  TagTree,
  UntaggedReport,
} from "../types/engine";

export const ENGINE_UNAVAILABLE =
  "This tool uses NavPDF's local PDF engine, which runs only in the desktop app.";

interface Outcome<R> {
  outputId: string | null;
  report: R;
}

function requireEngine() {
  if (!native) throw new Error(ENGINE_UNAVAILABLE);
}

/** Stages bytes natively so commands receive an opaque id instead of a large payload. */
async function stage(bytes: Uint8Array): Promise<string> {
  return await invoke<string>("engine_stage", bytes);
}

async function take(id: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await invoke<ArrayBuffer>("engine_take", { id }));
}

async function resolve<R>(outcome: Outcome<R>): Promise<EngineResult<R>> {
  return {
    bytes: outcome.outputId ? await take(outcome.outputId) : null,
    report: outcome.report,
  };
}

export function newJobId() {
  return crypto.randomUUID();
}

export async function cancelEngineJob(jobId: string) {
  if (native) await invoke("engine_cancel", { jobId });
}

export async function redactDocument(
  documentId: string,
  bytes: Uint8Array,
  request: RedactionRequest,
  jobId: string,
): Promise<EngineResult<RedactionReport>> {
  requireEngine();
  const inputId = await stage(bytes);
  return resolve(
    await invoke<Outcome<RedactionReport>>("engine_redact", {
      inputId,
      documentId,
      jobId,
      request,
    }),
  );
}

export async function compressDocument(
  bytes: Uint8Array,
  preset: CompressionPreset,
  jobId: string,
  discard?: DiscardOptions,
  structure?: StructureOptions,
): Promise<EngineResult<CompressionReport>> {
  requireEngine();
  const inputId = await stage(bytes);
  return resolve(
    await invoke<Outcome<CompressionReport>>("engine_compress", {
      inputId,
      jobId,
      preset,
      ...(discard && { discard }),
      ...(structure && { structure }),
    }),
  );
}

export async function inspectPage(bytes: Uint8Array, page: number): Promise<PageObjects> {
  requireEngine();
  const inputId = await stage(bytes);
  return invoke<PageObjects>("engine_inspect_page", { inputId, page });
}

/** A one-page PDF holding only the chosen image, for pasting with `pasteImage`. */
export async function copyImage(bytes: Uint8Array, page: number, objectId: string) {
  requireEngine();
  const inputId = await stage(bytes);
  return take(await invoke<string>("engine_copy_image", { inputId, page, objectId }));
}

/** Adds a copied image to a page, moved by (`dx`, `dy`) points. */
export async function pasteImage(
  bytes: Uint8Array,
  page: number,
  clip: Uint8Array,
  dx: number,
  dy: number,
) {
  requireEngine();
  const inputId = await stage(bytes);
  const clipId = await stage(clip);
  return take(await invoke<string>("engine_paste_image", { inputId, page, clipId, dx, dy }));
}

export async function editPage(
  bytes: Uint8Array,
  page: number,
  request: EditRequest,
  rgba?: Uint8Array,
): Promise<EngineResult<EditReport>> {
  requireEngine();
  const inputId = await stage(bytes);
  const imageId = rgba ? await stage(rgba) : null;
  return resolve(
    await invoke<Outcome<EditReport>>("engine_edit", {
      inputId,
      page,
      request,
      imageId,
    }),
  );
}

/** Opens the native Save As picker; resolves to null when the picker is cancelled. */
/** Text still extractable under covers, and unapplied redaction marks; read-only. */
export async function findCoverUps(bytes: Uint8Array): Promise<CoverUpReport> {
  requireEngine();
  const inputId = await stage(bytes);
  return invoke<CoverUpReport>("engine_find_cover_ups", { inputId });
}

/**
 * Matches of a typed regular expression in each text, as [start, end) offsets. The native
 * engine matches in linear time and refuses expressions that can match the empty string.
 */
export async function findPattern(
  pattern: string,
  caseInsensitive: boolean,
  texts: string[],
): Promise<[number, number][][]> {
  requireEngine();
  return await invoke<[number, number][][]>("engine_find_pattern", {
    request: { pattern, caseInsensitive, texts },
  });
}

export async function saveProtectedCopy(
  documentId: string,
  bytes: Uint8Array,
  expectedPages: number,
  request: ProtectionRequest,
): Promise<ProtectedSave | null> {
  requireEngine();
  const inputId = await stage(bytes);
  return invoke<ProtectedSave | null>("engine_save_protected", {
    inputId,
    documentId,
    expectedPages,
    request,
  });
}

export async function unlockDocument(
  documentId: string,
  password: string,
): Promise<Uint8Array<ArrayBuffer>> {
  requireEngine();
  return take(await invoke<string>("engine_unlock", { documentId, password }));
}

/** Opens the native certificate picker; resolves to null when the picker is cancelled. */
export async function chooseCertificate(password: string): Promise<CertificateSummary | null> {
  requireEngine();
  return await invoke<CertificateSummary | null>("engine_choose_certificate", { password });
}

/** Releases the decrypted signing key held by the native process. */
export async function forgetCertificate() {
  if (native) await invoke("engine_forget_certificate");
}

/** Signs a copy with the chosen certificate and opens the Save As picker; null when cancelled. */
export async function saveSignedCopy(
  documentId: string,
  bytes: Uint8Array,
  expectedPages: number,
  request: SignRequest,
): Promise<SignedSave | null> {
  requireEngine();
  const inputId = await stage(bytes);
  return invoke<SignedSave | null>("engine_save_signed", {
    inputId,
    documentId,
    expectedPages,
    request,
  });
}

/** Checks the certificate signatures in the file as it was opened. */
export async function verifySignatures(documentId: string): Promise<SignatureInfo[]> {
  requireEngine();
  return await invoke<SignatureInfo[]>("engine_verify_signatures", { documentId });
}

/** The revision of the opened file that a signature covers, to open as the signed version. */
export async function signedRevision(
  documentId: string,
  field: string,
): Promise<Uint8Array<ArrayBuffer>> {
  requireEngine();
  return take(await invoke<string>("engine_signed_revision", { documentId, field }));
}

/** Certificates trusted on this device for checking signatures. */
export async function trustedCertificates(): Promise<CertificateDetails[]> {
  requireEngine();
  return await invoke<CertificateDetails[]>("trust_list");
}

/** Trusts a certificate file chosen in the native picker; null when cancelled. */
export async function importTrustedCertificate(): Promise<CertificateDetails[] | null> {
  requireEngine();
  return await invoke<CertificateDetails[] | null>("trust_import");
}

/** Trusts a certificate carried in one of the open document's signatures. */
export async function trustSignatureCertificate(
  documentId: string,
  fingerprint: string,
): Promise<CertificateDetails[]> {
  requireEngine();
  return await invoke<CertificateDetails[]>("trust_signature_certificate", {
    documentId,
    fingerprint,
  });
}

export async function untrustCertificate(fingerprint: string): Promise<CertificateDetails[]> {
  requireEngine();
  return await invoke<CertificateDetails[]>("trust_remove", { fingerprint });
}

/** Trust lists loaded on this device: each list's name and certificate count. */
export async function trustLists(): Promise<TrustListSummary[]> {
  requireEngine();
  return await invoke<TrustListSummary[]>("trust_lists");
}

/** Loads a trust list file chosen in the native picker; null when cancelled. */
export async function importTrustList(): Promise<TrustListSummary[] | null> {
  requireEngine();
  return await invoke<TrustListSummary[] | null>("trust_list_import");
}

export async function removeTrustList(name: string): Promise<TrustListSummary[]> {
  requireEngine();
  return await invoke<TrustListSummary[]>("trust_list_remove", { name });
}

/** The structure tree of the document bytes. */
export async function readTags(bytes: Uint8Array): Promise<TagTree> {
  requireEngine();
  return await invoke<TagTree>("engine_tags", { inputId: await stage(bytes) });
}

/** Content and annotations without tags, page by page. */
export async function findUntagged(bytes: Uint8Array): Promise<UntaggedReport> {
  requireEngine();
  return await invoke<UntaggedReport>("engine_untagged", { inputId: await stage(bytes) });
}

/** Applies one tag edit and returns the edited document. */
export async function editTags(bytes: Uint8Array, edit: TagEdit): Promise<EngineResult<TagReport>> {
  requireEngine();
  const inputId = await stage(bytes);
  return resolve(await invoke<Outcome<TagReport>>("engine_tag_edit", { inputId, edit }));
}

/** Checks the document bytes against a PDF/A level. */
export async function validatePdfa(bytes: Uint8Array, level: PdfaLevel): Promise<PdfaReport> {
  requireEngine();
  return await invoke<PdfaReport>("engine_pdfa_validate", { inputId: await stage(bytes), level });
}

/** The standards a document declares and its output intents. */
export async function readStandards(bytes: Uint8Array): Promise<DocumentStandards> {
  requireEngine();
  return await invoke<DocumentStandards>("engine_standards", { inputId: await stage(bytes) });
}

/** Converts to PDF/A, adds an output intent or removes standards identification. */
export async function editStandards(
  bytes: Uint8Array,
  edit: StandardsEdit,
): Promise<EngineResult<{ message: string }>> {
  requireEngine();
  const inputId = await stage(bytes);
  return resolve(
    await invoke<Outcome<{ message: string }>>("engine_standards_edit", { inputId, edit }),
  );
}

/** Widens hairlines, converts colours, or adds or removes printer marks. */
export async function prepressDocument(
  bytes: Uint8Array,
  edit: PrepressEdit,
): Promise<EngineResult<PrepressReport>> {
  requireEngine();
  const inputId = await stage(bytes);
  return resolve(await invoke<Outcome<PrepressReport>>("engine_prepress", { inputId, edit }));
}

/** Prunes unreferenced objects, renumbers objects, and compresses streams. */
export async function pruneDocument(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  requireEngine();
  const inputId = await stage(bytes);
  const outputId = await invoke<string>("engine_prune", { inputId });
  return take(outputId);
}
