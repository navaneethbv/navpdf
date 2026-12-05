import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFString, degrees } from "pdf-lib";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  displayedStep,
  nextFreeName,
  pasteFields,
  PASTE_STEP,
} from "../../src/services/pdf/field-clipboard";

GlobalWorkerOptions.workerSrc = resolve("node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs");

async function formPdf() {
  const doc = await PDFDocument.create();
  const first = doc.addPage([600, 800]);
  const second = doc.addPage([600, 800]);
  second.setRotation(degrees(90));
  const form = doc.getForm();
  const name = form.createTextField("name");
  name.setText("Ada");
  name.addToPage(first, { x: 50, y: 700, width: 200, height: 20 });
  const email = form.createTextField("contact.email");
  email.addToPage(first, { x: 50, y: 650, width: 200, height: 20 });
  const choice = form.createRadioGroup("choice");
  choice.addOptionToPage("yes", first, { x: 50, y: 600, width: 14, height: 14 });
  choice.addOptionToPage("no", first, { x: 80, y: 600, width: 14, height: 14 });
  choice.select("no");
  return doc.save();
}

function rectOf(doc: PDFDocument, name: string, widget = 0) {
  return doc.getForm().getField(name).acroField.getWidgets()[widget].getRectangle();
}

describe("field names and steps", () => {
  it("takes the next free name and keeps the parent's part", () => {
    expect(nextFreeName("name", new Set(["name"]))).toBe("name_2");
    expect(nextFreeName("name_2", new Set(["name", "name_2"]))).toBe("name_3");
    expect(nextFreeName("contact.email", new Set(["contact.email", "contact.email_2"]))).toBe(
      "email_3",
    );
  });

  it("moves right and down as the page is shown", () => {
    expect(displayedStep(0)).toEqual([PASTE_STEP, -PASTE_STEP]);
    expect(displayedStep(90)).toEqual([PASTE_STEP, PASTE_STEP]);
    expect(displayedStep(180)).toEqual([-PASTE_STEP, PASTE_STEP]);
    expect(displayedStep(-90)).toEqual([-PASTE_STEP, -PASTE_STEP]);
  });
});

describe("pasting copied fields", () => {
  it("makes fields of their own with the source's value, a step away on the same page", async () => {
    const result = await pasteFields(await formPdf(), ["name", "contact.email"], 0);
    expect(result.names).toEqual(["name_2", "contact.email_2"]);
    const doc = await PDFDocument.load(result.bytes);
    const form = doc.getForm();
    expect(form.getTextField("name_2").getText()).toBe("Ada");
    const source = rectOf(doc, "name");
    expect(rectOf(doc, "name_2")).toEqual({
      ...source,
      x: source.x + PASTE_STEP,
      y: source.y - PASTE_STEP,
    });
    // Filling the copy leaves the source alone.
    form.getTextField("name_2").setText("Grace");
    expect(form.getTextField("name").getText()).toBe("Ada");
    // The copy has its own appearance stream object.
    const ap = (name: string) =>
      (form.getField(name).acroField.getWidgets()[0].dict.get(PDFName.of("AP")) as PDFDict).get(
        PDFName.of("N"),
      );
    expect(ap("name_2")).toBeInstanceOf(PDFRef);
    expect(ap("name_2")).not.toBe(ap("name"));
    expect(doc.getPage(0).node.Annots()!.size()).toBe(6);
  });

  it("keeps the position on another page and copies radio groups with their choice", async () => {
    const result = await pasteFields(await formPdf(), ["choice", "name"], 1);
    const doc = await PDFDocument.load(result.bytes);
    expect(rectOf(doc, "name_2")).toEqual(rectOf(doc, "name"));
    const copy = doc.getForm().getRadioGroup("choice_2");
    expect(copy.getSelected()).toBe("no");
    copy.select("yes");
    expect(doc.getForm().getRadioGroup("choice").getSelected()).toBe("no");
    expect(doc.getPage(1).node.Annots()!.size()).toBe(3);
  });

  it("is read as separate fields by an independent reader", async () => {
    const result = await pasteFields(await formPdf(), ["name"], 1);
    const pdf = await getDocument({ data: result.bytes.slice() }).promise;
    const fields = (await pdf.getFieldObjects())!;
    const widget = (name: string) => fields.get(name)?.find((item) => "value" in item);
    expect(widget("name_2")).toMatchObject({ value: "Ada", page: 1 });
    expect(widget("name")).toMatchObject({ value: "Ada", page: 0 });
    expect(widget("name_2")).not.toMatchObject({ id: widget("name")!.id });
    const annotations = await (await pdf.getPage(2)).getAnnotations();
    expect(annotations.map((item) => item.fieldName)).toEqual(["name_2"]);
  });

  it("refuses signature fields, unknown names and pages outside the document", async () => {
    const doc = await PDFDocument.load(await formPdf());
    const signature = doc.context.obj({
      FT: "Sig",
      T: PDFString.of("signed"),
      Type: "Annot",
      Subtype: "Widget",
      Rect: [0, 0, 10, 10],
    });
    doc.getForm().acroForm.addField(doc.context.register(signature));
    const bytes = await doc.save();
    await expect(pasteFields(bytes, ["signed"], 0)).rejects.toThrow(/signature/);
    await expect(pasteFields(bytes, ["missing"], 0)).rejects.toThrow(/not found/);
    await expect(pasteFields(bytes, ["name"], 2)).rejects.toThrow(/page/);
    await expect(pasteFields(bytes, [], 0)).rejects.toThrow(/Copy/);
  });
});
