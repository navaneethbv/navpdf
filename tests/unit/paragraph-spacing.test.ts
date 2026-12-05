import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { PDFDocument } from "pdf-lib";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import { insertTextContent, lineOffsets } from "../../src/services/document-commands";

GlobalWorkerOptions.workerSrc = resolve("node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs");

describe("paragraph spacing", () => {
  it("adds the spacing after each paragraph end and not between wrapped lines", () => {
    const lines = [
      { paragraphEnd: false },
      { paragraphEnd: true },
      { paragraphEnd: true },
      { paragraphEnd: true },
    ];
    expect(lineOffsets(lines, 10)).toEqual([0, 10, 20, 30]);
    expect(lineOffsets(lines, 10, 6)).toEqual([0, 10, 26, 42]);
    expect(lineOffsets(lines, 10, -5)).toEqual([0, 10, 20, 30]);
    expect(lineOffsets(lines, 10, Number.NaN)).toEqual([0, 10, 20, 30]);
    expect(lineOffsets(lines, 10, 1000)[2]).toBe(20 + 144);
  });

  it("places each paragraph's baseline where an independent reader finds it", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 800]);
    const bytes = await insertTextContent(await doc.save(), {
      page: 1,
      text: "First paragraph\nSecond paragraph\nThird",
      x: 72,
      y: 700,
      fontSize: 12,
      lineHeight: 12 * 1.25 * 1.5,
      paragraphSpacing: 9,
    });
    const pdf = await getDocument({ data: bytes.slice() }).promise;
    const content = await (await pdf.getPage(1)).getTextContent();
    const baselines = content.items
      .filter((item) => "str" in item && item.str.trim())
      .map((item) => Math.round(("transform" in item ? item.transform[5] : 0) * 100) / 100);
    expect(baselines).toEqual([700, 700 - 22.5 - 9, 700 - 45 - 18]);
  });
});
