import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  headingBookmarks,
  looksLikeHeading,
  suggestHeadings,
} from "../../src/features/bookmarks/heading-bookmarks";

GlobalWorkerOptions.workerSrc = resolve("node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs");

const escape = (text: string) => text.replaceAll(/[()\\]/g, (match) => `\\${match}`);

/** A page of lines; `tag` marks each line as tagged content with that structure role. */
async function pdfWithLines(lines: { text: string; size: number; tag?: string }[]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const key = page.node.newFontDictionary("F", font.ref);
  const tagged = lines.some((line) => line.tag);
  let y = 760;
  const content = lines
    .map((line, mcid) => {
      y -= line.size * 2;
      const text = `BT /${key.decodeText()} ${line.size} Tf 50 ${y} Td (${escape(line.text)}) Tj ET`;
      return tagged ? `/${line.tag ?? "P"} <</MCID ${mcid}>> BDC ${text} EMC` : text;
    })
    .join("\n");
  page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(content)));
  if (tagged) {
    const rootRef = doc.context.nextRef();
    const documentRef = doc.context.nextRef();
    const elements = lines.map((line, mcid) =>
      doc.context.register(
        doc.context.obj({
          Type: "StructElem",
          S: line.tag ?? "P",
          P: documentRef,
          Pg: page.ref,
          K: mcid,
        }),
      ),
    );
    doc.context.assign(
      documentRef,
      doc.context.obj({ Type: "StructElem", S: "Document", P: rootRef, K: elements }),
    );
    doc.context.assign(
      rootRef,
      doc.context.obj({
        Type: "StructTreeRoot",
        K: documentRef,
        ParentTree: doc.context.obj({ Nums: [0, elements] }),
      }),
    );
    doc.catalog.set(PDFName.of("StructTreeRoot"), rootRef);
    doc.catalog.set(PDFName.of("MarkInfo"), doc.context.obj({ Marked: true }));
    page.node.set(PDFName.of("StructParents"), doc.context.obj(0));
  }
  return getDocument({ data: await doc.save() }).promise;
}

describe("suggested bookmarks", () => {
  it("leaves out captions and bare numbers in any case", () => {
    for (const text of ["Figure 3", "FIG. 2.1 Results", "table 4: totals", "12", "iv", "3.2.1"])
      expect(looksLikeHeading(text), text).toBe(false);
    for (const text of ["Introduction", "Figures and tables", "2 Methods", "Tableau de bord"])
      expect(looksLikeHeading(text), text).toBe(true);
  });

  it("suggests larger lines when the document has no heading tags", async () => {
    const pdf = await pdfWithLines([
      { text: "Introduction", size: 24 },
      { text: "Body text that runs along the page", size: 11 },
      { text: "Figure 1", size: 16 },
      { text: "Background", size: 16 },
      { text: "More body text that runs along", size: 11 },
    ]);
    const { origin, headings } = await suggestHeadings(pdf, 3);
    expect(origin).toBe("size");
    expect(headings.map((heading) => [heading.title, heading.level])).toEqual([
      ["Introduction", 1],
      ["Background", 2],
    ]);
  });

  it("uses the heading tags once a document has some, whatever the text size", async () => {
    const pdf = await pdfWithLines([
      { text: "Overview", size: 11, tag: "H2" },
      { text: "Large decorative line", size: 30, tag: "P" },
      { text: "Scope", size: 11, tag: "H3" },
      { text: "Body text", size: 11, tag: "P" },
      { text: "Limits", size: 11, tag: "H3" },
    ]);
    const { origin, headings } = await suggestHeadings(pdf, 2);
    expect(origin).toBe("tags");
    expect(headings.map((heading) => [heading.title, heading.level])).toEqual([
      ["Overview", 1],
      ["Scope", 2],
      ["Limits", 2],
    ]);
    const [overview] = headingBookmarks(headings);
    expect(overview.children.map((child) => child.title)).toEqual(["Scope", "Limits"]);
    // One level keeps only the top tags.
    expect((await suggestHeadings(pdf, 1)).headings.map((heading) => heading.title)).toEqual([
      "Overview",
    ]);
  });
});
