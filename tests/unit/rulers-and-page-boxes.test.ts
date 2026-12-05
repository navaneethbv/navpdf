import { describe, expect, it } from "vitest";
import { PDFDocument, PDFName } from "pdf-lib";
import { resolve } from "node:path";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  MAX_TICKS,
  niceInterval,
  rulerTicks,
  tickLabel,
} from "../../src/features/viewer/ruler-ticks";
import { boxOutlines, clipRect } from "../../src/features/viewer/page-boxes";
import { readPageBoxes } from "../../src/services/pdf/page-properties";

describe("ruler ticks", () => {
  it("labels 1, 2 or 5 times a power of ten across zooms and units", () => {
    // 96 pixels per inch at 100%: labelled every inch.
    expect(niceInterval(96)).toBe(1);
    // Zoomed out to 25%: every 5 inches.
    expect(niceInterval(24)).toBe(5);
    // Millimetres at 100% (about 3.78 px each): every 20 mm.
    expect(niceInterval(96 / 25.4)).toBe(20);
    // Points zoomed in to 800%: every 10 points.
    expect(niceInterval(10.67)).toBe(10);
    // Points at 400%: every 5 points.
    expect(niceInterval(16)).toBe(5);
    expect(niceInterval(0)).toBe(1);
    expect(niceInterval(Number.NaN)).toBe(1);
  });

  it("anchors ticks to the page's edge, also before it and past it", () => {
    const ticks = rulerTicks(300, 100, 96);
    const zero = ticks.find((tick) => tick.value === 0)!;
    expect(zero).toMatchObject({ position: 100, major: true });
    expect(ticks.find((tick) => tick.value === 1)).toMatchObject({ position: 196, major: true });
    // A quarter-inch... is not a division of 1; tenths are not 6 px apart at 96 px/in, fifths are.
    expect(ticks.find((tick) => Math.abs(tick.value - 0.2) < 1e-9)?.major).toBe(false);
    expect(ticks[0].value).toBeLessThan(0);
    expect(ticks.every((tick) => tick.position >= 0 && tick.position <= 300)).toBe(true);
  });

  it("caps very dense rulers and ignores unusable input", () => {
    expect(rulerTicks(1e9, 0, 96).length).toBe(MAX_TICKS);
    expect(rulerTicks(0, 0, 96)).toEqual([]);
    expect(rulerTicks(100, Number.NaN, 96)).toEqual([]);
    expect(rulerTicks(100, 0, -1)).toEqual([]);
  });

  it("labels values cleanly with no negative zero", () => {
    expect(tickLabel(-0)).toBe("0");
    expect(tickLabel(-1e-12)).toBe("0");
    expect(tickLabel(0.30000000000000004)).toBe("0.3");
    expect(tickLabel(-2)).toBe("-2");
    expect(tickLabel(20)).toBe("20");
  });
});

GlobalWorkerOptions.workerSrc = resolve("node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs");

async function pageWithBoxes(rotate = 0) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.setCropBox(0, 0, 600, 800);
  page.node.set(PDFName.of("TrimBox"), doc.context.obj([36, 36, 564, 764]));
  page.node.set(PDFName.of("BleedBox"), doc.context.obj([-20, -20, 620, 820]));
  if (rotate) page.node.set(PDFName.of("Rotate"), doc.context.obj(rotate));
  doc.addPage([300, 300]);
  const bytes = await doc.save();
  const pdf = await getDocument({ data: bytes.slice() }).promise;
  return { boxes: await readPageBoxes(bytes), page: await pdf.getPage(1) };
}

describe("page boxes", () => {
  it("clips boxes to the crop box and drops boxes outside it", () => {
    expect(clipRect([-20, -20, 620, 820], [0, 0, 600, 800])).toEqual([0, 0, 600, 800]);
    expect(clipRect([564, 764, 36, 36], [0, 0, 600, 800])).toEqual([36, 36, 564, 764]);
    expect(clipRect([700, 0, 800, 10], [0, 0, 600, 800])).toBeNull();
  });

  it("outlines the trim box where it is on the page and draws nothing for pages without boxes", async () => {
    const {
      boxes: [first, second],
      page,
    } = await pageWithBoxes();
    const viewport = page.getViewport({ scale: 0.5 });
    const outlines = boxOutlines(first, viewport);
    expect(outlines.map((outline) => outline.kind)).toEqual(["bleed", "trim"]);
    expect(outlines[1]).toEqual({ kind: "trim", left: 18, top: 18, width: 264, height: 364 });
    // The bleed box is larger than the page, so its outline is the crop box.
    expect(outlines[0]).toMatchObject({ left: 0, top: 0, width: 300, height: 400 });
    expect(boxOutlines(second, viewport)).toEqual([]);
  });

  it("turns boxes with a rotated page", async () => {
    const {
      boxes: [first],
      page,
    } = await pageWithBoxes(90);
    const viewport = page.getViewport({ scale: 1 });
    const trim = boxOutlines(first, viewport).find((outline) => outline.kind === "trim")!;
    // The displayed page is 800 wide and 600 high; the trim box keeps its 36-point margins.
    expect(trim).toEqual({ kind: "trim", left: 36, top: 36, width: 728, height: 528 });
  });
});
