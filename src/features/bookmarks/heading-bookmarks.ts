// Bookmarks proposed for review before saving. A tagged document's heading tags (H1 to H6, or H)
// are used once it has some. Otherwise lines set noticeably larger than the body text become
// headings, the largest sizes becoming the top levels; captions and bare numbers are left out.
// The size heuristic does not read font weight.

import type { EditableBookmark } from "../../services/pdf/bookmarks";
import { allPageNumbers, pagesInOrder } from "../../utils/pdf-pages";

export const MAX_HEADINGS = 2000;
const HEADING_RATIO = 1.15;
const MAX_TITLE = 200;

export interface HeadingCandidate {
  page: number;
  title: string;
  /** Font size in points, rounded to a half point. */
  size: number;
  /** PDF user-space top of the line, or null on rotated pages where a fit view is used. */
  top: number | null;
  level: number;
}

interface TextItem {
  str: string;
  transform: number[];
}

interface HeadingSource {
  numPages: number;
  getPage(page: number): Promise<{
    rotate: number;
    getTextContent(options?: { includeMarkedContent?: boolean }): Promise<{ items: unknown[] }>;
    getStructTree?(): Promise<unknown>;
  }>;
}

/** Where suggestions came from: heading tags, or text size when the document has none. */
export type HeadingOrigin = "tags" | "size";

interface Line {
  page: number;
  text: string;
  size: number;
  baseline: number;
  /** Baseline of the first line, kept when wrapped lines are joined. */
  firstBaseline: number;
  rotated: boolean;
}

const isTextItem = (item: unknown): item is TextItem =>
  typeof (item as Partial<TextItem>)?.str === "string" &&
  Array.isArray((item as Partial<TextItem>).transform);

const roundSize = (value: number) => Math.round(value * 2) / 2;

/** Joins horizontal text items that share a baseline and size into lines. */
function pageLines(page: number, items: TextItem[], rotated: boolean): Line[] {
  const lines: Line[] = [];
  for (const item of items) {
    const [a, b, c, d, , f] = item.transform;
    // Skip vertical or rotated runs; their baselines do not describe reading lines.
    if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01 || a <= 0) continue;
    const size = roundSize(Math.abs(d) || Math.hypot(c, d));
    if (!size) continue;
    const last = lines.at(-1);
    if (last?.size === size && Math.abs(last.baseline - f) <= size * 0.2) {
      last.text += item.str;
    } else if (item.str.trim()) {
      lines.push({ page, text: item.str, size, baseline: f, firstBaseline: f, rotated });
    }
  }
  return lines.map((line) => ({ ...line, text: line.text.replaceAll(/\s+/g, " ").trim() }));
}

/** The size carrying the most characters is taken as the body text size. */
function bodySize(lines: Line[]) {
  const weight = new Map<number, number>();
  for (const line of lines) weight.set(line.size, (weight.get(line.size) ?? 0) + line.text.length);
  let best = 0;
  let most = -1;
  for (const [size, count] of weight)
    if (count > most || (count === most && size < best)) [best, most] = [size, count];
  return best;
}

/** Figure, table and similar captions, in any case, followed by a number or letter. */
const CAPTION =
  /^(fig(ure)?|table|tab|chart|exhibit|plate|listing|map|diagram|photo|image)(\.\s*|\s+)(\d[\w.:-]*|[a-z](?=\W|$)|[ivxlcdm]+(?=\W|$))/iu;
/** Page numbers, section numbers and Roman numerals on their own. */
const BARE_NUMBER = /^[\s\d.,:()-]*$|^[ivxlcdm]+\.?$/iu;

/** Whether a line can be a heading: some letters, not a caption and not a bare number. */
export const looksLikeHeading = (text: string) =>
  text.length >= 2 &&
  text.length <= MAX_TITLE &&
  /\p{L}/u.test(text) &&
  !CAPTION.test(text) &&
  !BARE_NUMBER.test(text);

