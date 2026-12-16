import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";

/**
 * White text on a light warm fill is unreadable: 2.1:1 on amber-500, and still
 * below WCAG AA's 4.5:1 on amber-600 (#1300). The warning bars use
 * `text-amber-950` on `bg-amber-500` instead.
 *
 * The scan reads every string in the source, because that is where a class list
 * lives: a `className` attribute, a branch of a ternary, an entry in a tone map,
 * an argument to `cn()`. A pair counts when both classes can reach the same
 * element, whatever their variants (`hover:`, `dark:`): white text over a
 * `hover:bg-amber-600` is as unreadable as over the resting fill.
 *
 * It cannot see a colour inherited from a parent element. The accessibility
 * sweep in `e2e/23-accessibility.spec.ts` measures the rendered page, but only
 * the banners that happen to show during that run.
 */
const SRC = path.resolve(__dirname, "../..");

// Shades 700 and darker carry white text.
const LIGHT_WARM_BACKGROUND = /(?<![\w-])bg-(?:amber|yellow|orange|lime)-(?:50|[1-6]00)(?!\d)/;
const WHITE_TEXT = /(?<![\w-])text-white(?![\w-])/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function stringText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ");
  }
  return undefined;
}

/** The strings a `cn("a", "b")` call or a `"a " + "b"` chain always joins. */
function joinedText(node: ts.Node): string | undefined {
  let parts: readonly ts.Node[];
  if (ts.isCallExpression(node)) parts = node.arguments;
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    parts = [node.left, node.right];
  } else return undefined;
  return parts.map((part) => stringText(part) ?? joinedText(part) ?? "").join(" ");
}

function findWhiteOnWarm(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const lines = new Set<number>();

  const visit = (node: ts.Node) => {
    const text = stringText(node) ?? joinedText(node);
    if (text && LIGHT_WARM_BACKGROUND.test(text) && WHITE_TEXT.test(text)) {
      lines.add(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  return [...lines].map((line) => `${fileName}:${line}`);
}

describe("text on warm backgrounds (#1300)", () => {
  const files = walk(SRC);

  it("reads a real corpus", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("never puts white text on a light amber, yellow, orange or lime fill", () => {
    const offenders = files.flatMap((file) =>
      findWhiteOnWarm(path.relative(SRC, file), fs.readFileSync(file, "utf8"))
    );

    expect(offenders, "use dark text on a warm fill, e.g. bg-amber-500 text-amber-950").toEqual([]);
  });

  it.each([
    ["a class attribute", `<div className="px-2 bg-amber-500 text-white" />`],
    ["a ternary branch", `const c = on ? "bg-amber-500 text-white" : "bg-muted";`],
    ["a template literal", "const c = `text-white ${size} bg-yellow-400`;"],
    ["separate cn() arguments", `cn("bg-orange-500", "text-white")`],
    ["a cn() call split by a variable", `cn("bg-amber-600", extra, cn("text-white"))`],
    ["a concatenation", `const c = "bg-amber-500 " + "text-white";`],
    ["a hover fill", `const c = "bg-primary text-white hover:bg-amber-400";`],
    ["a faded fill", `const c = "bg-amber-500/80 text-white";`],
  ])("catches the pair in %s", (_name, source) => {
    expect(findWhiteOnWarm("x.tsx", source)).toEqual(["x.tsx:1"]);
  });

  it.each([
    ["dark text on amber", `const c = "bg-amber-500 text-amber-950";`],
    ["a dark warm fill", `const c = "bg-amber-700 text-white";`],
    ["a very dark warm fill", `const c = "dark:bg-amber-950 dark:text-white";`],
    ["another colour", `const c = "bg-green-600 text-white";`],
    ["alternative branches", `cn(on ? "bg-amber-500 text-amber-950" : "bg-red-700 text-white")`],
    ["separate elements", `<div className="bg-amber-500"><b className="text-white" /></div>`],
  ])("allows %s", (_name, source) => {
    expect(findWhiteOnWarm("x.tsx", source)).toEqual([]);
  });
});
