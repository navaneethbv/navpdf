export type Layout = "continuous" | "single" | "spread";
export type ToolMode = "all" | "edit" | "convert" | "esign" | "create";
export type Tool =
  | "select"
  | "hand"
  | "highlight"
  | "ink"
  | "draw"
  | "text"
  | "shape"
  | "measure"
  | "signature"
  | "snapshot"
  | "marquee"
  | "eraser";
export type ShapeKind =
  "Square" | "Circle" | "Line" | "Arrow" | "Cloud" | "Callout" | "Polygon" | "PolyLine";
/** Shapes drawn by clicking their points rather than dragging. */
export const POINT_SHAPES = ["Polygon", "PolyLine"] as const;
export type SidebarTab = "pages" | "bookmarks" | "search" | "comments" | "layers" | "tools";
/** An optional content group the reader can show or hide. */
export interface DocumentLayer {
  id: string;
  name: string;
  visible: boolean;
}
export interface DocumentDescriptor {
  unsaved?: boolean;
  id: string;
  name: string;
  size: number;
  revisionId?: string;
  /** How this file was last shown, when view restoring is on. */
  lastView?: LastView;
}
export interface SaveResult {
  name: string;
  size: number;
}
export type ColorPalette =
  | "default"
  | "amber"
  | "coral"
  | "ocean"
  | "violet"
  | "acrobat"
  | "midnight"
  | "graphite"
  | "rose"
  | "crimson"
  | "mint"
  | "teal"
  | "lime"
  | "sepia"
  | "slate";
export interface ThemeOverrides {
  background: string | null;
  accent: string | null;
}
export interface Preferences {
  tourCompleted: boolean;
  showStartupTips: boolean;
  theme: "system" | "light" | "dark";
  lightPalette: ColorPalette;
  darkPalette: ColorPalette;
  lightOverrides: ThemeOverrides;
  darkOverrides: ThemeOverrides;
  defaultZoom: string;
  layout: Layout;
  rememberPage: boolean;
  autosave: boolean;
  recentFiles: boolean;
  networkAccess: boolean;
  saveBehavior: "ask" | "save-as";
  confirmOnDelete: boolean;
  annotationColor: string;
  annotationStrokeWidth: number;
  ocrLanguage: string;
  ocrScope: "current" | "all";
  /** Colours that replace page colours on screen; "off" shows the document's own colours. */
  pageColors: PageColorScheme;
  pageForeground: string;
  pageBackground: string;
  /** Reload a document whose file another application changed, when it has no unsaved edits. */
  reloadChangedFiles: boolean;
  /** Reopen the documents open when NavPDF last closed. */
  reopenSession: boolean;
  /** Colour, width and opacity new annotations of each shape kind start with. */
  annotationDefaults: Partial<Record<ShapeKind, AnnotationDefault>>;
  /** Guided actions the user saved. */
  actions: SavedAction[];
  /** How many recent files to keep, from 0 to `MAX_RECENT_LIMIT`. */
  recentLimit: number;
  /** Reopen a file at the page, zoom and layout it was last shown with. */
  restoreLastView: boolean;
  /** Keep a drawing tool selected after each shape, instead of returning to Select. */
  keepAnnotationTool: boolean;
  /** Tools pinned to the toolbar, in order. */
  pinnedTools: string[];
  /** "system" (Apple Vision) or "tesseract", a program installed on this computer. */
  ocrEngine: "system" | "tesseract";
  /** The Tesseract program's full path, or empty to find it on the search path. */
  tesseractPath: string;
  /** Tesseract language codes such as "eng" or "eng+deu". */
  tesseractLanguage: string;
  /** Rulers along the top and left of the page area, in the measuring units. */
  showRulers: boolean;
  /** Outline each page's own art, trim and bleed boxes on screen. */
  showPageBoxes: boolean;
  /** Show a reminder when a document has fillable fields. Safety notices are always shown. */
  showFormReminder: boolean;
  /** Escape ends a presentation; when off, only Command-L or Control-L ends it. */
  presentEscapeEnds: boolean;
  /** Seconds between pages when presenting, one of `ADVANCE_SECONDS`; 0 waits for a click. */
  presentAdvance: number;
  /** Go back to the first page after the last when presenting. */
  presentLoop: boolean;
}

/** The most recent files that can be kept. */
export const MAX_RECENT_LIMIT = 50;

