// Outlines of the art, trim and bleed boxes a page sets, drawn over the rendered page in the
// colours Acrobat uses for them: art red, trim green and bleed blue. Only boxes the page itself
// sets are drawn, clipped to the crop box. Nothing is written to the document.

import type { PDFDocumentProxy } from "pdfjs-dist";
import { readPageBoxes, type PageBoxInfo } from "../../services/pdf/page-properties";

export type OutlinedBox = "art" | "trim" | "bleed";
export const BOX_CLASS = "navpdf-page-boxes";

export interface BoxOutline {
  kind: OutlinedBox;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Viewport {
  convertToViewportPoint(x: number, y: number): number[];
}

/** The overlap of two [x1, y1, x2, y2] rectangles in any corner order, or null if none. */
export function clipRect(box: number[], clip: number[]) {
  const left = Math.max(Math.min(box[0], box[2]), Math.min(clip[0], clip[2]));
  const right = Math.min(Math.max(box[0], box[2]), Math.max(clip[0], clip[2]));
  const bottom = Math.max(Math.min(box[1], box[3]), Math.min(clip[1], clip[3]));
  const top = Math.min(Math.max(box[1], box[3]), Math.max(clip[1], clip[3]));
  return right > left && top > bottom ? [left, bottom, right, top] : null;
}

/** Outlines in page-element pixels for the boxes `info` sets, under the page's viewport. */
export function boxOutlines(info: PageBoxInfo, viewport: Viewport): BoxOutline[] {
  const boxes: [OutlinedBox, number[] | null][] = [
    ["bleed", info.bleed],
    ["trim", info.trim],
    ["art", info.art],
  ];
  return boxes.flatMap(([kind, box]) => {
    const clipped = box && clipRect(box, info.crop);
    if (!clipped) return [];
    const [x1, y1] = viewport.convertToViewportPoint(clipped[0], clipped[1]);
    const [x2, y2] = viewport.convertToViewportPoint(clipped[2], clipped[3]);
    return [
      {
        kind,
        left: Math.min(x1, x2),
        top: Math.min(y1, y2),
        width: Math.abs(x2 - x1),
        height: Math.abs(y2 - y1),
      },
    ];
  });
}

const cache = new WeakMap<PDFDocumentProxy, Promise<PageBoxInfo[]>>();

/** Every page's boxes, read once for each loaded document. */
export function documentBoxes(pdf: PDFDocumentProxy) {
  let boxes = cache.get(pdf);
  if (!boxes) {
    boxes = pdf.getData().then((bytes) => readPageBoxes(bytes));
    cache.set(pdf, boxes);
  }
  return boxes;
}

/** Replaces the outlines drawn on one page element. */
export function drawOutlines(pageElement: HTMLElement, outlines: BoxOutline[]) {
  pageElement.querySelector(`:scope > .${BOX_CLASS}`)?.remove();
  if (!outlines.length) return;
  const layer = pageElement.ownerDocument.createElement("div");
  layer.className = BOX_CLASS;
  layer.setAttribute("aria-hidden", "true");
  for (const outline of outlines) {
    const box = pageElement.ownerDocument.createElement("div");
    box.className = `page-box page-box-${outline.kind}`;
    box.title = `${outline.kind[0].toUpperCase()}${outline.kind.slice(1)} box`;
    Object.assign(box.style, {
      left: `${outline.left}px`,
      top: `${outline.top}px`,
      width: `${outline.width}px`,
      height: `${outline.height}px`,
    });
    layer.append(box);
  }
  pageElement.append(layer);
}

/** Removes every outline from the page area. */
export function clearOutlines(container: HTMLElement) {
  for (const layer of container.querySelectorAll(`.${BOX_CLASS}`)) layer.remove();
}