function mergeHeadingLines(lines: Line[], body: number): Line[] {
  const merged: Line[] = [];
  for (const line of lines) {
    if (line.size < body * HEADING_RATIO) continue;
    const last = merged.at(-1);
    if (
      last?.page === line.page &&
      last.size === line.size &&
      last.baseline - line.baseline > 0 &&
      last.baseline - line.baseline <= line.size * 1.6
    ) {
      last.text = `${last.text} ${line.text}`;
      last.baseline = line.baseline;
      continue;
    }
    merged.push({ ...line });
  }
  return merged;
}

/**
 * Proposes headings from the text layer of every page, nested up to `maxLevels` deep.
 * Consecutive heading lines of the same size are joined as one wrapped heading.
 */
export async function detectHeadings(
  source: HeadingSource,
  maxLevels: number,
  options: { signal?: AbortSignal; onProgress?: (page: number, total: number) => void } = {},
): Promise<HeadingCandidate[]> {
  if (!Number.isInteger(maxLevels) || maxLevels < 1 || maxLevels > 6)
    throw new Error("Choose one to six heading levels.");
  const lines: Line[] = [];
  for await (const [page, proxy] of pagesInOrder(source, allPageNumbers(source.numPages))) {
    if (options.signal?.aborted) throw new DOMException("Detection cancelled.", "AbortError");
    const content = await proxy.getTextContent();
    lines.push(...pageLines(page, content.items.filter(isTextItem), proxy.rotate % 360 !== 0));
    options.onProgress?.(page, source.numPages);
  }
  const body = bodySize(lines);
  if (!body) return [];
  const merged = mergeHeadingLines(lines, body);
  const headings = merged.filter((line) => looksLikeHeading(line.text));
  const sizes = [...new Set(headings.map((line) => line.size))].sort((a, b) => b - a);
  const levels = new Map(sizes.slice(0, maxLevels).map((size, index) => [size, index + 1]));
  const result: HeadingCandidate[] = [];
  for (const line of headings) {
    const level = levels.get(line.size);
    if (!level) continue;
    if (result.length >= MAX_HEADINGS)
      throw new Error(`More than ${MAX_HEADINGS.toLocaleString()} headings were found.`);
    result.push({
      page: line.page,
      title: line.text,
      size: line.size,
      top: line.rotated ? null : Math.round((line.firstBaseline + line.size * 1.2) * 100) / 100,
      level,
    });
  }
  return result;
}

interface StructNode {
  role?: string;
  type?: string;
  id?: string;
  children?: StructNode[];
}

const HEADING_ROLE = /^H([1-6])?$/;

/** Marked-content ids under each heading tag of a page's structure tree, in reading order. */
function headingContent(tree: unknown) {
  const found: { level: number; ids: Set<string> }[] = [];
  const collect = (node: StructNode, into: Set<string>) => {
    if (node.type === "content" && node.id) into.add(node.id);
    for (const child of node.children ?? []) collect(child, into);
  };
  const walk = (node: StructNode, depth: number) => {
    const match = node.role ? HEADING_ROLE.exec(node.role) : null;
    if (match) {
      const ids = new Set<string>();
      collect(node, ids);
      found.push({ level: match[1] ? Number(match[1]) : Math.min(6, Math.max(1, depth)), ids });
      return;
    }
    for (const child of node.children ?? []) walk(child, depth + (node.role === "Sect" ? 1 : 0));
  };
  if (tree && typeof tree === "object") walk(tree as StructNode, 1);
  return found;
}

/** Text of each marked-content id on a page, from text content with marked content included. */
function markedText(items: unknown[]) {
  const text = new Map<string, string>();
  const open: string[] = [];
  for (const item of items) {
    const entry = item as { type?: string; id?: string; str?: string };
    if (entry.type === "beginMarkedContentProps" || entry.type === "beginMarkedContent")
      open.push(entry.id ?? "");
    else if (entry.type === "endMarkedContent") open.pop();
    else if (typeof entry.str === "string")
      for (const id of open) if (id) text.set(id, (text.get(id) ?? "") + entry.str);
  }
  return text;
}

