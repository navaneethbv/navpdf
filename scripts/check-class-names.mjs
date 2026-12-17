// Fails when a JSX className names a class that no rule in the application's style sheets
// defines, so an interface state cannot silently render unstyled.
//
// Every string in a className expression is read, including both branches of conditionals and
// the fixed parts of template literals. A name joined directly to a substitution, such as
// `category-${kind}`, is a dynamic prefix: it passes when any rule starts with it.
// Class names built outside a className attribute, for example in a variable, are not seen.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
// TypeScript 7 has no JavaScript compiler API; the TypeScript 6 package that lint uses has one.
import ts from "@typescript/typescript6";

const root = new URL("..", import.meta.url).pathname;
const sourceRoot = join(root, "src");

// Class names that were already used without a rule when this check was added. Each needs a
// look in the native window before it is styled or removed; remove an entry once it has a
// rule or is no longer used, which this check enforces.
const KNOWN_UNSTYLED = new Set([
  "action-editor",
  "assistant-dialog",
  "bookmark-transfer",
  "checkbox-label",
  "citation-text",
  "citations-list",
  "color-input",
  "compress-results-card",
  "contrast-warning",
  "document-insights-dialog",
  "mark-card",
  "measure-tool-overlay",
  "ocr-progress-box",
  "ocr-result-box",
  "pad-toolbar",
  "pinned-tool",
  "print-dialog",
  "print-preview",
  "quick-marks-grid",
  "result-header",
  "result-row",
  "root-error-boundary",
  "setting-desc",
  "sig-canvas",
  "sig-list",
  "sig-meta",
  "signature-draw-pad",
  "signature-library",
  "signature-type-pad",
  "snapshot-actions",
  "snapshot-close",
  "snapshot-hint",
  "table-preview",
  "toolbar-restricted-notice",
  "type-preview",
]);

function files(directory, extension) {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => join(entry.parentPath, entry.name));
}

function definedClasses() {
  const defined = new Set();
  for (const file of files(sourceRoot, ".css")) {
    const css = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "")
      .replace(/url\([^)]*\)/g, "");
    for (const match of css.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) defined.add(match[1]);
  }
  return defined;
}

/** Class names in one className expression; a trailing `-` marks a dynamic prefix. */
function namesIn(expression) {
  const names = [];
  const words = (text, prefixAtEnd, joinedAtStart) => {
    const parts = text.split(/\s+/);
    parts.forEach((part, index) => {
      if (!part) return;
      if (index === 0 && joinedAtStart && !/^\s/.test(text)) return;
      const last = index === parts.length - 1;
      if (last && prefixAtEnd && !/\s$/.test(text)) {
        if (part.endsWith("-")) names.push(part);
        return;
      }
      names.push(part);
    });
  };
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      words(node.text, false, false);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      words(node.head.text, true, false);
      node.templateSpans.forEach((span) => {
        visit(span.expression);
        words(span.literal.text, ts.isTemplateMiddle(span.literal), true);
      });
      return;
    }
    // Strings compared against, or used as object keys, are not class names.
    if (ts.isBinaryExpression(node) && /^(===|!==|==|!=)$/.test(node.operatorToken.getText()))
      return;
    if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) return;
    if (ts.isCallExpression(node)) {
      node.arguments.forEach(visit);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return names.filter((name) => /^-?[_a-zA-Z][\w-]*$/.test(name));
}

function usedClasses() {
  const used = new Map();
  for (const file of files(sourceRoot, ".tsx")) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node) => {
      if (
        ts.isJsxAttribute(node) &&
        node.name.getText(source) === "className" &&
        node.initializer
      ) {
        const expression = ts.isJsxExpression(node.initializer)
          ? node.initializer.expression
          : node.initializer;
        if (expression) {
          for (const name of namesIn(expression)) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            if (!used.has(name)) used.set(name, `${relative(root, file)}:${line + 1}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return used;
}

const defined = definedClasses();
const used = usedClasses();
const isDefined = (name) =>
  name.endsWith("-") ? [...defined].some((rule) => rule.startsWith(name)) : defined.has(name);

const problems = [];
for (const [name, where] of [...used].sort(([a], [b]) => a.localeCompare(b))) {
  if (!isDefined(name) && !KNOWN_UNSTYLED.has(name)) {
    problems.push(`${where}: class "${name}" has no rule in src/**/*.css`);
  }
}
for (const name of KNOWN_UNSTYLED) {
  if (!used.has(name))
    problems.push(`scripts/check-class-names.mjs: "${name}" is no longer used; remove it`);
  else if (isDefined(name))
    problems.push(`scripts/check-class-names.mjs: "${name}" now has a rule; remove it`);
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(
  `Class names: ${used.size} used, all styled or in the known-unstyled list (${KNOWN_UNSTYLED.size}).`,
);
