import { parse } from "@astrojs/compiler/sync";
import type { Node } from "@astrojs/compiler/types";
import ts from "ts-parser";

const sensitive =
  /(?:^|[./_-])(?:env|secrets?|credentials?|passwords?|private|tokens?|api[-_]?keys?|keys|customers?|clients?|users?|leads?|contacts?|subscribers?|exports?|dumps?|backups?|pii)(?:data|list|records)?(?:[./_-]|$)/i;
const generated =
  /(?:^|[./_-])(?:generated|dist|out|coverage|reports?|min|vendor(?:ed)?|third-party|node_modules)(?:[./_-]|$)|\.bundle\.|(?:^|\/)build\//i;
const instructions =
  /(?:^|[./_-])(?:agents?|claude|codex|gemini|cursor|copilot|instructions?|prompts?|superpowers|skill\.md)(?:[./_-]|$)/i;

export function eligible(path: string): boolean {
  if (path === "README.md" || path === "content/published.json") return true;
  if (path.length > 512 || /[^\w./[\]-]/.test(path)) return false;
  if (path.split("/").some((part) => !part || /^[.-]|\.$/.test(part))) return false;
  // These are landing feature and build sources, not lead exports or generated artifacts.
  if (/^src\/modules\/course-campaigns\/(?:contact|client)\.ts$/.test(path)) return true;
  const checked = path.replace(
    /^src\/modules\/company-leads\/(?=[\w.-]+\.ts$)|^scripts\/build\/(?=[\w.-]+\.(?:ts|mjs)$)/,
    "",
  );
  const words = checked
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2");
  if (sensitive.test(words) || instructions.test(words) || generated.test(words)) return false;
  return (
    (/^(?:src|tests|scripts)\/.+\.(?:[cm]?[jt]s|[jt]sx|astro|css)$/.test(path) ||
      /^docs\/.+\.md$/.test(path)) &&
    sanitize(path) === path
  );
}

const redacted = "[REDACTED]";
const field =
  /(?:vercel_(?:\w{1,64}_)?(?:id|key|token)|ai_gateway_(?:api_)?key|api[ _-]?key|access[ _-]?key(?:[ _-]?id)?|secret(?:[ _-]?key)?|token|password|passwd|pwd|senha|authorization|cookie|session(?:[_-]?id)?|private[_-]?key|credentials?)/i;
const fieldName = new RegExp(`${field.source}$`, "i");
const possibleInitializer = new RegExp(String.raw`${field.source}(?![\w$])`, "i");
// Markup can appear in code comments, templates and model prose, not
// only in Markdown. Check before any splitting or identifier fast path.
const setting = new RegExp(
  String.raw`${field.source}([^a-z0-9:=|&?]*)([:=|&?])(\s*[*_~<\x60]?)`,
  "gi",
);
// Don't parse link targets: they can contain nested parentheses and titles.
// A sensitive link label is ambiguous even if the target itself is opaque.
const linkedLabel = new RegExp(String.raw`${field.source}[\s*~_\x60]*\]\s*[(\[]`, "i");
function ambiguousSetting(text: string, prose = false): boolean {
  if (linkedLabel.test(text)) return true;
  // Mark tags and inline-code label delimiters without modifying actual
  // source. Check the original too: attributes may contain settings.
  const formatted = text.replace(/<\/?[a-z][^<>]*>/gi, "*").replace(/`([\w .-]+[:=])\s*`/g, "*$1*");
  return hasSetting(text, prose) || (formatted !== text && hasSetting(formatted, prose));
}

