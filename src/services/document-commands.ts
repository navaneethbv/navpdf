import { mapInOrder } from "../utils/async-sequence.ts";
import { OCR_REVIEW_KEY, validateOcrReview } from "./pdf/ocr-review.ts";
import { decodeBoundedStream } from "./pdf/bounded-stream.ts";
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFString,
  PDFDict,
  PDFNumber,
  PDFCheckBox,
  PDFDropdown,
  PDFRadioGroup,
  PDFTextField,
  PDFArray,
  PDFRef,
  PDFObject,
  PDFContext,
  StandardFonts,
  rgb,
  PDFRawStream,
  PDFStream,
  degrees,
  drawLinesOfText,
  drawRectangle,
  pushGraphicsState,
  concatTransformationMatrix,
  popGraphicsState,
  PDFOperator,
  PDFForm,
  PDFPage,
  PDFFont,
} from "pdf-lib";
import { pdfText } from "./pdf/text-string.ts";
import { appendTaggedStream, removeTaggedStreams } from "./pdf/content-streams.ts";
import {
  GENERATED_APPEARANCE,
  LINE_ENDINGS,
  generateAppearance,
  lineEndingSize,
  type LineEnding,
} from "./pdf/annotation-appearance.ts";
import {
  drawDecorationImage,
  embedDecorationImage,
  type DecorationImage,
} from "./pdf/decoration-images.ts";
import { stripExternalPageLinks } from "./pdf/link-targets.ts";
import { walkEmbeddedFiles } from "./pdf/name-tree.ts";
import { mergePreservingStructure } from "./pdf/merge.ts";
import { visibleBox, clampRectToBox } from "./pdf/page-box.ts";
import { FILL_OPACITY, STROKE_OPACITY } from "./pdf/annotation-appearance.ts";
import type { ShapeKind } from "../types/document";
import type { MergeInputItem, OperationManifestItem, OcrPageResult } from "../types/operations";

export type TextMarkupKind = "Highlight" | "Underline" | "StrikeOut";

export interface TextMarkupQuad {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface TextMarkupInput {
  page: number;
  quads: TextMarkupQuad[];
  contents?: string;
  color?: [number, number, number];
  opacity?: number;
  author?: string;
  id?: string;
}

const finite = (value: number) => Number.isFinite(value);

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const annotationId = (() => {
  let sequence = 0;
  return () => {
    sequence++;
    return `navpdf-annotation-${Date.now()}-${sequence}`;
  };
})();

export function toPdfDate(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const h = pad(date.getUTCHours());
  const min = pad(date.getUTCMinutes());
  const s = pad(date.getUTCSeconds());
  return `D:${y}${m}${d}${h}${min}${s}Z`;
}

/** Add interoperable text markup annotations without rebuilding page content. */
export async function addTextMarkupAnnotations(
  pdfBytes: Uint8Array,
  kind: TextMarkupKind,
  inputs: TextMarkupInput[],
): Promise<Uint8Array> {
  if (inputs.length === 0) throw new Error("At least one text markup is required.");
  const doc = await PDFDocument.load(pdfBytes);
  let added = 0;
  for (const input of inputs) {
    const pageIndex = input.page - 1;
    if (pageIndex < 0 || pageIndex >= doc.getPageCount()) continue;
    const page = doc.getPage(pageIndex);
    const box = visibleBox(page);
    const quads = input.quads
      .map((quad) => ({
        x1: clamp(quad.x1, box.x, box.x + box.width),
        y1: clamp(quad.y1, box.y, box.y + box.height),
        x2: clamp(quad.x2, box.x, box.x + box.width),
        y2: clamp(quad.y2, box.y, box.y + box.height),
      }))
      .filter((quad) => quad.x2 > quad.x1 && quad.y2 > quad.y1);
    if (quads.length === 0) continue;

    const rect = [
      Math.min(...quads.map((quad) => quad.x1)),
      Math.min(...quads.map((quad) => quad.y1)),
      Math.max(...quads.map((quad) => quad.x2)),
      Math.max(...quads.map((quad) => quad.y2)),
    ];
    const quadPoints = quads.flatMap((quad) => [
      quad.x1,
      quad.y2,
      quad.x2,
      quad.y2,
      quad.x1,
      quad.y1,
      quad.x2,
      quad.y1,
    ]);
    const color = (input.color ?? [1, 0.9, 0.2]).map((channel) => clamp(channel, 0, 1));
    const opacity = clamp(input.opacity ?? (kind === "Highlight" ? 0.4 : 1), 0, 1);
    const context = doc.context;
    const dateStr = toPdfDate();
    const annotation = context.obj({
      Type: "Annot",
      Subtype: kind,
      Rect: rect,
      QuadPoints: quadPoints,
      C: color,
      CA: opacity,
      F: 4,
      P: page.ref,
      M: pdfText(dateStr),
      CreationDate: pdfText(dateStr),
      NM: pdfText(input.id ?? annotationId()),
      T: pdfText(input.author ?? "NavPDF"),
      Contents: pdfText(input.contents ?? ""),
    });
    page.node.addAnnot(context.register(annotation));
    added++;
  }
  if (added === 0) throw new Error("No text markup could be placed on the page.");
  return doc.save();
}

export interface StickyNoteInput {
  page: number;
  x: number;
  y: number;
  contents: string;
  color?: [number, number, number];
  author?: string;
  size?: number;
  id?: string;
}

/** Add standard PDF sticky notes with persistent comments. */
export async function addStickyNote(
  pdfBytes: Uint8Array,
  input: StickyNoteInput,
): Promise<Uint8Array> {
  if (!input.contents.trim()) throw new Error("A sticky note needs some text.");
  const doc = await PDFDocument.load(pdfBytes);
  const pageIndex = input.page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount())
    throw new Error("Sticky note page is outside the document.");
  if (![input.x, input.y].every(finite)) throw new Error("Sticky note position is invalid.");
  const page = doc.getPage(pageIndex);
  const box = visibleBox(page);
  const size = clamp(input.size ?? 24, 12, 64);
  const x = clamp(input.x, box.x, Math.max(box.x, box.x + box.width - size));
  const y = clamp(input.y, box.y + size, box.y + box.height);
  const context = doc.context;
  const dateStr = toPdfDate();
  const textRef = context.nextRef();
  const popupRef = context.nextRef();
  const popupRect = [
    clamp(x + size, box.x, box.x + box.width),
    clamp(y - size - 80, box.y, box.y + box.height),
    clamp(x + size + 160, box.x, box.x + box.width),
    clamp(y, box.y, box.y + box.height),
  ];
  const annotation = context.obj({
    Type: "Annot",
    Subtype: "Text",
    Rect: [x, y - size, x + size, y],
    C: input.color ?? [0.96, 0.81, 0.35],
    F: 4,
    Name: "Comment",
    Open: false,
    P: page.ref,
    M: pdfText(dateStr),
    CreationDate: pdfText(dateStr),
    Popup: popupRef,
    NM: pdfText(input.id ?? annotationId()),
    T: pdfText(input.author ?? "NavPDF"),
    Contents: pdfText(input.contents.trim()),
  });
  const popup = context.obj({
    Type: "Annot",
    Subtype: "Popup",
    Rect: popupRect,
    P: page.ref,
    Parent: textRef,
    Open: false,
    M: pdfText(dateStr),
  });
  context.assign(textRef, annotation);
  context.assign(popupRef, popup);
  page.node.addAnnot(textRef);
  page.node.addAnnot(popupRef);
  return doc.save();
}

export interface ReplyInput {
  parentId: string;
  contents: string;
  author?: string;
  id?: string;
}

/** Add a standard PDF reply linked to an existing markup annotation. */
export async function addReply(pdfBytes: Uint8Array, input: ReplyInput): Promise<Uint8Array> {
  if (!input.contents.trim()) throw new Error("A reply needs some text.");
  const doc = await PDFDocument.load(pdfBytes);
  const found = findAnnotation(doc, input.parentId);
  if (!found) throw new Error("The parent annotation no longer exists.");
  const target = found.annotation.lookupMaybe(PDFName.of("Rect"), PDFArray)?.asRectangle();
  if (!target) throw new Error("The parent annotation has no usable bounds.");
  const context = doc.context;
  const parentEntry = found.annots.get(found.index);
  const reply = context.obj({
    Type: "Annot",
    Subtype: "Text",
    Rect: [
      target.x,
      target.y,
      target.x + Math.min(24, target.width),
      target.y + Math.min(24, target.height),
    ],
    F: 4,
    P: found.page.ref,
    IRT: parentEntry,
    RT: PDFName.of("R"),
    NM: pdfText(input.id ?? annotationId()),
    T: pdfText(input.author ?? "NavPDF"),
    Contents: pdfText(input.contents.trim()),
    M: pdfText(toPdfDate()),
  });
  found.page.node.addAnnot(context.register(reply));
  return doc.save();
}

export type ReviewState = "Accepted" | "Rejected" | "Cancelled" | "Completed";

/** Persist a PDF review state annotation linked to an existing comment. */
export async function setReviewState(
  pdfBytes: Uint8Array,
  annotationIdValue: string,
  state: ReviewState,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const found = findAnnotation(doc, annotationIdValue);
  if (!found) throw new Error("The annotation no longer exists.");
  const target = found.annotation.lookupMaybe(PDFName.of("Rect"), PDFArray)?.asRectangle();
  if (!target) throw new Error("The annotation has no usable bounds.");
  const context = doc.context;
  const stateAnnotation = context.obj({
    Type: "Annot",
    Subtype: "Text",
    Rect: [target.x, target.y, target.x + 1, target.y + 1],
    F: 4,
    P: found.page.ref,
    IRT: found.annots.get(found.index),
    RT: PDFName.of("Group"),
    State: PDFName.of(state),
    StateModel: PDFName.of("Review"),
    NM: pdfText(annotationId()),
    Contents: pdfText(`${state} ${annotationIdValue}`),
    M: pdfText(toPdfDate()),
  });
  found.page.node.addAnnot(context.register(stateAnnotation));
  return doc.save();
}

export interface StampInput {
  page: number;
  rect: [number, number, number, number];
  name?: string;
  contents?: string;
  id?: string;
}

/** Add a standard named stamp annotation with a bounded rectangle. */
export async function addStampAnnotation(
  pdfBytes: Uint8Array,
  input: StampInput,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const pageIndex = input.page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount())
    throw new Error("Stamp page is outside the document.");
  const page = doc.getPage(pageIndex);
  const box = visibleBox(page);
  const [x1, y1, x2, y2] = input.rect;
  const left = clamp(Math.min(x1, x2), box.x, box.x + box.width);
  const bottom = clamp(Math.min(y1, y2), box.y, box.y + box.height);
  const right = clamp(Math.max(x1, x2), box.x, box.x + box.width);
  const top = clamp(Math.max(y1, y2), box.y, box.y + box.height);
  if (right <= left || top <= bottom) throw new Error("Stamp must have a visible size.");
  const context = doc.context;
  const stamp = context.obj({
    Type: "Annot",
    Subtype: "Stamp",
    Rect: [left, bottom, right, top],
    Name: PDFName.of(input.name ?? "Approved"),
    F: 4,
    P: page.ref,
    NM: pdfText(input.id ?? annotationId()),
    Contents: pdfText(input.contents ?? input.name ?? "Approved"),
    M: pdfText(toPdfDate()),
  });
  page.node.addAnnot(context.register(stamp));
  return doc.save();
}

export interface ShapeInput {
  page: number;
  kind: ShapeKind;
  start: [number, number];
  end: [number, number];
  color?: [number, number, number];
  width?: number;
  opacity?: number;
  author?: string;
  id?: string;
}

/** Add standard PDF square, circle, and line annotations for drawn shapes. */
export async function addShapeAnnotation(
  pdfBytes: Uint8Array,
  input: ShapeInput,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const pageIndex = input.page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount())
    throw new Error("Shape page is outside the document.");
  if (![...input.start, ...input.end].every(finite)) throw new Error("Shape geometry is invalid.");
  const page = doc.getPage(pageIndex);
  const box = visibleBox(page);
  const clampPoint = ([x, y]: [number, number]): [number, number] => [
    clamp(x, box.x, box.x + box.width),
    clamp(y, box.y, box.y + box.height),
  ];
  const start = clampPoint(input.start);
  const end = clampPoint(input.end);
  if (start[0] === end[0] && start[1] === end[1])
    throw new Error("Shape must have a visible size.");
  const color = (input.color ?? [0.15, 0.38, 0.29]).map((channel) => clamp(channel, 0, 1));
  const lineWidth = clamp(input.width ?? 2, 0.5, 20);
  const opacity = clamp(input.opacity ?? 1, 0, 1);
  const isArrow = input.kind === "Arrow";
  const isLine = input.kind === "Line" || isArrow;
  const arrowheadSize = isArrow ? Math.max(10, lineWidth * 3) : 0;
  const margin = lineWidth / 2 + 2 + arrowheadSize;
  const minX = clamp(Math.min(start[0], end[0]) - margin, box.x, box.x + box.width);
  const minY = clamp(Math.min(start[1], end[1]) - margin, box.y, box.y + box.height);
  const maxX = clamp(Math.max(start[0], end[0]) + margin, box.x, box.x + box.width);
  const maxY = clamp(Math.max(start[1], end[1]) + margin, box.y, box.y + box.height);
  const context = doc.context;
  const dateStr = toPdfDate();
  const annotation = context.obj({
    Type: "Annot",
    Subtype: isLine ? "Line" : input.kind,
    Rect: [minX, minY, maxX, maxY],
    C: color,
    CA: opacity,
    F: 4,
    P: page.ref,
    M: pdfText(dateStr),
    CreationDate: pdfText(dateStr),
    BS: { W: lineWidth, S: "S" },
    NM: pdfText(input.id ?? annotationId()),
    T: pdfText(input.author ?? "NavPDF"),
    Contents: pdfText(""),
    ...(isLine
      ? {
          L: [start[0], start[1], end[0], end[1]],
          LE: [PDFName.of("None"), PDFName.of(isArrow ? "OpenArrow" : "None")],
        }
      : {}),
  });
  page.node.addAnnot(context.register(annotation));
  return doc.save();
}