/** How a file was last shown. */
export interface LastView {
  page: number;
  /** A named fit such as "page-width" or a scale such as "1.25". */
  zoom: string;
  layout: Layout;
}

/** One step of a guided action, applied to a document in order. */
export type ActionStep =
  | { kind: "watermark"; text: string; opacity: number; fontSize: number }
  | { kind: "headerFooter"; header: string; footer: string }
  /** Empty values leave the document's own value. */
  | { kind: "metadata"; title: string; author: string; subject: string; keywords: string }
  | { kind: "flatten" }
  | { kind: "removeHidden" }
  | { kind: "compress"; preset: "lossless" | "balanced" | "small" }
  | { kind: "ocr"; language: string; skipTextPages: boolean }
  | { kind: "autotag" }
  | { kind: "pdfa"; level: "2b" | "2u" | "2a" | "3b" | "3u" | "3a" };

export interface SavedAction {
  id: string;
  name: string;
  steps: ActionStep[];
}
export interface AnnotationDefault {
  color: string;
  width: number;
  opacity: number;
}
export type PageColorScheme =
  "off" | "white-on-black" | "yellow-on-black" | "green-on-black" | "black-on-white" | "custom";
export interface RecentDocument {
  id: string;
  name: string;
  openedAt: number;
  page: number;
}
export interface LocalState {
  preferences: Preferences;
  recents: RecentDocument[];
  recoveries: RecoveryEntry[];
}
/** An autosaved copy of a document that was not saved before NavPDF closed. */
export interface RecoveryEntry {
  id: string;
  name: string;
  pages: number;
  savedAt: number;
}
export interface SearchResult {
  page: number;
  index: number;
  context: string;
  match: string;
}
export interface Bookmark {
  title: string;
  destination: string | unknown[] | null;
  /** A web address the bookmark opens instead of a place in this document. */
  url?: string;
  children: Bookmark[];
}
export interface Comment {
  id: string;
  author?: string;
  /** ISO 8601 date from the PDF, absent when no valid date is recorded. */
  modified?: string;
  page: number;
  type: string;
  text: string;
  rect?: [number, number, number, number];
  line?: [number, number, number, number];
  lineEndings?: [string, string];
  /** Dashed or cloudy borders; absent for a solid border. */
  borderStyle?: "dashed" | "cloudy";
  quads?: number[][];
  color?: [number, number, number];
  opacity?: number;
  width?: number;
  vertices?: number[][];
  /** Interior colour of a rectangle, oval or polygon. */
  fillColor?: [number, number, number];
  /** Separate line and fill opacity, when set. */
  strokeOpacity?: number;
  fillOpacity?: number;
  /** An oval or circle drawn around a text box's text. */
  borderShape?: "oval" | "circle";
  callout?: number[];
  stampName?: string;
  replyTo?: string;
  reviewState?: "Accepted" | "Rejected" | "Cancelled" | "Completed";
}
export interface SelectedTextGeometry {
  page: number;
  quads: { x1: number; y1: number; x2: number; y2: number }[];
  text: string;
}
export interface DocumentInfo {
  pages: number;
  encrypted: boolean;
  /** An unlocked working copy of a password-protected file; saving asks how to protect it. */
  protectedSource?: boolean;
  title: string;
  author: string;
  version: string;
}
export const defaultPreferences: Preferences = {
  tourCompleted: false,
  showStartupTips: true,
  theme: "system",
  lightPalette: "default",
  darkPalette: "default",
  lightOverrides: { background: null, accent: null },
  darkOverrides: { background: null, accent: null },
  defaultZoom: "page-fit",
  layout: "continuous",
  rememberPage: true,
  autosave: true,
  recentFiles: true,
  networkAccess: false,
  saveBehavior: "ask",
  confirmOnDelete: true,
  annotationColor: "#f5cf58",
  annotationStrokeWidth: 2,
  ocrLanguage: "en-US",
  ocrScope: "current",
  pageColors: "off",
  pageForeground: "#000000",
  pageBackground: "#ffffff",
  reloadChangedFiles: true,
  reopenSession: false,
  annotationDefaults: {},
  actions: [],
  recentLimit: 15,
  restoreLastView: true,
  keepAnnotationTool: false,
  pinnedTools: [],
  ocrEngine: "system",
  tesseractPath: "",
  tesseractLanguage: "eng",
  showRulers: false,
  showPageBoxes: false,
  showFormReminder: true,
  presentEscapeEnds: true,
  presentAdvance: 0,
  presentLoop: false,
};
