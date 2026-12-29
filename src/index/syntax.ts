import { parse } from "@astrojs/compiler/sync";
import type { Node } from "@astrojs/compiler/types";
import postcss from "postcss";
import ts from "ts-parser";

export type Emit = (
  kind: string,
  symbol: string,
  text: string,
  start: number,
  entityEnd?: number,
) => void;
type Dependency = (specifier: string) => void;

function testTitle(call: ts.CallExpression) {
  const title = call.arguments[0];
  if (!title || !ts.isStringLiteralLike(title)) return;
  let callee = call.expression;
  if (
    ts.isCallExpression(callee) &&
    ts.isPropertyAccessExpression(callee.expression) &&
    callee.expression.name.text === "each"
  )
    callee = callee.expression.expression;
  if (
    ts.isPropertyAccessExpression(callee) &&
    /^(only|skip|todo|concurrent|fails|fixme)$/.test(callee.name.text)
  )
    callee = callee.expression;
  if (ts.isIdentifier(callee) && (callee.text === "test" || callee.text === "it"))
    return title.text;
}

export function script(path: string, source: string, dependency: Dependency, emit?: Emit) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  const tests: { title: string; node: ts.CallExpression }[] = [];
  function visit(node: ts.Node) {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      specifier = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) specifier = node.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      specifier = node.argument.literal;
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require")
      )
        specifier = node.arguments[0];
      else if (emit) {
        const title = testTitle(node);
        if (title) tests.push({ title, node });
      }
    }
    if (specifier && ts.isStringLiteralLike(specifier)) dependency(specifier.text);
    ts.forEachChild(node, visit);
  }
  function add(kind: string, symbol: string, node: ts.Node, end = node.end) {
    const start = node.getStart(file);
    emit?.(
      kind,
      symbol,
      source.slice(start, end),
      file.getLineAndCharacterOfPosition(start).line + 1,
    );
  }
  for (const statement of file.statements) {
    tests.length = 0;
    visit(statement);
    if (!emit) continue;
    if (tests.length) {
      // Do not index a whole describe block again alongside its individual cases.
      for (const [i, { title, node }] of tests.entries()) {
        const next = tests[i + 1]?.node.getStart(file) ?? node.end;
        add("test", title, node, Math.min(next, node.end));
      }
    } else if (ts.isVariableStatement(statement)) {
      const declarations = statement.declarationList.declarations;
      for (const declaration of declarations)
        add(
          "declaration",
          declaration.name.getText(file),
          declarations.length === 1 ? statement : declaration,
        );
    } else if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      add(
        ts.isImportDeclaration(statement) ? "import" : "export",
        statement.moduleSpecifier?.getText(file) ?? "export",
        statement,
      );
    } else if (ts.isDeclarationStatement(statement)) {
      add("declaration", statement.name?.getText(file) ?? "default", statement);
    } else add("statement", ts.isExportAssignment(statement) ? "default" : "statement", statement);
  }
}

export function css(source: string, dependency: Dependency, emit?: Emit) {
  // Never follow sourceMappingURL comments in untrusted CSS.
  const root = postcss.parse(source, { map: false });
  root.walk((node) => {
    if (node.type !== "rule" && node.type !== "atrule") return;
    const isImport = node.type === "atrule" && node.name.toLowerCase() === "import";
    if (isImport) {
      const specifier = /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s)]+))/i.exec(node.params);
      if (specifier) dependency(specifier[1] ?? specifier[2] ?? specifier[3] ?? "");
    }
    const { start, end, input } = node.source ?? {};
    if (!emit || !start || !end || !input) return;
    const symbol = node.type === "rule" ? node.selector : `@${node.name} ${node.params}`;
    // Nested rules get their own chunks. Keep declarations on either side, not the subtree.
    let from = start;
    for (const child of node.nodes ?? []) {
      if (child.type !== "rule" && child.type !== "atrule") continue;
      const nested = child.source;
      if (!nested?.start || !nested.end) continue;
      emit("rule", symbol, input.css.slice(from.offset, nested.start.offset), from.line);
      from = nested.end;
    }
    const text = input.css.slice(from.offset, end.offset);
    if (text.trim() !== "}") emit(isImport ? "import" : "rule", symbol, text, from.line);
  });
}

export function astro(source: string, dependency: Dependency, emit: Emit) {
  const { ast } = parse(source, {});
  // Astro positions are UTF-8 byte offsets, not JavaScript string indices.
  const bytes = Buffer.from(source);
  let cursor = 0;
  let line = 1;
  function visit(node: Node) {
    const block = node.type === "element" && (node.name === "script" || node.name === "style");
    if (node.type !== "frontmatter" && !block) {
      if ("children" in node) for (const child of node.children) visit(child);
      return;
    }
    const { start, end } = node.position ?? {};
    if (!start || !end || start.offset < cursor) return;
    emit("template", "template", bytes.toString("utf8", cursor, start.offset), line);
    const kind = node.type === "frontmatter" ? "frontmatter" : node.name;
    cursor = end.offset;
    // The compiler reports a self-closing tag's end as if it had no attributes.
    if (block && !node.children.length && bytes[cursor - 1] !== 62) {
      const close = bytes.indexOf("/>", cursor - 1);
      if (close >= 0) cursor = close + 2;
    }
    const text = bytes.toString("utf8", start.offset, cursor);
    emit(kind, kind, text, start.line);
    line = start.line + text.split("\n").length - 1;
    if (node.type === "frontmatter") script("frontmatter.ts", node.value, dependency);
    else {
      const src = node.attributes.find(
        (attribute) => attribute.name === "src" && attribute.kind === "quoted",
      );
      if (src) dependency(src.value);
      for (const child of node.children) {
        if (child.type !== "text") continue;
        if (kind === "style") css(child.value, dependency);
        else script("script.ts", child.value, dependency);
      }
    }
  }
  visit(ast);
  emit("template", "template", bytes.toString("utf8", cursor), line);
}