export interface AnnotationUpdateInput {
  id: string;
  page?: number;
  rect?: [number, number, number, number];
  line?: [number, number, number, number];
  color?: [number, number, number];
  width?: number;
  opacity?: number;
  contents?: string;
  dx?: number;
  dy?: number;
  /** Start and end styles for a line or connected lines. */
  lineEndings?: [LineEnding, LineEnding];
  /** Cloudy applies to rectangles, ovals and polygons. */
  borderStyle?: "solid" | "dashed" | "cloudy";
  /** Interior colour of a rectangle, oval or polygon; null removes the fill. */
  fillColor?: [number, number, number] | null;
  /** Separate opacity of a rectangle's, oval's or polygon's line and fill. */
  strokeOpacity?: number;
  fillOpacity?: number;
}

/** Shapes with a line and a fill that NavPDF can draw at an opacity each. */
export const PART_OPACITY_SUBTYPES = new Set(["Square", "Circle", "Polygon"]);

/** Applies a shape's fill colour and part opacities. Returns true when one changed. */
function updatePartStyle(
  annotation: PDFDict,
  context: PDFContext,
  input: AnnotationUpdateInput,
): boolean {
  if (
    input.fillColor === undefined &&
    input.strokeOpacity === undefined &&
    input.fillOpacity === undefined
  )
    return false;
  const subtype = annotation.lookupMaybe(PDFName.of("Subtype"), PDFName)?.decodeText() ?? "";
  if (!PART_OPACITY_SUBTYPES.has(subtype))
    throw new Error("Only rectangles, ovals and polygons have a fill.");
  if (input.fillColor === null) annotation.delete(PDFName.of("IC"));
  else if (input.fillColor) {
    if (!input.fillColor.every(finite)) throw new Error("Fill color is invalid.");
    annotation.set(
      PDFName.of("IC"),
      context.obj(input.fillColor.map((channel) => clamp(channel, 0, 1))),
    );
  }
  for (const [value, key] of [
    [input.strokeOpacity, STROKE_OPACITY],
    [input.fillOpacity, FILL_OPACITY],
  ] as const) {
    if (value === undefined) continue;
    if (!finite(value)) throw new Error("Annotation opacity is invalid.");
    annotation.set(PDFName.of(key), PDFNumber.of(clamp(value, 0, 1)));
  }
  // Readers that draw the shape themselves use /CA for all of it; the line's value is closest.
  const stroke = annotation.lookupMaybe(PDFName.of(STROKE_OPACITY), PDFNumber)?.asNumber();
  if (stroke !== undefined) annotation.set(PDFName.of("CA"), PDFNumber.of(stroke));
  return true;
}

export function annotationIdentifier(value: unknown): string {
  if (!value) return "";
  if (value instanceof PDFRef) {
    return value.generationNumber === 0
      ? `${value.objectNumber}R`
      : `${value.objectNumber}R${value.generationNumber}`;
  }
  const str = typeof value === "string" ? value : "";
  const match = /^(\d+)\s+(\d+)\s+R$/.exec(str);
  if (match) {
    const num = match[1];
    const gen = Number.parseInt(match[2], 10);
    return gen === 0 ? `${num}R` : `${num}R${gen}`;
  }
  return str;
}

function matchesDirectAnnotationIndex(
  entry: PDFObject,
  index: number,
  directCount: number,
  target: number | null,
): boolean {
  if (target === null) return false;
  const isDirect = !(entry instanceof PDFRef);
  return (
    (isDirect && directCount === target) ||
    (isDirect && directCount - 1 === target) ||
    index === target
  );
}

function matchesAnnotationId(entry: PDFObject, annotation: PDFDict, id: string): boolean {
  const entryIdent = annotationIdentifier(entry);
  const entryRef =
    entry instanceof PDFRef ? `${entry.objectNumber}R${entry.generationNumber}` : null;
  const shortRef = entry instanceof PDFRef ? `${entry.objectNumber}R` : null;
  const name = annotation.lookupMaybe(PDFName.of("NM"), PDFString, PDFHexString)?.decodeText();
  return entryIdent === id || entryRef === id || shortRef === id || name === id;
}

function searchAnnotationPage(
  doc: PDFDocument,
  pageIndex: number,
  id: string,
  targetDirectIdx: number | null,
) {
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) return null;
  const page = doc.getPage(pageIndex);
  const annots = page.node.Annots();
  if (!annots) return null;
  let directCount = 0;
  for (let index = 0; index < annots.size(); index++) {
    const entry = annots.get(index);
    if (!(entry instanceof PDFRef)) directCount++;
    const annotation = annots.lookup(index, PDFDict);
    if (
      matchesDirectAnnotationIndex(entry, index, directCount, targetDirectIdx) ||
      matchesAnnotationId(entry, annotation, id)
    ) {
      return { page, annots, index, annotation };
    }
  }
  return null;
}

export function findAnnotation(doc: PDFDocument, id: string, targetPage?: number) {
  const directMatch = /^annot_(\d+)$/.exec(id);
  const targetDirectIdx = directMatch ? Number.parseInt(directMatch[1], 10) : null;

  if (targetPage !== undefined) {
    const match = searchAnnotationPage(doc, targetPage - 1, id, targetDirectIdx);
    if (match) return match;
  }

  for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex++) {
    if (targetPage !== undefined && pageIndex === targetPage - 1) continue;
    const match = searchAnnotationPage(doc, pageIndex, id, targetDirectIdx);
    if (match) return match;
  }
  return null;
}

type AnnotationBox = ReturnType<typeof visibleBox>;

function annotationHasEnding(annotation: PDFDict): boolean {
  const lineEndings = annotation.lookupMaybe(PDFName.of("LE"), PDFArray);
  return Boolean(
    lineEndings &&
    Array.from({ length: lineEndings.size() }).some((_, index) => {
      const value = lineEndings.lookupMaybe(index, PDFName)?.decodeText() ?? "None";
      return value !== "None";
    }),
  );
}

function setLineGeometry(
  annotation: PDFDict,
  context: PDFContext,
  box: AnnotationBox,
  start: [number, number],
  end: [number, number],
  width?: number,
) {
  annotation.set(PDFName.of("L"), context.obj([...start, ...end]));
  const existingBS = annotation.lookupMaybe(PDFName.of("BS"), PDFDict);
  const existingWidth = existingBS?.lookupMaybe(PDFName.of("W"), PDFNumber)?.asNumber();
  const lineWidth = clamp(width ?? existingWidth ?? 2, 0.5, 20);
  const arrowheadSize = annotationHasEnding(annotation)
    ? Math.max(10, lineEndingSize(lineWidth))
    : 0;
  const margin = lineWidth / 2 + 2 + arrowheadSize;
  annotation.set(
    PDFName.of("Rect"),
    context.obj([
      clamp(Math.min(start[0], end[0]) - margin, box.x, box.x + box.width),
      clamp(Math.min(start[1], end[1]) - margin, box.y, box.y + box.height),
      clamp(Math.max(start[0], end[0]) + margin, box.x, box.x + box.width),
      clamp(Math.max(start[1], end[1]) + margin, box.y, box.y + box.height),
    ]),
  );
}

function translateAnnotation(
  annotation: PDFDict,
  context: PDFContext,
  box: AnnotationBox,
  input: AnnotationUpdateInput,
) {
  if (input.dx === undefined && input.dy === undefined) return;
  const dx = input.dx ?? 0;
  const dy = input.dy ?? 0;
  const existingLine = annotation.lookupMaybe(PDFName.of("L"), PDFArray);
  if (existingLine?.size() === 4) {
    const start: [number, number] = [
      clamp((existingLine.get(0) as PDFNumber).asNumber() + dx, box.x, box.x + box.width),
      clamp((existingLine.get(1) as PDFNumber).asNumber() + dy, box.y, box.y + box.height),
    ];
    const end: [number, number] = [
      clamp((existingLine.get(2) as PDFNumber).asNumber() + dx, box.x, box.x + box.width),
      clamp((existingLine.get(3) as PDFNumber).asNumber() + dy, box.y, box.y + box.height),
    ];
    setLineGeometry(annotation, context, box, start, end, input.width);
    return;
  }
  const existingRect = annotation.lookupMaybe(PDFName.of("Rect"), PDFArray);
  if (existingRect?.size() !== 4) return;
  const rect = existingRect.asRectangle();
  annotation.set(
    PDFName.of("Rect"),
    context.obj([
      clamp(rect.x + dx, box.x, box.x + box.width),
      clamp(rect.y + dy, box.y, box.y + box.height),
      clamp(rect.x + rect.width + dx, box.x, box.x + box.width),
      clamp(rect.y + rect.height + dy, box.y, box.y + box.height),
    ]),
  );
}

function updateRectangle(
  annotation: PDFDict,
  context: PDFContext,
  box: AnnotationBox,
  rect?: [number, number, number, number],
) {
  if (!rect) return;
  if (!rect.every(finite)) throw new Error("Annotation geometry is invalid.");
  const [x1, y1, x2, y2] = rect;
  const left = clamp(Math.min(x1, x2), box.x, box.x + box.width);
  const bottom = clamp(Math.min(y1, y2), box.y, box.y + box.height);
  const right = clamp(Math.max(x1, x2), box.x, box.x + box.width);
  const top = clamp(Math.max(y1, y2), box.y, box.y + box.height);
  if (right <= left || top <= bottom) throw new Error("Annotation must have a visible size.");
  annotation.set(PDFName.of("Rect"), context.obj([left, bottom, right, top]));
}

function updateLine(
  annotation: PDFDict,
  context: PDFContext,
  box: AnnotationBox,
  line?: [number, number, number, number],
  width?: number,
) {
  if (!line) return;
  if (!line.every(finite)) throw new Error("Annotation line is invalid.");
  const [x1, y1, x2, y2] = line;
  const start: [number, number] = [
    clamp(x1, box.x, box.x + box.width),
    clamp(y1, box.y, box.y + box.height),
  ];
  const end: [number, number] = [
    clamp(x2, box.x, box.x + box.width),
    clamp(y2, box.y, box.y + box.height),
  ];
  if (start[0] === end[0] && start[1] === end[1])
    throw new Error("Annotation line must have a visible size.");
  setLineGeometry(annotation, context, box, start, end, width);
}

function updateAnnotationAppearance(
  annotation: PDFDict,
  context: PDFContext,
  input: AnnotationUpdateInput,
) {
  if (input.color) {
    if (!input.color.every(finite)) throw new Error("Annotation color is invalid.");
    annotation.set(
      PDFName.of("C"),
      context.obj(input.color.map((channel) => clamp(channel, 0, 1))),
    );
  }
  if (input.opacity !== undefined) {
    if (!finite(input.opacity)) throw new Error("Annotation opacity is invalid.");
    annotation.set(PDFName.of("CA"), PDFNumber.of(clamp(input.opacity, 0, 1)));
    annotation.delete(PDFName.of(STROKE_OPACITY));
    annotation.delete(PDFName.of(FILL_OPACITY));
  }
  if (input.width !== undefined) {
    if (!finite(input.width)) throw new Error("Annotation width is invalid.");
    annotation.set(PDFName.of("BS"), context.obj({ W: clamp(input.width, 0.5, 20), S: "S" }));
  }
  if (input.contents !== undefined) annotation.set(PDFName.of("Contents"), pdfText(input.contents));
}

const CLOUDY_SUBTYPES = new Set(["Square", "Circle", "Polygon"]);
const ENDING_SUBTYPES = new Set(["Line", "PolyLine"]);

/** Applies line endings and solid, dashed or cloudy borders. Returns true when one changed. */
function updateAnnotationStyle(
  annotation: PDFDict,
  context: PDFContext,
  input: AnnotationUpdateInput,
): boolean {
  const subtype = annotation.lookupMaybe(PDFName.of("Subtype"), PDFName)?.decodeText() ?? "";
  let changed = false;
  if (input.lineEndings) {
    if (!ENDING_SUBTYPES.has(subtype)) throw new Error("Only lines can have line endings.");
    if (!input.lineEndings.every((name) => (LINE_ENDINGS as readonly string[]).includes(name)))
      throw new Error("Choose a line ending from the list.");
    annotation.set(
      PDFName.of("LE"),
      context.obj(input.lineEndings.map((name) => PDFName.of(name))),
    );
    changed = true;
  }
  if (input.borderStyle) {
    if (input.borderStyle === "cloudy" && !CLOUDY_SUBTYPES.has(subtype))
      throw new Error("Only rectangles, ovals and polygons can have a cloudy border.");
    const existing = annotation.lookupMaybe(PDFName.of("BS"), PDFDict);
    const width = existing?.lookupMaybe(PDFName.of("W"), PDFNumber)?.asNumber() ?? 1;
    annotation.set(
      PDFName.of("BS"),
      context.obj(
        input.borderStyle === "dashed" ? { W: width, S: "D", D: [3, 2] } : { W: width, S: "S" },
      ),
    );
    if (input.borderStyle === "cloudy")
      annotation.set(PDFName.of("BE"), context.obj({ S: "C", I: 1 }));
    else annotation.delete(PDFName.of("BE"));
    changed = true;
  }
  return changed;
}