function hasSetting(text: string, prose: boolean): boolean {
  for (const match of text.matchAll(setting)) {
    if (prose || /[*_~`\\]/.test(match[1] ?? "")) return true;
    const marker = match[3]?.trim();
    if (!marker) continue;
    // Leave ordinary template initializers to the syntax pass, but not
    // the closing backtick of an inline-code label such as `password:`.
    if (marker !== "`" || text[match.index - 1] === "`") return true;
  }
  return false;
}

export function sensitiveProse(text: string, contacts: ContactPolicy = "mask"): boolean {
  return (
    /vercel_\w{65}/i.test(text) ||
    ambiguousSetting(text, true) ||
    sanitizeValues(text, contacts) !== text
  );
}

const assignment = new RegExp(
  String.raw`(\b[\w-]{0,64}${field.source}["']?\s*[:=](?![=>])\s*)([\w$.<>[\]|& \t]{1,256}=(?![=>])\s*)?("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\x60[^\x60]*\x60|[^\s"'\x60,;{}[\]()]+)`,
  "gi",
);
const providerKey =
  /\b(?:(?:sk-|[srp]k_(?:test|live)_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{6,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;

// Keep quoted literals and source line numbers intact for parsing and citation.
function mask(value: string): string {
  return redacted + (value.match(/[\r\n]/g)?.join("") ?? "");
}

// Work with compiler byte offsets, not JS character indices. Sanitize embedded
// scripts before the text pass can turn valid typed declarations into invalid TS.
function maskAstro(source: string, contacts: ContactPolicy) {
  const { ast } = parse(source, {});
  const bytes = Buffer.from(source);
  const parts: string[] = [];
  let cursor = 0;
  function replace(offset: number | undefined, value: string, replacement?: string) {
    if (!value) return;
    if (offset === undefined || offset < cursor) throw new Error("Invalid script offset");
    const end = offset + Buffer.byteLength(value);
    if (bytes.toString("utf8", offset, end) !== value) throw new Error("Invalid script span");
    parts.push(
      bytes.toString("utf8", cursor, offset),
      replacement ?? sanitizeSource("embedded.ts", value, contacts),
    );
    cursor = end;
  }
  function visit(node: Node) {
    if ("attributes" in node) {
      for (const attr of node.attributes) {
        const offset = attr.position?.start.offset;
        if (attr.kind === "spread") {
          if (possibleInitializer.test(attr.name) || attr.name.includes("\\u"))
            replace(offset, attr.name, `{}${attr.name.replace(/[^\r\n]/g, "")}`);
          continue;
        }
        const expression = attr.kind === "expression";
        if (!expression && attr.kind !== "template-literal" && attr.kind !== "quoted") continue;
        if (
          !fieldName.test(attr.name) &&
          !(expression && (possibleInitializer.test(attr.value) || attr.value.includes("\\u")))
        )
          continue;
        if (offset === undefined) throw new Error("Missing attribute position");
        // Positions point to the name, not the value. Check spans even
        // when Unicode precedes the tag or whitespace surrounds the '='.
        const equal = bytes.indexOf("=", offset + Buffer.byteLength(attr.name));
        if (equal < 0) throw new Error("Missing attribute assignment");
        let start = equal + 1;
        while (start < bytes.length && [9, 10, 12, 13, 32].includes(bytes[start] ?? 0)) start++;
        if (expression) {
          if (bytes[start] !== 123) throw new Error("Invalid expression span");
          replace(
            start + 1,
            attr.value,
            JSON.stringify(redacted) + attr.value.replace(/[^\r\n]/g, ""),
          );
        } else {
          if (attr.raw === undefined) throw new Error("Missing attribute span");
          replace(start, attr.raw, JSON.stringify(redacted) + attr.raw.replace(/[^\r\n]/g, ""));
        }
      }
    }
    if (node.type === "frontmatter") {
      if (!node.position) throw new Error("Missing frontmatter position");
      replace(node.position.start.offset + 3, node.value);
    } else if (node.type === "element" && node.name === "script") {
      for (const child of node.children)
        if (child.type === "text") replace(child.position?.start.offset, child.value);
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(ast);
  parts.push(bytes.toString("utf8", cursor));
  return parts.join("");
}

// Mask initializers before splitting scripts. Let TypeScript find the end of
// complex annotations (nested generics, intersections, comments, line breaks).
// Contact copy is reviewable product behavior, not an ambiguous credential.
// Keep masking literal personal data in the shared index and PR exports.
type ContactPolicy = "mask" | "retain";
export function sanitizeSource(
  path: string,
  source: string,
  contacts: ContactPolicy = "mask",
): string {
  // Bound repeated-prefix lookups without allowing oversized field names
  // to bypass initializer redaction.
  if (/vercel_\w{65}/i.test(source)) return "";
  // Markdown can embed block scalars, continued strings or fallback expressions.
  // There is no safe end to an ambiguous setting. Check before splitting chunks.
  if (ambiguousSetting(source, path.endsWith(".md"))) return /[\r\n]/.test(source) ? "" : redacted;
  if (!possibleInitializer.test(source) && !source.includes("\\u"))
    return sanitizeValues(source, contacts);
  if (path.endsWith(".astro")) {
    try {
      return sanitize(maskAstro(source, contacts), contacts);
    } catch {
      // Never feed a failed privacy pass to the raw-text fallback.
      return "";
    }
  }
  if (!/\.[cm]?[jt]sx?$/.test(path)) return sanitizeValues(source, contacts);
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  let cursor = 0;
  const parts: string[] = [];
  function sensitiveName(node: ts.Node): boolean {
    if (
      ts.isComputedPropertyName(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      return sensitiveName(node.expression);
    if (ts.isPropertyAccessExpression(node)) return sensitiveName(node.name);
    if (ts.isElementAccessExpression(node)) return sensitiveName(node.argumentExpression);
    return (
      (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) &&
      fieldName.test(node.text)
    );
  }
  function hide(start: number, end: number, separator: string) {
    parts.push(
      source.slice(cursor, start),
      separator,
      `"${redacted}"`,
      source.slice(start, end).replace(/[^\r\n]/g, ""),
    );
    cursor = end;
  }
  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isEnumMember(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isBindingElement(node) ||
      ts.isJsxAttribute(node)
    ) {
      if (
        node.initializer &&
        (sensitiveName(node.name) ||
          (ts.isBindingElement(node) && node.propertyName && sensitiveName(node.propertyName)))
      ) {
        hide(node.name.end, node.initializer.end, ts.isPropertyAssignment(node) ? ": " : " = ");
        return;
      }
    } else if (ts.isShorthandPropertyAssignment(node)) {
      // Assignment patterns have a different AST from declaration bindings.
      if (node.objectAssignmentInitializer && sensitiveName(node.name)) {
        hide(node.name.end, node.objectAssignmentInitializer.end, " = ");
        return;
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const lhs = node.left;
      if (sensitiveName(lhs)) {
        hide(lhs.end, node.right.end, " = ");
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  parts.push(source.slice(cursor));
  return parts.length === 1 ? sanitizeValues(source, contacts) : sanitize(parts.join(""), contacts);
}

export function sanitize(text: string, contacts: ContactPolicy = "mask"): string {
  return ambiguousSetting(text) ? mask(text) : sanitizeValues(text, contacts);
}

function sanitizeValues(text: string, contacts: ContactPolicy = "mask"): string {
  const credentialsMasked = text
    .toWellFormed()
    .replaceAll("\0", "�")
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      mask,
    )
    .replace(
      /^([ \t]*(?:set-cookie|cookie|authorization):[ \t]*)(?![\s"'`[])[^\r\n]+/gim,
      `$1${redacted}`,
    )
    .replace(/(\b(?:Bearer|Basic)[ \t]+)[\w.+/=~-]+/gi, `$1${redacted}`)
    .replace(/(\b[a-z][\w+.-]{0,24}:\/\/)[^\s/?#"'`]+@/gi, `$1${redacted}@`)
    .replace(/((?<!&)[?&#][\w.-]{1,64}=)(?![=>])[^\\\s&#"'`<>)]*/g, `$1${redacted}`)
    .replace(assignment, (_, key: string, annotation: string | undefined, value: string) => {
      // Ambiguous text before a second '=' might itself contain credentials.
      if (annotation) return key + mask(annotation) + mask(value);
      if (/^(?:async|await|true|false|null)$/.test(value)) return key + value;
      if (/^["'`]/.test(value)) return key + value[0] + mask(value) + value[0];
      return key + (/^\d+$/.test(value) ? "0" : redacted);
    })
    .replace(/(?:vcp_|vck_|vercel_|npm_|whsec_)[\w-]+/gi, redacted)
    .replace(providerKey, redacted);
  if (contacts === "retain") return credentialsMasked;
  return credentialsMasked
    .replace(/[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/gi, redacted)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, redacted)
    .replace(/\b(?:\d{3}\.\d{3}\.\d{3}|\d{2}\.\d{3}\.\d{3}\/\d{4})-\d{2}\b/g, redacted)
    .replace(/\b(?:\d{4}[ -]){3}\d{4}\b/g, redacted)
    .replace(
      /(?<!\d)\+?(?:\d{1,3}[ -]?)?(?:\(\d{2,3}\)|\d{2,3})[ -]?\d{3,5}[ -]?\d{4}\b/g,
      (value) => (/^\d+$/.test(value) ? "0" : redacted),
    )
    .replace(/\+?\d{10,19}\b/g, "0");
}
