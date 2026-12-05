// Copy and paste of form fields as fields of their own. A pasted field takes the next free name
// and keeps its source's value, flags, look and appearance streams as separate objects, so filling
// or restyling one never changes the other. "Duplicate across pages" is the other choice, where
// every copy is one more widget of the same field.

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFSignature,
  PDFString,
  type PDFContext,
  type PDFObject,
  type PDFPage,
} from "pdf-lib";

/** How far a field pasted on its own page moves right and down, in points as displayed. */
export const PASTE_STEP = 12;

/** Entries copied as references: pages, parents and shared resources such as fonts. */
const SHARED_KEYS = new Set(["P", "Parent", "Resources", "DR", "Font", "Pg"]);

/** A deep copy of `value` in `context`; indirect objects become new indirect objects. */
function deepCopy(context: PDFContext, value: PDFObject, seen: Map<PDFRef, PDFRef>): PDFObject {
  if (value instanceof PDFRef) {
    const done = seen.get(value);
    if (done) return done;
    const target = context.lookup(value);
    if (!target) return value;
    const ref = context.nextRef();
    seen.set(value, ref);
    context.assign(ref, deepCopy(context, target, seen));
    return ref;
  }
  if (value instanceof PDFRawStream) {
    const dict = deepCopy(context, value.dict, seen) as PDFDict;
    return PDFRawStream.of(dict, value.contents.slice());
  }
  if (value instanceof PDFDict) {
    const copy = context.obj({});
    for (const [key, item] of value.entries())
      copy.set(key, SHARED_KEYS.has(key.decodeText()) ? item : deepCopy(context, item, seen));
    return copy;
  }
  if (value instanceof PDFArray) {
    const copy = context.obj([]);
    for (const item of value.asArray()) copy.push(deepCopy(context, item, seen));
    return copy;
  }
  return value;
}

/** User-space offset for a step right and down as the page is displayed. */
export function displayedStep(rotation: number, step = PASTE_STEP): [number, number] {
  switch (((rotation % 360) + 360) % 360) {
    case 90:
      return [step, step];
    case 180:
      return [-step, step];
    case 270:
      return [-step, -step];
    default:
      return [step, -step];
  }
}

function fullName(context: PDFContext, dict: PDFDict) {
  const parts: string[] = [];
  let current: PDFDict | undefined = dict;
  for (let depth = 0; current && depth < 32; depth++) {
    const part = current.lookup(PDFName.of("T"));
    if (part instanceof PDFString || part instanceof PDFHexString) parts.unshift(part.decodeText());
    const parent = current.get(PDFName.of("Parent"));
    current = parent ? context.lookupMaybe(parent, PDFDict) : undefined;
  }
  return parts.join(".");
}

/** The first of `name_2`, `name_3`, … that no field uses yet. */
export function nextFreeName(name: string, taken: ReadonlySet<string>) {
  const prefix = name.split(".").slice(0, -1).join(".");
  const base = (name.split(".").at(-1) ?? name).replace(/_\d+$/, "");
  for (let index = 2; ; index++) {
    const last = `${base}_${index}`;
    if (!taken.has(prefix ? `${prefix}.${last}` : last)) return last;
  }
}

/** The widgets of a field: its own dictionary when merged, otherwise its widget kids. */
function widgetsOf(field: PDFDict): PDFDict[] {
  const kids = field.lookup(PDFName.of("Kids"));
  if (!(kids instanceof PDFArray)) return [field];
  return kids
    .asArray()
    .map((kid) => field.context.lookupMaybe(kid, PDFDict))
    .filter((kid): kid is PDFDict => !!kid && !kid.has(PDFName.of("T")));
}

function moveRect(widget: PDFDict, dx: number, dy: number) {
  const rect = widget.lookup(PDFName.of("Rect"));
  if (!(rect instanceof PDFArray) || rect.size() !== 4) return;
  const values = rect.asArray().map((item) => (item instanceof PDFNumber ? item.asNumber() : 0));
  widget.set(
    PDFName.of("Rect"),
    widget.context.obj([values[0] + dx, values[1] + dy, values[2] + dx, values[3] + dy]),
  );
}