/** Grows a line's or connected lines' rectangle to hold their endings or cloudy border. */
function fitAnnotationRect(annotation: PDFDict, context: PDFContext, box: AnnotationBox) {
  const line = annotation.lookupMaybe(PDFName.of("L"), PDFArray);
  if (line?.size() === 4) {
    const [x1, y1, x2, y2] = line.asArray().map((value) => (value as PDFNumber).asNumber());
    setLineGeometry(annotation, context, box, [x1, y1], [x2, y2]);
    return;
  }
  const vertices = annotation.lookupMaybe(PDFName.of("Vertices"), PDFArray);
  if (!vertices || vertices.size() < 4) return;
  const values = vertices.asArray().map((value) => (value as PDFNumber).asNumber());
  const xs = values.filter((_, index) => index % 2 === 0);
  const ys = values.filter((_, index) => index % 2 === 1);
  const width =
    annotation
      .lookupMaybe(PDFName.of("BS"), PDFDict)
      ?.lookupMaybe(PDFName.of("W"), PDFNumber)
      ?.asNumber() ?? 1;
  const margin =
    width / 2 +
    2 +
    Math.max(
      annotationHasEnding(annotation) ? lineEndingSize(width) : 0,
      annotation.lookupMaybe(PDFName.of("BE"), PDFDict) ? 6 : 0,
    );
  annotation.set(
    PDFName.of("Rect"),
    context.obj([
      clamp(Math.min(...xs) - margin, box.x, box.x + box.width),
      clamp(Math.min(...ys) - margin, box.y, box.y + box.height),
      clamp(Math.max(...xs) + margin, box.x, box.x + box.width),
      clamp(Math.max(...ys) + margin, box.y, box.y + box.height),
    ]),
  );
}

/** Whether an annotation's normal appearance was drawn by NavPDF and can be redrawn. */
function hasGeneratedAppearance(annotation: PDFDict) {
  const appearance = annotation.lookupMaybe(PDFName.of("AP"), PDFDict);
  const normal = appearance?.lookup(PDFName.of("N"));
  return normal instanceof PDFRawStream || normal instanceof PDFStream
    ? normal.dict.get(PDFName.of(GENERATED_APPEARANCE)) !== undefined
    : false;
}

/** Update the persisted geometry and drawing properties of one annotation. */
export async function updateAnnotation(
  pdfBytes: Uint8Array,
  input: AnnotationUpdateInput,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const found = findAnnotation(doc, input.id, input.page);
  if (!found) throw new Error("The selected annotation no longer exists.");
  const box = visibleBox(found.page);
  const context = doc.context;
  found.annotation.set(PDFName.of("M"), pdfText(toPdfDate()));
  if (input.width !== undefined && !finite(input.width)) {
    throw new Error("Annotation width is invalid.");
  }
  translateAnnotation(found.annotation, context, box, input);
  updateRectangle(found.annotation, context, box, input.rect);
  updateLine(found.annotation, context, box, input.line, input.width);
  updateAnnotationAppearance(found.annotation, context, input);
  const restyled = updateAnnotationStyle(found.annotation, context, input);
  const reparted = updatePartStyle(found.annotation, context, input);
  // Endings and dashed or cloudy borders need an appearance to show alike in every reader; one
  // NavPDF drew earlier is redrawn so it follows every later change.
  if (restyled || reparted || hasGeneratedAppearance(found.annotation)) {
    if (restyled) fitAnnotationRect(found.annotation, context, box);
    const appearance = generateAppearance(doc, found.annotation);
    if (appearance) found.annotation.set(PDFName.of("AP"), context.obj({ N: appearance }));
  }
  return doc.save();
}

/** Remove one annotation while leaving page content and other annotations intact. */
function addRelatedRef(refsToDelete: Set<string>, value: PDFObject | undefined): boolean {
  if (!(value instanceof PDFRef)) return false;
  const key = value.toString();
  if (refsToDelete.has(key)) return false;
  refsToDelete.add(key);
  return true;
}

function collectReplyRefs(annots: PDFArray, refsToDelete: Set<string>): boolean {
  let changed = false;
  for (let i = 0; i < annots.size(); i++) {
    const entry = annots.get(i);
    const entryKey = entry instanceof PDFRef ? entry.toString() : null;
    if (!entryKey || refsToDelete.has(entryKey)) continue;
    const annotDict = annots.lookup(i, PDFDict);
    const replyTo = annotDict.get(PDFName.of("IRT"));
    if (!(replyTo instanceof PDFRef) || !refsToDelete.has(replyTo.toString())) continue;
    refsToDelete.add(entryKey);
    changed = true;
    addRelatedRef(refsToDelete, annotDict.get(PDFName.of("Popup")));
  }
  return changed;
}

function collectRelatedAnnotationRefs(
  annots: PDFArray,
  targetEntry: PDFObject,
  annotation: PDFDict,
): Set<string> {
  const refsToDelete = new Set<string>();
  addRelatedRef(refsToDelete, targetEntry);
  addRelatedRef(refsToDelete, annotation.get(PDFName.of("Popup")));
  addRelatedRef(refsToDelete, annotation.get(PDFName.of("Parent")));
  while (collectReplyRefs(annots, refsToDelete)) {
    // Continue until no new related references are found.
  }
  return refsToDelete;
}

function shouldDeleteAnnotation(
  index: number,
  foundIndex: number,
  entry: PDFObject,
  annotation: PDFDict,
  id: string,
  refsToDelete: Set<string>,
): boolean {
  const entryKey = entry instanceof PDFRef ? entry.toString() : null;
  const name = annotation.lookupMaybe(PDFName.of("NM"), PDFString, PDFHexString)?.decodeText();
  return index === foundIndex || (entryKey !== null && refsToDelete.has(entryKey)) || name === id;
}

export async function deleteAnnotation(
  pdfBytes: Uint8Array,
  id: string,
  page?: number,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  if (!deleteAnnotationIn(doc, id, page))
    throw new Error("The selected annotation no longer exists.");
  return doc.save();
}

/** Remove one annotation with its pop-up and replies from a loaded document. */
export function deleteAnnotationIn(doc: PDFDocument, id: string, page?: number): boolean {
  const found = findAnnotation(doc, id, page);
  if (!found) return false;

  const annots = found.annots;
  const targetEntry = annots.get(found.index);
  const refsToDelete = collectRelatedAnnotationRefs(annots, targetEntry, found.annotation);

  for (let i = annots.size() - 1; i >= 0; i--) {
    const entry = annots.get(i);
    const annotDict = annots.lookup(i, PDFDict);
    if (shouldDeleteAnnotation(i, found.index, entry, annotDict, id, refsToDelete)) {
      annots.remove(i);
    }
  }

  if (annots.size() === 0) found.page.node.delete(PDFName.of("Annots"));
  return true;
}

export async function rotatePages(
  pdfBytes: Uint8Array,
  pageIndices: number[],
  angleDegrees: number,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const total = doc.getPageCount();
  const indexSet = new Set(pageIndices.filter((i) => i >= 0 && i < total));
  for (let i = 0; i < total; i++) {
    if (indexSet.has(i)) {
      const page = doc.getPage(i);
      const current = page.getRotation().angle;
      page.setRotation(degrees((current + angleDegrees + 360) % 360));
    }
  }
  return doc.save();
}

export async function deletePages(
  pdfBytes: Uint8Array,
  pageIndices: number[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const total = doc.getPageCount();
  const sorted = [...new Set(pageIndices)].filter((i) => i >= 0 && i < total).sort((a, b) => b - a);

  if (sorted.length >= total) {
    throw new Error("Cannot delete all pages. A PDF must contain at least one page.");
  }

  for (const idx of sorted) {
    doc.removePage(idx);
  }
  return doc.save();
}

/**
 * Reorder pages in place.
 *
 * Rebuilding the document with `copyPages` would silently drop the catalog:
 * outlines, the AcroForm and its fields, and document metadata. Rearranging
 * the existing page tree keeps every catalog-level structure intact, so a
 * reorder is a pure permutation of the pages the document already has.
 */
export async function reorderPages(pdfBytes: Uint8Array, newOrder: number[]): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const total = doc.getPageCount();
  if (newOrder.length !== total) {
    throw new Error("Page order length must match document page count.");
  }
  const pages = doc.getPages();
  const reordered = newOrder.map((index) => {
    const page = pages[index];
    if (!page) {
      throw new Error(`Page order refers to a page that does not exist: ${index + 1}.`);
    }
    return page;
  });
  for (let i = total - 1; i >= 0; i--) {
    doc.removePage(i);
  }
  reordered.forEach((page, i) => doc.insertPage(i, page));
  return doc.save();
}

/** Duplicate selected pages in their original order, including page resources and annotations. */
export async function duplicatePages(
  pdfBytes: Uint8Array,
  pageIndices: number[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const selected = [...new Set(pageIndices)]
    .filter((index) => index >= 0 && index < doc.getPageCount())
    .sort((a, b) => a - b);
  let offset = 0;
  const copySelectedPage = async (originalIndex: number) => {
    const sourceIndex = originalIndex + offset;
    const [copy] = await doc.copyPages(doc, [sourceIndex]);
    return { sourceIndex, copy };
  };
  for await (const { sourceIndex, copy } of mapInOrder(selected, copySelectedPage)) {
    doc.insertPage(sourceIndex + 1, copy);
    offset++;
  }
  return doc.save();
}

/** Insert pages copied from another PDF without carrying external page links across documents. */
export async function insertDocumentPages(
  pdfBytes: Uint8Array,
  otherBytes: Uint8Array,
  atIndex: number,
  pageIndices?: number[],
): Promise<Uint8Array> {
  const destination = await PDFDocument.load(pdfBytes);
  const source = await PDFDocument.load(otherBytes);
  const all = source.getPageIndices();
  const selected = (pageIndices ?? all).filter((index) => index >= 0 && index < all.length);
  if (selected.length === 0) throw new Error("No valid pages selected to insert.");
  stripExternalPageLinks(source, new Set(selected));
  const copied = await destination.copyPages(source, selected);
  const index = Math.max(0, Math.min(atIndex, destination.getPageCount()));
  copied.forEach((page, offset) => destination.insertPage(index + offset, page));
  return destination.save();
}

/** Replace one page while retaining the destination page count and surrounding page order. */
export async function replacePage(
  pdfBytes: Uint8Array,
  pageIndex: number,
  otherBytes: Uint8Array,
  otherPageIndex = 0,
): Promise<Uint8Array> {
  const destination = await PDFDocument.load(pdfBytes);
  const source = await PDFDocument.load(otherBytes);
  if (pageIndex < 0 || pageIndex >= destination.getPageCount()) {
    throw new Error("Destination page is outside the document.");
  }
  if (otherPageIndex < 0 || otherPageIndex >= source.getPageCount()) {
    throw new Error("Source page is outside the document.");
  }
  stripExternalPageLinks(source, new Set([otherPageIndex]));
  const [replacement] = await destination.copyPages(source, [otherPageIndex]);
  destination.removePage(pageIndex);
  destination.insertPage(pageIndex, replacement);
  return destination.save();
}

export async function extractPages(
  pdfBytes: Uint8Array,
  pageIndices: number[],
): Promise<Uint8Array> {
  const srcDoc = await PDFDocument.load(pdfBytes);
  const total = srcDoc.getPageCount();
  const valid = pageIndices.filter((i) => i >= 0 && i < total);
  if (valid.length === 0) {
    throw new Error("No valid pages selected for extraction.");
  }
  stripExternalPageLinks(srcDoc, new Set(valid));
  const newDoc = await PDFDocument.create();
  const copied = await newDoc.copyPages(srcDoc, valid);
  for (const page of copied) {
    newDoc.addPage(page);
  }
  return newDoc.save();
}

export async function insertBlankPage(
  pdfBytes: Uint8Array,
  atIndex: number,
  width = 595.28,
  height = 841.89,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const total = doc.getPageCount();
  const idx = Math.max(0, Math.min(atIndex, total));
  doc.insertPage(idx, [width, height]);
  return doc.save();
}

export async function insertImagePage(
  pdfBytes: Uint8Array,
  atIndex: number,
  imageBytes: Uint8Array,
  type: "png" | "jpg",
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const image = type === "png" ? await doc.embedPng(imageBytes) : await doc.embedJpg(imageBytes);
  const total = doc.getPageCount();
  const idx = Math.max(0, Math.min(atIndex, total));
  const page = doc.insertPage(idx, [image.width, image.height]);
  page.drawImage(image, {
    x: 0,
    y: 0,
    width: image.width,
    height: image.height,
  });
  return doc.save();
}

export async function cropPages(
  pdfBytes: Uint8Array,
  pageIndices: number[],
  cropBox: { x?: number; y?: number; width: number; height: number },
): Promise<Uint8Array> {
  validateCropBox(cropBox);
  const doc = await PDFDocument.load(pdfBytes);
  const total = doc.getPageCount();
  const indexSet = new Set(pageIndices.filter((i) => i >= 0 && i < total));
  for (const index of indexSet) {
    cropPage(doc.getPage(index), cropBox);
  }
  return doc.save();
}

function validateCropBox(cropBox: { x?: number; y?: number; width: number; height: number }) {
  const invalid =
    !finite(cropBox.width) ||
    !finite(cropBox.height) ||
    cropBox.width <= 0 ||
    cropBox.height <= 0 ||
    (cropBox.x !== undefined && !finite(cropBox.x)) ||
    (cropBox.y !== undefined && !finite(cropBox.y));
  if (invalid) throw new Error("Crop dimensions must be positive finite values.");
}

function cropPage(
  page: ReturnType<PDFDocument["getPage"]>,
  cropBox: { x?: number; y?: number; width: number; height: number },
) {
  const box = visibleBox(page);
  const originX =
    cropBox.x !== undefined && cropBox.x >= box.x ? cropBox.x : box.x + (cropBox.x ?? 0);
  const originY =
    cropBox.y !== undefined && cropBox.y >= box.y ? cropBox.y : box.y + (cropBox.y ?? 0);
  const targetW = Math.min(cropBox.width, Math.max(0, box.x + box.width - originX));
  const targetH = Math.min(cropBox.height, Math.max(0, box.y + box.height - originY));
  if (targetW <= 0 || targetH <= 0) {
    throw new Error("The crop rectangle does not intersect the selected page.");
  }
  page.setCropBox(originX, originY, targetW, targetH);
}

export async function mergeDocuments(inputs: (Uint8Array | MergeInputItem)[]): Promise<Uint8Array> {
  return mergePreservingStructure(inputs);
}

export interface SplitResult {
  bytes: Uint8Array;
  manifest: OperationManifestItem;
}

export async function splitDocumentWithManifest(
  pdfBytes: Uint8Array,
  ranges: number[][],
  baseFilename = "split-part",
): Promise<SplitResult[]> {
  const results: SplitResult[] = [];
  let partIndex = 0;
  const splitRange = async (range: number[]): Promise<SplitResult | null> => {
    const srcDoc = await PDFDocument.load(pdfBytes);
    const total = srcDoc.getPageCount();
    const valid = range.filter((i) => i >= 0 && i < total);
    if (valid.length > 0) {
      partIndex++;
      stripExternalPageLinks(srcDoc, new Set(valid));
      const newDoc = await PDFDocument.create();
      const copied = await newDoc.copyPages(srcDoc, valid);
      for (const page of copied) {
        newDoc.addPage(page);
      }
      const savedBytes = await newDoc.save();
      return {
        bytes: savedBytes,
        manifest: {
          filename: `${baseFilename}-${partIndex}.pdf`,
          pageCount: valid.length,
          sourcePages: valid,
        },
      };
    }
    return null;
  };
  for await (const result of mapInOrder(ranges, splitRange)) {
    if (result) results.push(result);
  }
  return results;
}

export async function splitDocument(
  pdfBytes: Uint8Array,
  ranges: number[][],
): Promise<Uint8Array[]> {
  const results = await splitDocumentWithManifest(pdfBytes, ranges);
  return results.map((r) => r.bytes);
}

export function computeReorderMapping(newOrder: number[]): number[] {
  return [...newOrder];
}

export function computeDeleteMapping(total: number, deletedIndices: number[]): number[] {
  const delSet = new Set(deletedIndices);
  const mapping: number[] = [];
  for (let i = 0; i < total; i++) {
    if (!delSet.has(i)) {
      mapping.push(i);
    }
  }
  return mapping;
}

export function computeInsertMapping(
  total: number,
  insertIndex: number,
  insertedCount = 1,
): number[] {
  const mapping: number[] = [];
  for (let i = 0; i < insertIndex; i++) {
    mapping.push(i);
  }
  for (let i = 0; i < insertedCount; i++) {
    mapping.push(-1);
  }
  for (let i = insertIndex; i < total; i++) {
    mapping.push(i);
  }
  return mapping;
}

export async function createBlankDocument(
  pageCount = 1,
  width = 595.28,
  height = 841.89,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    doc.addPage([width, height]);
  }
  return doc.save();
}