/**
 * Headings from a tagged document's H1 to H6 (and H) tags, nested up to `maxLevels` deep, or an
 * empty list when no page has any. Levels follow the tag numbers; the first heading level used
 * becomes level 1.
 */
/** The titled headings a page's tags mark, in reading order. */
async function pageTagHeadings(proxy: Awaited<ReturnType<HeadingSource["getPage"]>>) {
  const tree = proxy.getStructTree ? await proxy.getStructTree() : null;
  const headings = headingContent(tree);
  if (!headings.length) return [];
  const content = await proxy.getTextContent({ includeMarkedContent: true });
  const text = markedText(content.items);
  return headings
    .map((heading) => ({
      level: heading.level,
      title: [...heading.ids]
        .map((id) => text.get(id) ?? "")
        .join("")
        .replaceAll(/\s+/g, " ")
        .trim()
        .slice(0, MAX_TITLE),
    }))
    .filter((heading) => heading.title);
}

/** Renumbers levels so the first one used becomes 1, then drops those deeper than `maxLevels`. */
function rankLevels(found: HeadingCandidate[], maxLevels: number) {
  const used = [...new Set(found.map((heading) => heading.level))].sort((a, b) => a - b);
  const rank = new Map(used.map((level, index) => [level, index + 1]));
  return found
    .map((heading) => ({ ...heading, level: rank.get(heading.level) ?? heading.level }))
    .filter((heading) => heading.level <= maxLevels);
}

/**
 * Headings from a tagged document's H1 to H6 (and H) tags, nested up to `maxLevels` deep, or an
 * empty list when no page has any. Levels follow the tag numbers; the first heading level used
 * becomes level 1.
 */
export async function detectTaggedHeadings(
  source: HeadingSource,
  maxLevels: number,
  options: { signal?: AbortSignal; onProgress?: (page: number, total: number) => void } = {},
): Promise<HeadingCandidate[]> {
  const found: HeadingCandidate[] = [];
  for await (const [page, proxy] of pagesInOrder(source, allPageNumbers(source.numPages))) {
    if (options.signal?.aborted) throw new DOMException("Detection cancelled.", "AbortError");
    for (const { title, level } of await pageTagHeadings(proxy)) {
      if (found.length >= MAX_HEADINGS)
        throw new Error(`More than ${MAX_HEADINGS.toLocaleString()} headings were found.`);
      found.push({ page, title, size: 0, top: null, level });
    }
    options.onProgress?.(page, source.numPages);
  }
  return rankLevels(found, maxLevels);
}

/** Tag headings when the document has some, otherwise headings by text size. */
export async function suggestHeadings(
  source: HeadingSource,
  maxLevels: number,
  options: { signal?: AbortSignal; onProgress?: (page: number, total: number) => void } = {},
): Promise<{ origin: HeadingOrigin; headings: HeadingCandidate[] }> {
  if (!Number.isInteger(maxLevels) || maxLevels < 1 || maxLevels > 6)
    throw new Error("Choose one to six heading levels.");
  const tagged = await detectTaggedHeadings(source, maxLevels, options);
  if (tagged.length) return { origin: "tags", headings: tagged };
  return { origin: "size", headings: await detectHeadings(source, maxLevels, options) };
}

/** Nests headings so each one sits under the closest earlier heading of a higher level. */
export function headingBookmarks(headings: HeadingCandidate[]): EditableBookmark[] {
  const roots: EditableBookmark[] = [];
  const stack: { level: number; node: EditableBookmark }[] = [];
  headings.forEach((heading, index) => {
    const node: EditableBookmark = {
      id: `heading-${index}`,
      title: heading.title,
      page: heading.page - 1,
      view: heading.top === null ? ["Fit"] : ["XYZ", null, heading.top, null],
      children: [],
    };
    while (stack.length && stack.at(-1)!.level >= heading.level) stack.pop();
    (stack.at(-1)?.node.children ?? roots).push(node);
    stack.push({ level: heading.level, node });
  });
  return roots;
}