function pageIndexOf(doc: PDFDocument, widget: PDFDict, ref: PDFRef | undefined) {
  const direct = widget.get(PDFName.of("P"));
  const pages = doc.getPages();
  const byParent = pages.findIndex((page) => page.ref === direct);
  if (byParent >= 0) return byParent;
  return pages.findIndex((page) =>
    (page.node.Annots()?.asArray() ?? []).some(
      (item) => item === ref || doc.context.lookup(item) === widget,
    ),
  );
}

function addAnnotation(page: PDFPage, ref: PDFRef) {
  const annots = page.node.Annots();
  if (annots) annots.push(ref);
  else page.node.set(PDFName.of("Annots"), page.doc.context.obj([ref]));
}

export interface PasteResult {
  bytes: Uint8Array;
  /** The pasted fields' full names, in the order they were copied. */
  names: string[];
}

/**
 * Pastes copies of the named fields on the zero-based `pageIndex`. A field pasted on a page it is
 * already on moves one step right and down as shown; on another page it keeps its position.
 * Signature fields are refused, as a copy could pass for the signed field.
 */
export async function pasteFields(
  bytes: Uint8Array,
  names: string[],
  pageIndex: number,
): Promise<PasteResult> {
  const doc = await PDFDocument.load(bytes);
  const form = doc.getForm();
  if (!names.length) throw new Error("Copy at least one field first.");
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.getPageCount())
    throw new Error("Choose a page in this document.");
  const target = doc.getPage(pageIndex);
  const taken = new Set(form.getFields().map((field) => field.getName()));
  const pasted: string[] = [];
  for (const name of names) {
    const field = form.getFieldMaybe(name);
    if (!field) throw new Error(`Form field "${name}" was not found.`);
    const source = field.acroField.dict;
    if (field instanceof PDFSignature)
      throw new Error(`"${name}" is a signature field and cannot be copied.`);
    const sourceWidgets = widgetsOf(source);
    const sourceRef = doc.context.getObjectRef(source);
    const kidsArray = source.lookup(PDFName.of("Kids"));
    const kidRefs =
      kidsArray instanceof PDFArray
        ? kidsArray.asArray().filter((item): item is PDFRef => item instanceof PDFRef)
        : [];
    const onSamePage = sourceWidgets.some((widget) => {
      const ref =
        widget === source ? sourceRef : kidRefs.find((item) => doc.context.lookup(item) === widget);
      return pageIndexOf(doc, widget, ref) === pageIndex;
    });
    const [dx, dy] = onSamePage ? displayedStep(target.getRotation().angle) : [0, 0];

    const seen = new Map<PDFRef, PDFRef>();
    const copy = deepCopy(doc.context, source, seen) as PDFDict;
    const last = nextFreeName(field.getName(), taken);
    copy.set(PDFName.of("T"), PDFString.of(last));
    const copyRef = doc.context.register(copy);
    // Kids were copied as new objects; point them at the copy and place them on the page.
    const copiedKids = copy.lookup(PDFName.of("Kids"));
    const copiedWidgets =
      copiedKids instanceof PDFArray
        ? copiedKids
            .asArray()
            .filter((item): item is PDFRef => item instanceof PDFRef)
            .filter((item) => !doc.context.lookup(item, PDFDict).has(PDFName.of("T")))
        : [copyRef];
    for (const ref of copiedWidgets) {
      const widget = doc.context.lookup(ref, PDFDict);
      if (ref !== copyRef) widget.set(PDFName.of("Parent"), copyRef);
      widget.set(PDFName.of("P"), target.ref);
      // A structure parent number belongs to the source widget's place in the tag tree.
      widget.delete(PDFName.of("StructParent"));
      moveRect(widget, dx, dy);
      addAnnotation(target, ref);
    }
    const parentRef = source.get(PDFName.of("Parent"));
    const parent = parentRef ? doc.context.lookupMaybe(parentRef, PDFDict) : undefined;
    if (parent) {
      const kids = parent.lookup(PDFName.of("Kids"), PDFArray);
      kids.push(copyRef);
    } else {
      form.acroForm.addField(copyRef);
    }
    const full = fullName(doc.context, copy);
    taken.add(full);
    pasted.push(full);
  }
  return { bytes: await doc.save(), names: pasted };
}