export async function createDocumentFromImage(
  imageBytes: Uint8Array,
  type: "png" | "jpg",
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const image = type === "png" ? await doc.embedPng(imageBytes) : await doc.embedJpg(imageBytes);
  const page = doc.addPage([image.width, image.height]);
  page.drawImage(image, {
    x: 0,
    y: 0,
    width: image.width,
    height: image.height,
  });
  return doc.save();
}

/** Catalog-level structures that a whole-document rebuild cannot carry over. */
export type StructureSummary = {
  pages: number;
  hasOutline: boolean;
  formFields: number;
  title: string;
};

export async function inspectStructure(pdfBytes: Uint8Array): Promise<StructureSummary> {
  const doc = await PDFDocument.load(pdfBytes);
  let formFields: number;
  try {
    formFields = doc.getForm().getFields().length;
  } catch {
    // A malformed AcroForm is reported as carrying no readable fields.
    formFields = 0;
  }
  return {
    pages: doc.getPageCount(),
    hasOutline: !!doc.catalog.get(PDFName.of("Outlines")),
    formFields,
    title: doc.getTitle() ?? "",
  };
}

/**
 * Describe what extraction, merging, and splitting will drop.
 *
 * These operations compose a genuinely new document, so catalog structures
 * belonging to the source do not carry over. The roadmap requires warning
 * about that rather than dropping it silently. Returns "" when there is
 * nothing to lose.
 */
export async function describeStructureLoss(sources: Uint8Array[]): Promise<string> {
  let outlines = 0;
  let formFields = 0;
  const inspectSource = (bytes: Uint8Array) => inspectStructure(bytes).catch(() => null);
  for await (const summary of mapInOrder(sources, inspectSource)) {
    // An unreadable input is reported by the operation itself, not here.
    if (!summary) continue;
    if (summary.hasOutline) outlines++;
    formFields += summary.formFields;
  }
  const lost: string[] = [];
  if (outlines > 0) lost.push("bookmarks (document outline)");
  if (formFields > 0)
    lost.push(`${formFields} interactive form field${formFields === 1 ? "" : "s"}`);
  if (lost.length === 0) return "";
  return `This creates a new document, so ${lost.join(" and ")} will not carry over. The open document is unchanged.`;
}

export interface FormFieldDefinition {
  type:
    | "text"
    | "checkbox"
    | "radio"
    | "dropdown"
    | "listbox"
    | "date"
    | "image"
    | "button"
    | "signature";
  name: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
  defaultValue?: string;
  required?: boolean;
  readOnly?: boolean;
  multiline?: boolean;
  options?: string[];
  group?: string;
  /** List boxes: allow several selected options. */
  multiSelect?: boolean;
  /** Date fields: display format such as "yyyy-mm-dd". */
  dateFormat?: string;
  /** Image fields: the picture shown on the button. */
  image?: { bytes: Uint8Array; type: "png" | "jpg" };
}

/** Date display formats offered for date fields, in Acrobat's AFDate notation. */
export const DATE_FORMATS = [
  "yyyy-mm-dd",
  "mm/dd/yyyy",
  "dd/mm/yyyy",
  "d mmm yyyy",
  "mmm d, yyyy",
] as const;

interface FieldGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

function requireUnusedField(form: PDFForm, name: string) {
  if (form.getFieldMaybe(name)) throw new Error(`A form field named "${name}" already exists.`);
}

function addTextField(
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  requireUnusedField(form, definition.name);
  const field = form.createTextField(definition.name);
  if (definition.multiline) field.enableMultiline();
  if (definition.required) field.enableRequired();
  if (definition.readOnly) field.enableReadOnly();
  if (definition.defaultValue) field.setText(definition.defaultValue);
  field.addToPage(page, geometry);
}

function addCheckboxField(
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  requireUnusedField(form, definition.name);
  const field = form.createCheckBox(definition.name);
  if (definition.required) field.enableRequired();
  if (definition.readOnly) field.enableReadOnly();
  const value = (definition.defaultValue ?? "").toLowerCase();
  if (["true", "yes", "checked", "1"].includes(value)) field.check();
  field.addToPage(page, geometry);
}

function addRadioField(
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  const groupName = (definition.group || definition.name).trim();
  const radioGroup = getOrCreateRadioGroup(form, groupName);
  const optionName = definition.defaultValue || `Option ${radioGroup.getOptions().length + 1}`;
  radioGroup.addOptionToPage(optionName, page, geometry);
  if (definition.required) radioGroup.enableRequired();
  if (definition.readOnly) radioGroup.enableReadOnly();
}

function getOrCreateRadioGroup(form: PDFForm, groupName: string): PDFRadioGroup {
  const existing = form.getFieldMaybe(groupName);
  if (!existing) return form.createRadioGroup(groupName);
  if (existing instanceof PDFRadioGroup) return existing;
  throw new TypeError(`Field "${groupName}" already exists and is not a radio group.`);
}

function addDropdownField(
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  requireUnusedField(form, definition.name);
  const field = form.createDropdown(definition.name);
  const options = definition.options?.length ? definition.options : ["Option 1", "Option 2"];
  field.addOptions(options);
  if (definition.defaultValue && options.includes(definition.defaultValue)) {
    field.select(definition.defaultValue);
  }
  if (definition.required) field.enableRequired();
  if (definition.readOnly) field.enableReadOnly();
  field.addToPage(page, geometry);
}

function addListBoxField(
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  requireUnusedField(form, definition.name);
  const field = form.createOptionList(definition.name);
  const options = definition.options?.length ? definition.options : ["Option 1", "Option 2"];
  field.addOptions(options);
  if (definition.multiSelect) field.enableMultiselect();
  if (definition.defaultValue && options.includes(definition.defaultValue))
    field.select(definition.defaultValue);
  if (definition.required) field.enableRequired();
  if (definition.readOnly) field.enableReadOnly();
  field.addToPage(page, geometry);
}

/**
 * A text field with Acrobat's date format and keystroke actions. Readers that run form scripts
 * format and validate the date; NavPDF reads the format name for its date picker and never runs
 * the actions.
 */
function addDateField(
  doc: PDFDocument,
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  const format = definition.dateFormat ?? "yyyy-mm-dd";
  if (!(DATE_FORMATS as readonly string[]).includes(format))
    throw new Error("Choose a supported date format.");
  addTextField(form, page, { ...definition, multiline: false }, geometry);
  const field = form.getTextField(definition.name);
  const script = (code: string) => doc.context.obj({ S: "JavaScript", JS: pdfText(code) });
  field.acroField.dict.set(
    PDFName.of("AA"),
    doc.context.obj({
      F: script(`AFDate_FormatEx("${format}");`),
      K: script(`AFDate_KeystrokeEx("${format}");`),
    }),
  );
  for (const dict of new Set([
    field.acroField.dict,
    ...field.acroField.getWidgets().map((w) => w.dict),
  ]))
    if (!dict.has(PDFName.of("TU"))) dict.set(PDFName.of("TU"), pdfText(`Date (${format})`));
}

async function addImageField(
  doc: PDFDocument,
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  requireUnusedField(form, definition.name);
  if (!definition.image) throw new Error("Choose a PNG or JPEG image for the image field.");
  const image =
    definition.image.type === "png"
      ? await doc.embedPng(definition.image.bytes)
      : await doc.embedJpg(definition.image.bytes);
  const field = form.createButton(definition.name);
  field.addToPage("", page, geometry);
  field.setImage(image);
  if (definition.readOnly) field.enableReadOnly();
}

function addButtonField(
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  requireUnusedField(form, definition.name);
  const field = form.createButton(definition.name);
  field.addToPage(definition.label || definition.defaultValue || "Submit", page, geometry);
}

function addSignatureField(
  doc: PDFDocument,
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  requireUnusedField(form, definition.name);
  const context = doc.context;
  const appearance = context.formXObject([], {
    BBox: context.obj([0, 0, geometry.width, geometry.height]),
    Resources: context.obj({}),
  });
  const appearanceRef = context.register(appearance);
  const field = context.obj({
    Type: "Annot",
    Subtype: "Widget",
    FT: "Sig",
    T: pdfText(definition.name),
    F: 4,
    Rect: context.obj([
      geometry.x,
      geometry.y,
      geometry.x + geometry.width,
      geometry.y + geometry.height,
    ]),
    P: page.ref,
    AP: context.obj({ N: appearanceRef }),
  });
  const fieldRef = context.register(field);
  doc.catalog.getOrCreateAcroForm().addField(fieldRef);
  const annots = page.node.Annots() ?? context.obj([]);
  annots.push(fieldRef);
  page.node.set(PDFName.of("Annots"), annots);
}

async function createFormField(
  doc: PDFDocument,
  form: PDFForm,
  page: PDFPage,
  definition: FormFieldDefinition,
  geometry: FieldGeometry,
) {
  switch (definition.type) {
    case "listbox":
      addListBoxField(form, page, definition, geometry);
      break;
    case "date":
      addDateField(doc, form, page, definition, geometry);
      break;
    case "image":
      await addImageField(doc, form, page, definition, geometry);
      break;
    case "text":
      addTextField(form, page, definition, geometry);
      break;
    case "checkbox":
      addCheckboxField(form, page, definition, geometry);
      break;
    case "radio":
      addRadioField(form, page, definition, geometry);
      break;
    case "dropdown":
      addDropdownField(form, page, definition, geometry);
      break;
    case "button":
      addButtonField(form, page, definition, geometry);
      break;
    case "signature":
      addSignatureField(doc, form, page, definition, geometry);
      break;
  }
}

export async function addFormField(
  pdfBytes: Uint8Array<ArrayBuffer>,
  definition: FormFieldDefinition,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const form = doc.getForm();
  const pageIndex = definition.page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
    throw new Error(`Invalid page number ${definition.page}.`);
  }
  const page = doc.getPage(pageIndex);
  const box = visibleBox(page);

  const name = definition.name.trim();
  if (!name) throw new Error("Field name cannot be empty.");

  const x = clamp(definition.x, box.x, box.x + box.width - 10);
  const y = clamp(definition.y, box.y, box.y + box.height - 10);
  const width = Math.max(10, Math.min(definition.width, box.x + box.width - x));
  const height = Math.max(10, Math.min(definition.height, box.y + box.height - y));

  await createFormField(doc, form, page, definition, { x, y, width, height });

  return doc.save();
}

/** Creates several fields in one edit, for example from automatic detection. */
export async function addFormFields(
  pdfBytes: Uint8Array,
  definitions: FormFieldDefinition[],
): Promise<Uint8Array> {
  if (!definitions.length) throw new Error("Choose at least one field to create.");
  if (definitions.length > 1000) throw new Error("Create at most 1,000 fields at once.");
  const doc = await PDFDocument.load(pdfBytes);
  const form = doc.getForm();
  const create = (definition: FormFieldDefinition) => {
    const pageIndex = definition.page - 1;
    if (pageIndex < 0 || pageIndex >= doc.getPageCount())
      throw new Error(`Invalid page number ${definition.page}.`);
    const name = definition.name.trim();
    if (!name) throw new Error("Field name cannot be empty.");
    return createFormField(doc, form, doc.getPage(pageIndex), { ...definition, name }, definition);
  };
  // Fields are created one at a time so each sees the names of those before it.
  await definitions.reduce<Promise<unknown>>(
    (previous, definition) => previous.then(() => create(definition)),
    Promise.resolve(),
  );
  return doc.save();
}

export interface FormFieldUpdate {
  name: string;
  value?: string;
  checked?: boolean;
  required?: boolean;
  readOnly?: boolean;
}

function updateFieldFlags(field: ReturnType<PDFForm["getField"]>, update: FormFieldUpdate) {
  if (update.required !== undefined) {
    if (update.required) field.enableRequired();
    else field.disableRequired();
  }
  if (update.readOnly !== undefined) {
    if (update.readOnly) field.enableReadOnly();
    else field.disableReadOnly();
  }
}

type ChoiceField = PDFRadioGroup | PDFDropdown;

function applyChoiceFieldValue(field: ChoiceField, value: string) {
  if (!value) {
    field.clear();
    return;
  }
  if (!field.getOptions().includes(value)) {
    throw new Error(`The form option "${value}" is not available.`);
  }
  field.select(value);
}

function applyFieldValue(field: ReturnType<PDFForm["getField"]>, value: string | undefined) {
  if (value === undefined) return;
  if (field instanceof PDFTextField) {
    field.setText(value);
    return;
  }
  if (field instanceof PDFCheckBox) {
    if (value) field.check();
    else field.uncheck();
    return;
  }
  if (field instanceof PDFRadioGroup || field instanceof PDFDropdown) {
    applyChoiceFieldValue(field, value);
    return;
  }
  throw new Error(`Form field "${field.getName()}" does not accept text values.`);
}

/** Update an existing standard AcroForm field while preserving its widget. */
export async function updateFormField(
  pdfBytes: Uint8Array<ArrayBuffer>,
  update: FormFieldUpdate,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const form = doc.getForm();
  const name = update.name.trim();
  const field = form.getFieldMaybe(name);
  if (!field) throw new Error(`Form field "${name}" was not found.`);
  updateFieldFlags(field, update);
  if (field instanceof PDFCheckBox && update.checked !== undefined) {
    if (update.checked) field.check();
    else field.uncheck();
  } else {
    applyFieldValue(field, update.value);
  }

  return doc.save();
}

/** Remove an existing field and all of its widgets from a PDF. */
export async function deleteFormField(
  pdfBytes: Uint8Array<ArrayBuffer>,
  name: string,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const form = doc.getForm();
  const normalizedName = name.trim();
  const field = form.getFieldMaybe(normalizedName);
  if (!field) throw new Error(`Form field "${normalizedName}" was not found.`);
  form.removeField(field);
  return doc.save();
}

/** Validate glyph coverage for Standard 14 PDF fonts (WinAnsi encoding). */
export function validateStandardFontCoverage(text: string): {
  valid: boolean;
  unsupportedChars: string[];
} {
  const unsupported: string[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13) continue;
    const isWinAnsi =
      (code >= 32 && code <= 126) ||
      (code >= 160 && code <= 255) ||
      [
        0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
        0x0152, 0x017d, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122,
        0x0161, 0x203a, 0x0153, 0x017e, 0x0178,
      ].includes(code);
    if (!isWinAnsi && !unsupported.includes(ch)) {
      unsupported.push(ch);
    }
  }
  return {
    valid: unsupported.length === 0,
    unsupportedChars: unsupported,
  };
}

/** Legacy family names; `fontFace` with `bold` and `italic` selects any of the 12 text fonts. */
export type StandardFontFamily = "Helvetica" | "Helvetica-Bold" | "Times-Roman" | "Courier";
export type TextFontFace = "sans" | "serif" | "mono";
export type TextAlignment = "left" | "center" | "right" | "justify";

export interface InsertTextOptions {
  page: number; // 1-based page number
  text: string;
  x: number;
  y: number;
  fontSize?: number;
  fontFamily?: StandardFontFamily;
  fontFace?: TextFontFace;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: [number, number, number];
  alignment?: TextAlignment;
  maxWidth?: number;
  lineHeight?: number;
  /** Extra space after each paragraph, in points; a line break in the text starts a paragraph. */
  paragraphSpacing?: number;
  opacity?: number;
}

/** The most space that can be added after a paragraph, in points. */
export const MAX_PARAGRAPH_SPACING = 144;

/** Each line's distance below the first baseline, with paragraph spacing after paragraph ends. */
export function lineOffsets(
  lines: readonly { paragraphEnd: boolean }[],
  lineHeight: number,
  paragraphSpacing = 0,
) {
  const spacing = clamp(
    Number.isFinite(paragraphSpacing) ? paragraphSpacing : 0,
    0,
    MAX_PARAGRAPH_SPACING,
  );
  let extra = 0;
  return lines.map((line, index) => {
    const offset = index * lineHeight + extra;
    if (line.paragraphEnd) extra += spacing;
    return offset;
  });
}

interface TextLine {
  text: string;
  /** The last line of a paragraph is never stretched when justifying. */
  paragraphEnd: boolean;
}

/** Breaks one paragraph into lines no wider than `maxWidth`; overlong words get their own line. */
function wrapParagraph(
  para: string,
  font: { widthOfTextAtSize: (text: string, size: number) => number },
  fontSize: number,
  maxWidth: number,
): TextLine[] {
  const lines: TextLine[] = [];
  let currentLine = "";
  for (const word of para.split(/\s+/).filter(Boolean)) {
    const testLine = currentLine ? `${currentLine} ${word}` : word;
    if (font.widthOfTextAtSize(testLine, fontSize) <= maxWidth) {
      currentLine = testLine;
    } else {
      if (currentLine) lines.push({ text: currentLine, paragraphEnd: false });
      currentLine = word;
    }
  }
  if (currentLine) lines.push({ text: currentLine, paragraphEnd: false });
  const last = lines.at(-1);
  if (last) last.paragraphEnd = true;
  return lines;
}

function wrapText(
  text: string,
  font: { widthOfTextAtSize: (text: string, size: number) => number },
  fontSize: number,
  maxWidth: number | undefined,
): TextLine[] {
  return text
    .split("\n")
    .flatMap((para) =>
      maxWidth && para.trim()
        ? wrapParagraph(para, font, fontSize, maxWidth)
        : [{ text: para.trim() ? para : "", paragraphEnd: true }],
    );
}

const STANDARD_TEXT_FONTS: Record<
  TextFontFace,
  [StandardFonts, StandardFonts, StandardFonts, StandardFonts]
> = {
  // Regular, bold, italic, bold italic.
  sans: [
    StandardFonts.Helvetica,
    StandardFonts.HelveticaBold,
    StandardFonts.HelveticaOblique,
    StandardFonts.HelveticaBoldOblique,
  ],
  serif: [
    StandardFonts.TimesRoman,
    StandardFonts.TimesRomanBold,
    StandardFonts.TimesRomanItalic,
    StandardFonts.TimesRomanBoldItalic,
  ],
  mono: [
    StandardFonts.Courier,
    StandardFonts.CourierBold,
    StandardFonts.CourierOblique,
    StandardFonts.CourierBoldOblique,
  ],
};

function legacyFace(family: StandardFontFamily | undefined): { face: TextFontFace; bold: boolean } {
  switch (family) {
    case "Helvetica-Bold":
      return { face: "sans", bold: true };
    case "Times-Roman":
      return { face: "serif", bold: false };
    case "Courier":
      return { face: "mono", bold: false };
    default:
      return { face: "sans", bold: false };
  }
}

export function standardTextFont(
  options: Pick<InsertTextOptions, "fontFamily" | "fontFace" | "bold" | "italic">,
): StandardFonts {
  const legacy = legacyFace(options.fontFamily);
  const face = options.fontFace ?? legacy.face;
  const bold = options.bold ?? legacy.bold;
  const variant = (bold ? 1 : 0) + (options.italic ? 2 : 0);
  return STANDARD_TEXT_FONTS[face][variant];
}

function textOffset(
  alignment: InsertTextOptions["alignment"],
  containerWidth: number,
  lineWidth: number,
): number {
  if (alignment === "center") return (containerWidth - lineWidth) / 2;
  if (alignment === "right") return containerWidth - lineWidth;
  return 0;
}

type TextLineDraw = {
  x: number;
  y: number;
  size: number;
  color: ReturnType<typeof rgb>;
  opacity: number;
};

/** Draws one line word by word so the gaps fill the container; returns the drawn width. */
function drawJustifiedLine(
  page: PDFPage,
  font: PDFFont,
  words: string[],
  containerWidth: number,
  draw: TextLineDraw,
): number {
  const wordWidths = words.map((word) => font.widthOfTextAtSize(word, draw.size));
  const gap =
    (containerWidth - wordWidths.reduce((sum, width) => sum + width, 0)) / (words.length - 1);
  let cursor = draw.x;
  for (const [index, word] of words.entries()) {
    page.drawText(word, { ...draw, x: cursor, font });
    cursor += wordWidths[index] + gap;
  }
  return containerWidth;
}

/** A run of placed text: normal, superscript or subscript. */
export interface ScriptRun {
  text: string;
  script: "normal" | "super" | "sub";
}

/** Superscript and subscript size and baseline shift, as fractions of the font size. */
const SCRIPT_SCALE = 0.62;
const SCRIPT_RISE = { normal: 0, super: 0.36, sub: -0.16 } as const;

/**
 * Splits text marked with `^{...}` for superscript and `_{...}` for subscript into runs. A marker
 * without its closing brace is kept as typed.
 */
export function parseScriptRuns(text: string): ScriptRun[] {
  const runs: ScriptRun[] = [];
  const push = (value: string, script: ScriptRun["script"]) => {
    if (!value) return;
    const last = runs.at(-1);
    if (last?.script === script) last.text += value;
    else runs.push({ text: value, script });
  };
  let index = 0;
  while (index < text.length) {
    const marker = text.slice(index, index + 2);
    const close = marker === "^{" || marker === "_{" ? text.indexOf("}", index + 2) : -1;
    if (close > index + 2) {
      push(text.slice(index + 2, close), marker === "^{" ? "super" : "sub");
      index = close + 1;
    } else {
      push(text[index], "normal");
      index++;
    }
  }
  return runs;
}

function runsWidth(runs: ScriptRun[], font: PDFFont, size: number) {
  return runs.reduce(
    (total, run) =>
      total +
      font.widthOfTextAtSize(run.text, run.script === "normal" ? size : size * SCRIPT_SCALE),
    0,
  );
}

/** Draws script runs smaller on a raised or lowered baseline. */
function drawScriptRuns(page: PDFPage, font: PDFFont, runs: ScriptRun[], draw: TextLineDraw) {
  let x = draw.x;
  for (const run of runs) {
    const size = run.script === "normal" ? draw.size : draw.size * SCRIPT_SCALE;
    const y = draw.y + SCRIPT_RISE[run.script] * draw.size;
    page.drawText(run.text, { ...draw, x, y, size, font });
    x += font.widthOfTextAtSize(run.text, size);
  }
}

function drawTextContent(
  page: PDFPage,
  font: PDFFont,
  lines: TextLine[],
  options: InsertTextOptions,
  box: AnnotationBox,
) {
  const fontSize = clamp(options.fontSize ?? 14, 4, 144);
  const lineHeight = options.lineHeight ?? fontSize * 1.25;
  const colorTuple = options.color ?? [0.14, 0.2, 0.18];
  const color = rgb(colorTuple[0], colorTuple[1], colorTuple[2]);
  const opacity = options.opacity === undefined ? 1 : clamp(options.opacity, 0, 1);
  const x = clamp(options.x, box.x, box.x + box.width - 10);
  const y = clamp(options.y, box.y + fontSize, box.y + box.height - fontSize);
  const wrapWidth = options.maxWidth && options.maxWidth > 0 ? options.maxWidth : undefined;
  const offsets = lineOffsets(lines, lineHeight, options.paragraphSpacing);
  for (const [index, line] of lines.entries()) {
    if (!line.text) continue;
    const lineY = y - (offsets.at(index) ?? 0);
    const words = line.text.trim().split(/\s+/);
    const runs = parseScriptRuns(line.text);
    const hasScripts = runs.some((run) => run.script !== "normal");
    let lineX = x;
    let drawnWidth: number;
    if (
      options.alignment === "justify" &&
      wrapWidth &&
      !line.paragraphEnd &&
      words.length > 1 &&
      !hasScripts
    ) {
      drawnWidth = drawJustifiedLine(page, font, words, wrapWidth, {
        x,
        y: lineY,
        size: fontSize,
        color,
        opacity,
      });
    } else if (hasScripts) {
      drawnWidth = runsWidth(runs, font, fontSize);
      lineX = x + textOffset(options.alignment, wrapWidth ?? drawnWidth, drawnWidth);
      drawScriptRuns(page, font, runs, { x: lineX, y: lineY, size: fontSize, color, opacity });
    } else {
      drawnWidth = font.widthOfTextAtSize(line.text, fontSize);
      lineX = x + textOffset(options.alignment, wrapWidth ?? drawnWidth, drawnWidth);
      page.drawText(line.text, { x: lineX, y: lineY, size: fontSize, font, color, opacity });
    }
    if (options.underline) {
      const underlineY = lineY - fontSize * 0.12;
      page.drawLine({
        start: { x: lineX, y: underlineY },
        end: { x: lineX + drawnWidth, y: underlineY },
        thickness: Math.max(0.5, fontSize * 0.06),
        color,
        opacity,
      });
    }
  }
}

/** Insert multiline text with font selection, wrapping, and alignment. */
export async function insertTextContent(
  pdfBytes: Uint8Array,
  options: InsertTextOptions,
): Promise<Uint8Array> {
  if (!options.text.trim()) {
    throw new Error("Text content cannot be empty.");
  }
  const coverage = validateStandardFontCoverage(options.text);
  if (!coverage.valid) {
    throw new Error(
      `Unsupported characters for standard PDF fonts: ${coverage.unsupportedChars.join(", ")}`,
    );
  }
  const doc = await PDFDocument.load(pdfBytes);
  const pageIndex = options.page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
    throw new Error("Target page is outside the document.");
  }
  const page = doc.getPage(pageIndex);
  const box = visibleBox(page);

  const font = await doc.embedFont(standardTextFont(options));
  const fontSize = clamp(options.fontSize ?? 14, 4, 144);
  const wrapWidth = options.maxWidth && options.maxWidth > 0 ? options.maxWidth : undefined;
  // Script markers take no width, and script runs are measured at their own size.
  const measured = {
    widthOfTextAtSize: (value: string, size: number) =>
      runsWidth(parseScriptRuns(value), font, size),
  };
  const lines = wrapText(options.text, measured, fontSize, wrapWidth);
  drawTextContent(page, font, lines, options, box);
  return doc.save();
}

export interface InsertImageOptions {
  page: number; // 1-based page number
  imageBytes: Uint8Array;
  imageType: "png" | "jpg";
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maxWidth?: number;
  maxHeight?: number;
  opacity?: number;
  preserveAspectRatio?: boolean;
  rotationDegrees?: number;
}

/** Insert PNG/JPEG image with aspect-ratio preservation and custom position. */
export async function insertImageContent(
  pdfBytes: Uint8Array,
  options: InsertImageOptions,
): Promise<Uint8Array> {
  if (!options.imageBytes || options.imageBytes.length === 0) {
    throw new Error("Image data is empty.");
  }
  const doc = await PDFDocument.load(pdfBytes);
  const pageIndex = options.page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
    throw new Error("Target page is outside the document.");
  }
  const page = doc.getPage(pageIndex);
  const box = visibleBox(page);

  const img =
    options.imageType === "png"
      ? await doc.embedPng(options.imageBytes)
      : await doc.embedJpg(options.imageBytes);

  let drawWidth: number;
  let drawHeight: number;

  if (
    options.width !== undefined &&
    options.height !== undefined &&
    options.preserveAspectRatio === false
  ) {
    drawWidth = options.width;
    drawHeight = options.height;
  } else {
    const maxW = options.maxWidth ?? options.width ?? box.width * 0.5;
    const maxH = options.maxHeight ?? options.height ?? box.height * 0.5;
    const scale = Math.min(maxW / img.width, maxH / img.height, 1);
    drawWidth = img.width * scale;
    drawHeight = img.height * scale;
  }

  const drawX =
    options.x !== undefined
      ? clamp(options.x, box.x, box.x + box.width - drawWidth)
      : box.x + (box.width - drawWidth) / 2;
  const drawY =
    options.y !== undefined
      ? clamp(options.y, box.y, box.y + box.height - drawHeight)
      : box.y + (box.height - drawHeight) / 2;
  const opacity = options.opacity !== undefined ? clamp(options.opacity, 0, 1) : 1;
  const rotationDegrees = clamp(options.rotationDegrees ?? 0, -360, 360);

  page.drawImage(img, {
    x: drawX,
    y: drawY,
    width: drawWidth,
    height: drawHeight,
    opacity,
    rotate: degrees(rotationDegrees),
  });

  return doc.save();
}

export interface DecorationHeaderFooterSlot {
  left?: string;
  center?: string;
  right?: string;
}

export interface DocumentDecorationsOptions {
  header?: DecorationHeaderFooterSlot;
  footer?: DecorationHeaderFooterSlot;
  watermark?: {
    text?: string;
    opacity?: number;
    rotationDegrees?: number;
    fontSize?: number;
    color?: [number, number, number];
    /** A picture from a file, drawn instead of text. */
    image?: DecorationImage;
  };
  background?: {
    color?: [number, number, number];
    opacity?: number;
    /** A picture from a file, drawn behind the page's content instead of a tint. */
    image?: DecorationImage;
  };
  pageRange?: number[]; // 1-based page numbers; all if omitted
  /** Scale each page's original content into the band the header and footer leave free. */
  shrinkToFit?: boolean;
  metadata?: {
    title?: string;
    author?: string;
    date?: string;
  };
}

/** Remove app-owned decorations from specified or all pages without touching other content. */
export async function removeDocumentDecorations(
  pdfBytes: Uint8Array,
  pageRange?: number[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const total = doc.getPageCount();
  const targetIndices = new Set(
    pageRange && pageRange.length > 0
      ? pageRange.map((p) => p - 1).filter((i) => i >= 0 && i < total)
      : Array.from({ length: total }, (_, i) => i),
  );

  for (const pageIndex of targetIndices) {
    const page = doc.getPage(pageIndex);
    removeTaggedStreams(doc, page, "NavPDF_Decoration");
  }

  return doc.save();
}

/** Apply headers, footers, watermarks, or background fills with app-owned stream tagging. */
function decorationTexts(options: DocumentDecorationsOptions): string[] {
  return [
    options.watermark?.text?.trim() ? options.watermark.text : undefined,
    options.header?.left,
    options.header?.center,
    options.header?.right,
    options.footer?.left,
    options.footer?.center,
    options.footer?.right,
    options.metadata?.title,
    options.metadata?.author,
    options.metadata?.date,
  ].filter((text): text is string => Boolean(text));
}

function decorationPageIndices(pageRange: number[] | undefined, total: number): number[] {
  if (pageRange && pageRange.length > 0) {
    return pageRange.map((page) => page - 1).filter((index) => index >= 0 && index < total);
  }
  return Array.from({ length: total }, (_, index) => index);
}

type DecorationTokenFormatter = (template: string, page: number) => string;

function createDecorationTokenFormatter(
  total: number,
  today: string,
  title: string,
  author: string,
): DecorationTokenFormatter {
  return (template, page) =>
    template
      .replaceAll("{page}", () => String(page))
      .replaceAll("{total}", () => String(total))
      .replaceAll("{date}", () => today)
      .replaceAll("{title}", () => title)
      .replaceAll("{author}", () => author);
}

function drawDecorationBackground(
  doc: PDFDocument,
  page: PDFPage,
  ops: PDFOperator[],
  background: DocumentDecorationsOptions["background"],
  width: number,
  height: number,
) {
  if (!background?.color) return;
  const [r, g, b] = background.color;
  const opacity = clamp(background.opacity ?? 0.2, 0, 1);
  const graphicsState = page.node.newExtGState(
    "NavPDF_BgGS",
    doc.context.obj({ Type: "ExtGState", ca: opacity, CA: opacity }),
  );
  ops.push(
    ...drawRectangle({
      x: 0,
      y: 0,
      width,
      height,
      color: rgb(r, g, b),
      rotate: degrees(0),
      xSkew: degrees(0),
      ySkew: degrees(0),
      borderWidth: 0,
      borderColor: undefined,
      graphicsState,
    }),
  );
}

interface WatermarkDrawOptions {
  doc: PDFDocument;
  page: PDFPage;
  ops: PDFOperator[];
  watermark: DocumentDecorationsOptions["watermark"];
  font: PDFFont;
  fontBold: PDFFont;
  fontBoldKey: PDFName;
  width: number;
  height: number;
}

function drawWatermark({
  doc,
  page,
  ops,
  watermark,
  font,
  fontBold,
  fontBoldKey,
  width,
  height,
}: WatermarkDrawOptions) {
  const settings = watermark;
  if (!settings) return;
  const text = settings.text?.trim();
  if (!text) return;
  const fontSize = clamp(settings.fontSize ?? 48, 12, 120);
  const colorTuple = settings.color ?? [0.7, 0.2, 0.2];
  const graphicsState = page.node.newExtGState(
    "NavPDF_WmGS",
    doc.context.obj({
      Type: "ExtGState",
      ca: clamp(settings.opacity ?? 0.2, 0.05, 1),
      CA: clamp(settings.opacity ?? 0.2, 0.05, 1),
    }),
  );
  ops.push(
    ...drawLinesOfText([fontBold.encodeText(text)], {
      color: rgb(colorTuple[0], colorTuple[1], colorTuple[2]),
      font: fontBoldKey,
      size: fontSize,
      rotate: degrees(settings.rotationDegrees ?? 45),
      xSkew: degrees(0),
      ySkew: degrees(0),
      x: (width - font.widthOfTextAtSize(text, fontSize)) / 2,
      y: height / 2,
      lineHeight: fontSize * 1.2,
      graphicsState,
    }),
  );
}

interface HeaderFooterDrawOptions {
  ops: PDFOperator[];
  font: PDFFont;
  fontKey: PDFName;
  slot: DecorationHeaderFooterSlot | undefined;
  y: number;
  width: number;
  pageNumber: number;
  formatTokens: DecorationTokenFormatter;
}

function headerFooterX(alignment: TextAlignment, width: number, textWidth: number) {
  if (alignment === "center") return (width - textWidth) / 2;
  if (alignment === "right") return width - textWidth - 40;
  return 40;
}

function drawHeaderFooter({
  ops,
  font,
  fontKey,
  slot,
  y,
  width,
  pageNumber,
  formatTokens,
}: HeaderFooterDrawOptions) {
  if (!slot) return;
  const textColor = rgb(0.4, 0.4, 0.4);
  const positions: [string | undefined, TextAlignment][] = [
    [slot.left, "left"],
    [slot.center, "center"],
    [slot.right, "right"],
  ];
  for (const [template, alignment] of positions) {
    if (!template) continue;
    const text = formatTokens(template, pageNumber);
    const textWidth = font.widthOfTextAtSize(text, 10);
    const x = headerFooterX(alignment, width, textWidth);
    ops.push(
      ...drawLinesOfText([font.encodeText(text)], {
        x,
        y,
        size: 10,
        font: fontKey,
        color: textColor,
        rotate: degrees(0),
        xSkew: degrees(0),
        ySkew: degrees(0),
        lineHeight: 12,
      }),
    );
  }
}

function renderDecorationPage(
  doc: PDFDocument,
  page: PDFPage,
  options: DocumentDecorationsOptions,
  font: PDFFont,
  fontBold: PDFFont,
  pageNumber: number,
  formatTokens: DecorationTokenFormatter,
) {
  const { width, height } = page.getSize();
  const fontKey = page.node.newFontDictionary("NavPDF_DecFont", font.ref);
  const fontBoldKey = page.node.newFontDictionary("NavPDF_DecFontBold", fontBold.ref);
  const ops: PDFOperator[] = [pushGraphicsState()];
  drawDecorationBackground(doc, page, ops, options.background, width, height);
  drawWatermark({
    doc,
    page,
    ops,
    watermark: options.watermark,
    font,
    fontBold,
    fontBoldKey,
    width,
    height,
  });
  drawHeaderFooter({
    ops,
    font,
    fontKey,
    slot: options.header,
    y: height - 30,
    width,
    pageNumber,
    formatTokens,
  });
  drawHeaderFooter({
    ops,
    font,
    fontKey,
    slot: options.footer,
    y: 25,
    width,
    pageNumber,
    formatTokens,
  });
  ops.push(popGraphicsState());
  if (ops.length > 2) appendTaggedStream(doc, page, "NavPDF_Decoration", ops);
}

/** Header and footer text size, baselines from the page edge, and clearance from the content. */
const HEADER_FOOTER_SIZE = 10;
const HEADER_BASELINE = 30;
const FOOTER_BASELINE = 25;
const HEADER_FOOTER_CLEARANCE = HEADER_FOOTER_SIZE / 2;

function slotUsed(slot: DecorationHeaderFooterSlot | undefined) {
  return !!(slot?.left?.trim() || slot?.center?.trim() || slot?.right?.trim());
}

/**
 * The matrix that scales a page's content evenly into the band between the footer and the
 * header, centred across, or null when neither is drawn.
 */
export function shrinkMatrix(
  box: { x: number; y: number; width: number; height: number },
  header: boolean,
  footer: boolean,
): [number, number, number, number, number, number] | null {
  if (!header && !footer) return null;
  // The footer's text sits above its baseline and the header's descenders a little below it.
  const bottom = footer ? FOOTER_BASELINE + HEADER_FOOTER_SIZE + HEADER_FOOTER_CLEARANCE : 0;
  const top = header
    ? box.height - HEADER_BASELINE - HEADER_FOOTER_SIZE * 0.25 - HEADER_FOOTER_CLEARANCE
    : box.height;
  const scale = (top - bottom) / box.height;
  if (!Number.isFinite(scale) || scale <= 0.1 || scale >= 1) return null;
  return [
    scale,
    0,
    0,
    scale,
    box.x + (box.width * (1 - scale)) / 2 - scale * box.x,
    box.y + bottom - scale * box.y,
  ];
}

/** Wrap the page's existing content in a scaling matrix with removable decoration streams. */
function shrinkPageContent(
  doc: PDFDocument,
  page: PDFPage,
  matrix: [number, number, number, number, number, number],
) {
  const open = appendTaggedStream(doc, page, "NavPDF_Decoration", [
    pushGraphicsState(),
    concatTransformationMatrix(...matrix),
  ]);
  const contents = page.node.Contents();
  if (contents instanceof PDFArray && contents.size() > 1) {
    contents.remove(contents.size() - 1);
    contents.insert(0, open);
  }
  appendTaggedStream(doc, page, "NavPDF_Decoration", [popGraphicsState()]);
}

export async function applyDocumentDecorations(
  pdfBytes: Uint8Array,
  options: DocumentDecorationsOptions,
): Promise<Uint8Array> {
  const coverage = validateStandardFontCoverage(decorationTexts(options).join(" "));
  if (!coverage.valid) {
    throw new Error(
      `Unsupported characters for standard PDF fonts: ${coverage.unsupportedChars.join(", ")}`,
    );
  }

  // First strip existing decorations in target pages so repeated calls do not stack
  const cleanedBytes = await removeDocumentDecorations(pdfBytes, options.pageRange);
  const doc = await PDFDocument.load(cleanedBytes);
  const total = doc.getPageCount();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);

  const targetIndices = decorationPageIndices(options.pageRange, total);

  const today = options.metadata?.date || new Date().toLocaleDateString();
  const docTitle = options.metadata?.title || doc.getTitle() || "";
  const docAuthor = options.metadata?.author || doc.getAuthor() || "";

  const formatTokens = createDecorationTokenFormatter(total, today, docTitle, docAuthor);
  const pictures = [
    { image: options.watermark?.image, key: "NavPDF_WmPicture" },
    {
      image: options.background?.image && { ...options.background.image, behind: true },
      key: "NavPDF_BgPicture",
    },
  ].filter((entry): entry is { image: DecorationImage; key: string } => !!entry.image);
  const embedded = await Promise.all(
    pictures.map(async (entry) => ({
      ...entry,
      embedded: await embedDecorationImage(doc, entry.image),
    })),
  );
  // A picture replaces the text watermark or the tint it stands for.
  const drawn: DocumentDecorationsOptions = {
    ...options,
    watermark: options.watermark?.image ? undefined : options.watermark,
    background: options.background?.image ? undefined : options.background,
  };

  for (const pageIndex of targetIndices) {
    const page = doc.getPage(pageIndex);
    const matrix = options.shrinkToFit
      ? shrinkMatrix(page.getMediaBox(), slotUsed(options.header), slotUsed(options.footer))
      : null;
    if (matrix) shrinkPageContent(doc, page, matrix);
    for (const picture of embedded)
      drawDecorationImage(doc, page, picture.embedded, picture.image, picture.key);
    renderDecorationPage(doc, page, drawn, font, fontBold, pageIndex + 1, formatTokens);
  }

  return doc.save();
}

export interface BatesNumberingOptions {
  prefix?: string;
  suffix?: string;
  startNumber?: number;
  padding?: number;
  pageIndices?: number[]; // 0-based; all pages if omitted
  position?: "top-left" | "top-right" | "bottom-left" | "bottom-right" | "bottom-center";
  fontSize?: number;
  color?: [number, number, number];
}

export interface BatesManifestItem {
  pageIndex: number;
  pageNumber: number;
  batesNumber: string;
}

export interface BatesNumberingResult {
  bytes: Uint8Array;
  manifest: {
    prefix: string;
    suffix: string;
    startNumber: number;
    padding: number;
    items: BatesManifestItem[];
  };
}

/** Apply sequential Bates numbering across specified or all pages with manifest. */
export async function applyBatesNumbering(
  pdfBytes: Uint8Array,
  options: BatesNumberingOptions = {},
): Promise<BatesNumberingResult> {
  const doc = await PDFDocument.load(pdfBytes);
  const total = doc.getPageCount();
  const startNumber = Math.max(1, options.startNumber ?? 1);
  const padding = Math.max(1, Math.min(12, options.padding ?? 6));
  const prefix = options.prefix ?? "";
  const suffix = options.suffix ?? "";
  const batesTextsToValidate = [prefix, suffix].filter(Boolean).join(" ");
  if (batesTextsToValidate) {
    const coverage = validateStandardFontCoverage(batesTextsToValidate);
    if (!coverage.valid) {
      throw new Error(
        `Unsupported characters for standard PDF fonts: ${coverage.unsupportedChars.join(", ")}`,
      );
    }
  }
  const position = options.position ?? "bottom-right";
  const fontSize = clamp(options.fontSize ?? 10, 6, 24);
  const colorTuple = options.color ?? [0.2, 0.2, 0.2];
  const color = rgb(colorTuple[0], colorTuple[1], colorTuple[2]);

  const targetIndices =
    options.pageIndices && options.pageIndices.length > 0
      ? options.pageIndices.filter((i) => i >= 0 && i < total)
      : Array.from({ length: total }, (_, i) => i);

  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const items: BatesManifestItem[] = [];

  for (let i = 0; i < targetIndices.length; i++) {
    const pageIndex = targetIndices[i];
    const page = doc.getPage(pageIndex);
    const { width, height } = page.getSize();
    const currentNum = startNumber + i;
    const numStr = String(currentNum).padStart(padding, "0");
    const batesText = `${prefix}${numStr}${suffix}`;

    items.push({
      pageIndex,
      pageNumber: pageIndex + 1,
      batesNumber: batesText,
    });

    const w = fontBold.widthOfTextAtSize(batesText, fontSize);
    let x: number;
    let y: number;

    switch (position) {
      case "bottom-left":
        x = 40;
        y = 25;
        break;
      case "bottom-center":
        x = (width - w) / 2;
        y = 25;
        break;
      case "top-left":
        x = 40;
        y = height - 30;
        break;
      case "top-right":
        x = width - w - 40;
        y = height - 30;
        break;
      case "bottom-right":
      default:
        x = width - w - 40;
        y = 25;
        break;
    }

    const fontBoldKey = page.node.newFontDictionary("NavPDF_BatesFontBold", fontBold.ref);
    const ops: PDFOperator[] = [
      pushGraphicsState(),
      ...drawLinesOfText([fontBold.encodeText(batesText)], {
        x,
        y,
        size: fontSize,
        font: fontBoldKey,
        color,
        rotate: degrees(0),
        xSkew: degrees(0),
        ySkew: degrees(0),
        lineHeight: fontSize * 1.2,
      }),
      popGraphicsState(),
    ];

    appendTaggedStream(doc, page, "NavPDF_Decoration", ops);
  }

  const bytes = await doc.save();
  return {
    bytes,
    manifest: {
      prefix,
      suffix,
      startNumber,
      padding,
      items,
    },
  };
}

/** Validate URL string against explicit safe URL policy (rejects javascript, data, file, vbscript). */
export function validateSafeUrl(url: string): {
  valid: boolean;
  reason?: string;
  normalizedUrl?: string;
} {
  const trimmed = url.trim();
  if (!trimmed) {
    return { valid: false, reason: "URL cannot be empty." };
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("file:") ||
    lower.startsWith("about:") ||
    lower.startsWith("blob:")
  ) {
    return {
      valid: false,
      reason: `Blocked unsafe URI scheme "${trimmed.split(":")[0]}:". Only https, http, and mailto links are allowed.`,
    };
  }

  try {
    const parsed = new URL(trimmed);
    if (!["https:", "http:", "mailto:"].includes(parsed.protocol)) {
      return {
        valid: false,
        reason: `Unsupported protocol "${parsed.protocol}". Only https, http, and mailto are allowed.`,
      };
    }
    return { valid: true, normalizedUrl: parsed.toString() };
  } catch {
    if (/^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/.test(trimmed)) {
      return { valid: true, normalizedUrl: `mailto:${trimmed}` };
    }
    return {
      valid: false,
      reason: "Malformed URL. Ensure it starts with https:// or http://",
    };
  }
}

export interface LinkAnnotationOptions {
  page: number; // 1-based page number
  rect: [number, number, number, number]; // [x1, y1, x2, y2]
  target: {
    type: "url" | "page" | "layers" | "fields" | "reset";
    url?: string;
    targetPage?: number; // 1-based page number
    /** Optional content group ids as PDF.js reports them, such as "12R". */
    layers?: string[];
    layerState?: "ON" | "OFF" | "Toggle";
    /** Fully qualified form field names to show, hide or reset; none resets every field. */
    fields?: string[];
    hideFields?: boolean;
  };
  appearance?: LinkAppearance;
}

/** How a link's rectangle looks and responds to a click. */
export interface LinkAppearance {
  /** 0 hides the border. */
  width: number;
  style: "solid" | "dashed" | "underline";
  color: [number, number, number];
  highlight: "None" | "Invert" | "Outline" | "Push";
}

/** Add a standard PDF /Link annotation (external URL or internal page jump). */
export async function addLinkAnnotation(
  pdfBytes: Uint8Array,
  options: LinkAnnotationOptions,
): Promise<Uint8Array> {
  const [x1, y1, x2, y2] = options.rect;
  if (![x1, y1, x2, y2].every(finite) || x2 <= x1 || y2 <= y1) {
    throw new Error("Invalid link rectangle geometry.");
  }

  const doc = await PDFDocument.load(pdfBytes);
  const pageIndex = options.page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
    throw new Error("Link page is outside the document.");
  }
  const page = doc.getPage(pageIndex);
  const box = visibleBox(page);
  const clampedRect = clampRectToBox(options.rect, box);
  if (clampedRect[2] <= clampedRect[0] || clampedRect[3] <= clampedRect[1]) {
    throw new Error("Invalid link rectangle geometry.");
  }

  let linkAnnot: PDFDict;
  if (["layers", "fields", "reset"].includes(options.target.type)) {
    linkAnnot = doc.context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: clampedRect,
      Border: [0, 0, 0],
      A: linkAction(doc, options.target),
    });
  } else if (options.target.type === "url") {
    const urlCheck = validateSafeUrl(options.target.url ?? "");
    if (!urlCheck.valid || !urlCheck.normalizedUrl) {
      throw new Error(urlCheck.reason || "Invalid URL destination.");
    }
    linkAnnot = doc.context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: clampedRect,
      Border: [0, 0, 0],
      A: {
        Type: "Action",
        S: "URI",
        URI: pdfText(urlCheck.normalizedUrl),
      },
    });
  } else {
    const targetPageIndex = (options.target.targetPage ?? 1) - 1;
    if (targetPageIndex < 0 || targetPageIndex >= doc.getPageCount()) {
      throw new Error("Target destination page does not exist.");
    }
    const targetPageRef = doc.getPage(targetPageIndex).ref;
    const destArray = doc.context.obj([targetPageRef, PDFName.of("XYZ"), null, null, null]);
    linkAnnot = doc.context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [x1, y1, x2, y2],
      Border: [0, 0, 0],
      Dest: destArray,
    });
  }

  if (options.appearance) {
    for (const [key, value] of Object.entries(linkAppearance(doc, options.appearance))) {
      linkAnnot.set(PDFName.of(key), value);
    }
  }
  page.node.addAnnot(doc.context.register(linkAnnot));
  return doc.save();
}

/** A PDF.js optional content id such as "12R" or "12R3" as a reference. */
function layerRef(id: string) {
  const match = /^(\d+)R(\d*)$/.exec(id);
  if (!match) throw new Error("That layer is not in this document.");
  return PDFRef.of(Number(match[1]), Number(match[2] || 0));
}

/** Show or hide layers, show or hide fields, or reset fields. Scripts are never created. */
function linkAction(doc: PDFDocument, target: LinkAnnotationOptions["target"]) {
  if (target.type === "layers") {
    const ids = target.layers ?? [];
    if (!ids.length) throw new Error("Choose at least one layer.");
    const groups = doc.catalog
      .lookupMaybe(PDFName.of("OCProperties"), PDFDict)
      ?.lookupMaybe(PDFName.of("OCGs"), PDFArray);
    const known = new Set(groups?.asArray().map((entry) => entry.toString()) ?? []);
    const refs = ids.map(layerRef);
    if (refs.some((ref) => !known.has(ref.toString())))
      throw new Error("That layer is not in this document.");
    const state = target.layerState ?? "Toggle";
    return doc.context.obj({
      Type: "Action",
      S: "SetOCGState",
      State: [PDFName.of(state), ...refs],
    });
  }
  const known = doc
    .getForm()
    .getFields()
    .map((field) => field.getName());
  const names = target.fields ?? [];
  // A parent name, such as "contact" for "contact.name", covers the fields below it.
  const missing = names.find(
    (name) => !known.some((field) => field === name || field.startsWith(`${name}.`)),
  );
  if (missing) throw new Error(`There is no form field named ${missing}.`);
  if (target.type === "fields") {
    if (!names.length) throw new Error("Choose at least one form field.");
    return doc.context.obj({
      Type: "Action",
      S: "Hide",
      T: names.map((name) => pdfText(name)),
      H: target.hideFields !== false,
    });
  }
  // Without names, Reset Form resets every field.
  return doc.context.obj({
    Type: "Action",
    S: "ResetForm",
    ...(names.length ? { Fields: names.map((name) => pdfText(name)) } : {}),
  });
}

/** Border, colour and highlight entries for a link annotation. */
function linkAppearance(doc: PDFDocument, appearance: LinkAppearance) {
  const width = clamp(appearance.width, 0, 6);
  if (!appearance.color.every(finite)) throw new Error("Link colour is invalid.");
  const style = { solid: "S", dashed: "D", underline: "U" }[appearance.style];
  return {
    Border: doc.context.obj([0, 0, width]),
    BS: doc.context.obj({ W: width, S: style, ...(style === "D" ? { D: [3, 2] } : {}) }),
    C: doc.context.obj(appearance.color.map((value) => clamp(value, 0, 1))),
    H: PDFName.of(appearance.highlight.charAt(0)),
  };
}

/** Delete a link annotation from a specific page by link index. */
export async function deleteLinkAnnotation(
  pdfBytes: Uint8Array,
  page: number,
  annotationIndex: number,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const pageIndex = page - 1;
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
    throw new Error("Page is outside the document.");
  }
  const pageLeaf = doc.getPage(pageIndex);
  const annots = pageLeaf.node.Annots();
  if (!annots || !(annots instanceof PDFArray) || annots.size() === 0) {
    throw new Error("No annotations on the specified page.");
  }

  let linkCount = 0;
  const remaining: (PDFRef | PDFDict)[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const annotRef = annots.get(i);
    const annot = doc.context.lookup(annotRef);
    const isLink =
      annot instanceof PDFDict && annot.get(PDFName.of("Subtype")) === PDFName.of("Link");
    if (isLink) {
      if (linkCount === annotationIndex) {
        linkCount++;
        continue;
      }
      linkCount++;
    }
    remaining.push(annotRef as PDFRef | PDFDict);
  }

  pageLeaf.node.set(PDFName.of("Annots"), doc.context.obj(remaining as unknown as PDFObject[]));
  return doc.save();
}

export const MAX_ATTACHMENT_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

/** Sanitize an attachment filename to prevent directory traversal and illegal characters. */
export function sanitizeAttachmentFilename(filename: string): string {
  if (!filename) return "attachment.bin";
  let clean = Array.from(filename)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      // Bidirectional overrides and isolates can disguise an extension ("txt.exe").
      const bidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
      return code >= 32 && code !== 127 && !bidi;
    })
    .join("");
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (lastSlash >= 0) {
    clean = clean.slice(lastSlash + 1);
  }
  clean = clean.replaceAll(/\.\.+/g, "");
  clean = clean.trim();
  while (clean.startsWith(".")) clean = clean.slice(1);
  while (clean.endsWith(".")) clean = clean.slice(0, -1);
  clean = clean.replaceAll(/[/:*?"<>|\\]+/g, "_");
  return clean || "attachment.bin";
}

export interface EmbeddedAttachmentSummary {
  name: string;
  size?: number;
  description?: string;
}

/** List all embedded file attachments in the PDF document catalog. */
function embeddedAttachmentDescription(doc: PDFDocument, fileSpec: PDFDict): string | undefined {
  const value = doc.context.lookup(fileSpec.get(PDFName.of("Desc"))) as unknown;
  if (value && typeof (value as { decodeText?: () => string }).decodeText === "function") {
    return (value as { decodeText: () => string }).decodeText();
  }
  return undefined;
}

function embeddedAttachmentSize(doc: PDFDocument, fileSpec: PDFDict): number | undefined {
  const efDict = doc.context.lookup(fileSpec.get(PDFName.of("EF")));
  if (!(efDict instanceof PDFDict)) return undefined;
  const stream = doc.context.lookup(efDict.get(PDFName.of("F"))) as unknown;
  if (!stream || typeof (stream as { getContents?: () => Uint8Array }).getContents !== "function") {
    return undefined;
  }
  const dict = (stream as { dict?: PDFDict }).dict;
  const params = dict ? doc.context.lookup(dict.get(PDFName.of("Params"))) : undefined;
  const size = params instanceof PDFDict ? params.get(PDFName.of("Size")) : undefined;
  return size instanceof PDFNumber
    ? size.asNumber()
    : (stream as { getContents: () => Uint8Array }).getContents().length;
}

function summarizeEmbeddedAttachment(
  doc: PDFDocument,
  entry: ReturnType<typeof walkEmbeddedFiles>[number],
  index: number,
): EmbeddedAttachmentSummary {
  return {
    name: entry.name || `attachment-${index + 1}`,
    size: embeddedAttachmentSize(doc, entry.fileSpec),
    description: embeddedAttachmentDescription(doc, entry.fileSpec),
  };
}

export async function listEmbeddedAttachments(
  pdfBytes: Uint8Array,
): Promise<EmbeddedAttachmentSummary[]> {
  const doc = await PDFDocument.load(pdfBytes);
  const entries = walkEmbeddedFiles(doc);
  return entries.map((entry, index) => summarizeEmbeddedAttachment(doc, entry, index));
}

/** Embed a file attachment with bounded size and sanitized filename. */
export async function addEmbeddedAttachment(
  pdfBytes: Uint8Array,
  name: string,
  data: Uint8Array,
  description?: string,
): Promise<Uint8Array> {
  if (data.length > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new Error("Attachment exceeds maximum allowed size of 50 MB.");
  }
  const safeName = sanitizeAttachmentFilename(name);
  const doc = await PDFDocument.load(pdfBytes);
  await doc.attach(data, safeName, {
    description: description || `Attached by NavPDF on ${new Date().toLocaleDateString()}`,
    creationDate: new Date(),
    modificationDate: new Date(),
  });
  return doc.save();
}

/** Extract an embedded file attachment by name and decompress its data. */
export async function extractEmbeddedAttachment(
  pdfBytes: Uint8Array,
  name: string,
): Promise<Uint8Array | null> {
  const doc = await PDFDocument.load(pdfBytes);
  const entries = walkEmbeddedFiles(doc);
  const entry = entries.find((e) => e.name === name);
  if (!entry) return null;

  const fileSpec = entry.fileSpec;
  const efDict = doc.context.lookup(fileSpec.get(PDFName.of("EF")));
  if (!(efDict instanceof PDFDict)) return null;
  const stream = doc.context.lookup(efDict.get(PDFName.of("F"))) as unknown;
  if (!stream) return null;
  if (!(stream instanceof PDFRawStream)) return null;
  return decodeBoundedStream(stream, MAX_ATTACHMENT_SIZE_BYTES);
}

function removeEmbeddedNameTreeEntry(
  doc: PDFDocument,
  entry: ReturnType<typeof walkEmbeddedFiles>[number],
): void {
  const names = doc.context.lookup(entry.containingDict.get(PDFName.of("Names")));
  if (!(names instanceof PDFArray)) throw new Error("Attachment not found.");
  const remaining: (PDFRef | PDFObject)[] = [];
  for (let index = 0; index < names.size(); index += 2) {
    if (index !== entry.indexInNames) remaining.push(names.get(index), names.get(index + 1));
  }
  entry.containingDict.set(PDFName.of("Names"), doc.context.obj(remaining));
  if (!entry.containingDict.has(PDFName.of("Limits"))) return;
  if (remaining.length < 2) {
    entry.containingDict.delete(PDFName.of("Limits"));
    return;
  }
  entry.containingDict.set(PDFName.of("Limits"), doc.context.obj([remaining[0], remaining.at(-2)]));
}

function removeAssociatedFile(
  doc: PDFDocument,
  entry: ReturnType<typeof walkEmbeddedFiles>[number],
) {
  const associatedFiles = doc.context.lookup(doc.catalog.get(PDFName.of("AF")));
  if (!(associatedFiles instanceof PDFArray)) return;
  const remaining: PDFObject[] = [];
  for (let index = 0; index < associatedFiles.size(); index++) {
    const item = associatedFiles.get(index);
    if (entry.fileSpecRef && item instanceof PDFRef && item.tag === entry.fileSpecRef.tag) continue;
    if (doc.context.lookup(item) === entry.fileSpec) continue;
    remaining.push(item);
  }
  doc.catalog.set(PDFName.of("AF"), doc.context.obj(remaining));
}

/** Delete an embedded file attachment from the catalog. */
export async function deleteEmbeddedAttachment(
  pdfBytes: Uint8Array,
  name: string,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes);
  const entries = walkEmbeddedFiles(doc);
  const entry = entries.find((e) => e.name === name);
  if (!entry) throw new Error("Attachment not found.");
  removeEmbeddedNameTreeEntry(doc, entry);
  removeAssociatedFile(doc, entry);

  return doc.save();
}

export const MAX_ATTACHMENT_DESCRIPTION_LENGTH = 1000;

/**
 * Change or clear an embedded file's description. Only the file specification's /Desc is
 * touched; the embedded stream and every other key stay as they are.
 */
export async function setEmbeddedAttachmentDescription(
  pdfBytes: Uint8Array,
  name: string,
  description: string,
): Promise<Uint8Array> {
  const text = Array.from(description)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 32 && code !== 127;
    })
    .join("")
    .trim();
  if (text.length > MAX_ATTACHMENT_DESCRIPTION_LENGTH)
    throw new Error(
      `Descriptions can be up to ${MAX_ATTACHMENT_DESCRIPTION_LENGTH} characters long.`,
    );
  const doc = await PDFDocument.load(pdfBytes);
  const entry = walkEmbeddedFiles(doc).find((candidate) => candidate.name === name);
  if (!entry) throw new Error("Attachment not found.");
  if (text) entry.fileSpec.set(PDFName.of("Desc"), PDFHexString.fromText(text));
  else entry.fileSpec.delete(PDFName.of("Desc"));
  return doc.save();
}

function streamContainsText(streamObj: unknown): boolean {
  if (!(streamObj instanceof PDFRawStream)) return false;
  const text = new TextDecoder().decode(decodeBoundedStream(streamObj, MAX_ATTACHMENT_SIZE_BYTES));
  return /\b(BT|Tj|TJ)\b/.test(text);
}

function resourcesContainText(
  resourcesObj: unknown,
  context: PDFContext,
  visited: Set<unknown> = new Set(),
): boolean {
  if (!resourcesObj || visited.has(resourcesObj)) return false;
  visited.add(resourcesObj);

  const resDict =
    resourcesObj instanceof PDFDict ? resourcesObj : (resourcesObj as { dict?: PDFDict })?.dict;
  if (!resDict) return false;

  const xobject = context.lookup(resDict.get(PDFName.of("XObject")));
  if (!xobject || !(xobject instanceof PDFDict)) return false;

  return xobjectsContainText(xobject, context, visited);
}

function xobjectsContainText(
  xobject: PDFDict,
  context: PDFContext,
  visited: Set<unknown>,
): boolean {
  for (const [, valRef] of xobject.entries()) {
    if (xobjectEntryContainsText(valRef, context, visited)) return true;
  }
  return false;
}

function xobjectEntryContainsText(
  value: PDFObject,
  context: PDFContext,
  visited: Set<unknown>,
): boolean {
  const xobjStream = context.lookup(value);
  if (!xobjStream || visited.has(xobjStream)) return false;
  visited.add(xobjStream);

  const xobjDict =
    xobjStream instanceof PDFDict ? xobjStream : (xobjStream as { dict?: PDFDict })?.dict;
  if (xobjDict?.get(PDFName.of("Subtype")) !== PDFName.of("Form")) return false;
  if (xobjDict.get(PDFName.of("NavPDF_OCR"))) return false;
  if (streamContainsText(xobjStream)) return true;

  const subResources = context.lookup(xobjDict.get(PDFName.of("Resources")));
  return Boolean(subResources && resourcesContainText(subResources, context, visited));
}

function contentStreamRefs(contents: PDFObject | PDFArray | undefined): PDFObject[] {
  if (contents instanceof PDFArray) {
    return Array.from({ length: contents.size() }, (_, index) => contents.get(index));
  }
  if (contents) return [contents];
  return [];
}

/**
 * Detects whether a page contains digital text (operators BT/ET/Tj/TJ) that is not part of a NavPDF OCR layer.
 */
export async function detectExistingText(
  pdfBytes: Uint8Array,
  pageIndex: number,
): Promise<boolean> {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) return false;

  const page = doc.getPage(pageIndex);
  const streamRefs = contentStreamRefs(page.node.Contents());

  for (const ref of streamRefs) {
    const streamObj = doc.context.lookup(ref);
    const dict =
      streamObj instanceof PDFDict ? streamObj : (streamObj as unknown as { dict?: PDFDict })?.dict;

    if (dict?.get(PDFName.of("NavPDF_OCR"))) {
      continue;
    }

    if (streamContainsText(streamObj)) {
      return true;
    }
  }

  const resources = doc.context.lookup(page.node.get(PDFName.of("Resources")));
  if (resources && resourcesContainText(resources, doc.context)) {
    return true;
  }

  return false;
}

/**
 * Removes app-owned OCR text streams from the specified pages (or all pages if omitted).
 */
export async function removeOcrSearchableLayer(
  pdfBytes: Uint8Array,
  pageIndices?: number[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const total = doc.getPageCount();
  const targetIndices = new Set(
    pageIndices && pageIndices.length > 0
      ? pageIndices.filter((i) => i >= 0 && i < total)
      : Array.from({ length: total }, (_, i) => i),
  );

  for (const pageIndex of targetIndices) {
    const page = doc.getPage(pageIndex);
    removeTaggedStreams(doc, page, "NavPDF_OCR");
  }

  return doc.save();
}

function validateOcrWord(word: OcrPageResult["lines"][number]["words"][number]) {
  const [xNorm, yNorm, wNorm, hNorm] = word.bbox;
  const valid =
    word.bbox.every(Number.isFinite) &&
    xNorm >= 0 &&
    yNorm >= 0 &&
    wNorm > 0 &&
    hNorm > 0 &&
    xNorm + wNorm <= 1.01 &&
    yNorm + hNorm <= 1.01;
  if (!valid) throw new Error("OCR returned an invalid text rectangle.");
}

function appendOcrPageLayer(doc: PDFDocument, font: PDFFont, pageResult: OcrPageResult): void {
  const page = doc.getPage(pageResult.pageIndex);
  const { x: cropX, y: cropY, width, height } = page.getCropBox();
  const fontKey = page.node.newFontDictionary(font.name, font.ref);
  const ops: PDFOperator[] = [
    { toString: () => "q\n1 0 0 1 0 0 cm\nBT\n3 Tr" } as PDFOperator,
    { toString: () => `/${fontKey.asString().slice(1)} 12 Tf` } as PDFOperator,
  ];

  for (const line of pageResult.lines) {
    for (const word of line.words) {
      if (!word.text?.trim()) continue;
      validateOcrWord(word);
      const [xNorm, yNorm, wNorm, hNorm] = word.bbox;
      const x = (cropX + xNorm * width).toFixed(2);
      const y = (cropY + yNorm * height).toFixed(2);
      const fontSize = Math.max(hNorm * height * 0.85, 4);
      let encodedText: string;
      try {
        encodedText = font.encodeText(word.text).toString();
      } catch {
        throw new Error(
          "This OCR text needs a font not supported by searchable export. Use Extract Text Only.",
        );
      }
      const advance = [...word.text].reduce(
        (sum, glyph) => sum + font.widthOfTextAtSize(glyph, fontSize),
        0,
      );
      const horizontalScale = (wNorm * width) / advance;
      ops.push(
        { toString: () => `/${fontKey.asString().slice(1)} ${fontSize} Tf` } as PDFOperator,
        { toString: () => `${horizontalScale.toFixed(6)} 0 0 1 ${x} ${y} Tm` } as PDFOperator,
        { toString: () => `${encodedText} Tj` } as PDFOperator,
      );
    }
  }
  ops.push({ toString: () => "0 Tr\nET\nQ" } as PDFOperator);
  const ref = appendTaggedStream(doc, page, "NavPDF_OCR", ops);
  const review = JSON.stringify(validateOcrReview(pageResult, pageResult.pageIndex));
  if (review.length > 500_000) throw new Error("OCR review data exceeds the page limit.");
  const stream = doc.context.lookup(ref);
  if (stream instanceof PDFRawStream)
    stream.dict.set(OCR_REVIEW_KEY, PDFHexString.fromText(review));
}

/**
 * Applies an invisible, searchable text layer aligned to recognized OCR word bounding boxes.
 */
export async function applyOcrSearchableLayer(
  pdfBytes: Uint8Array,
  results: OcrPageResult[],
): Promise<Uint8Array> {
  if (!results || results.length === 0) return pdfBytes;

  // Strip existing OCR layers on the target pages so multiple executions don't stack
  const cleanedBytes = await removeOcrSearchableLayer(
    pdfBytes,
    results.map((r) => r.pageIndex),
  );

  const doc = await PDFDocument.load(cleanedBytes, { ignoreEncryption: true });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const totalPages = doc.getPageCount();

  for (const pageRes of results) {
    if (pageRes.pageIndex < 0 || pageRes.pageIndex >= totalPages) continue;
    appendOcrPageLayer(doc, font, pageRes);
  }

  return doc.save();
}
