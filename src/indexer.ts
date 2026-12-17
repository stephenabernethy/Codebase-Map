// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import { createRequire } from "node:module";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, join, sep } from "node:path";
import type { Node as SyntaxNode, Parser as SyntaxParser } from "@vscode/tree-sitter-wasm";
import { git, project } from "./capture.ts";
import type { MapStore } from "./store.ts";

const languages: Record<string, string> = {
  ".ts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript",
  ".cjs": "javascript", ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".cs": "c-sharp",
};
const require = createRequire(import.meta.url);
let ready: Promise<void> | undefined;

function declarations(root: SyntaxNode): string[] {
  const names = new Set<string>();
  function visit(node: SyntaxNode) {
    const name = node.childForFieldName("name");
    if (name && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name.text)) names.add(name.text);
    if (!name && /^(export_statement|decorated_definition|lexical_declaration|variable_declaration|type_declaration|declaration_list|file_scoped_namespace_declaration|namespace_declaration)$/.test(node.type)) {
      for (const child of node.namedChildren) if (child) visit(child);
    }
  }
  for (const child of root.namedChildren) if (child) visit(child);
  return [...names].slice(0, 12);
}

/** Limit indexing to tracked, local source. Never copy source text into map entries. */
export async function indexCode(store: MapStore): Promise<string> {
  const root = realpathSync(project(store));
  const paths = git(root, "ls-files", "-z", "--cached").split("\0");
  const { Parser, Language } = require("@vscode/tree-sitter-wasm") as typeof import("@vscode/tree-sitter-wasm");
  const base = dirname(require.resolve("@vscode/tree-sitter-wasm"));
  await (ready ??= Parser.init());
  const parsers = new Map<string, SyntaxParser>();
  const records = new Map<string, string>();
  let skipped = 0;
  try {
    for (const path of paths) {
      const lang = languages[extname(path).toLowerCase()];
      if (!lang || /(^|\/)(node_modules|dist|build|vendor|\.venv|\.projmap)\//.test(path)) continue;
      const file = join(root, path);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 1024 * 1024 || !realpathSync(file).startsWith(root + sep)) { skipped++; continue; }
      let parser = parsers.get(lang);
      if (!parser) {
        parser = new Parser();
        parsers.set(lang, parser);
        parser.setLanguage(await Language.load(join(base, "tree-sitter-" + lang + ".wasm")));
      }
      const tree = parser.parse(readFileSync(file, "utf8"));
      if (!tree) { skipped++; continue; }
      try {
        const names = declarations(tree.rootNode);
        records.set(path, "[Tree-sitter] " + lang + (names.length ? " declarations: " + names.join(", ") : " source"));
      } finally {
        tree.delete();
      }
    }
  } finally {
    for (const parser of parsers.values()) parser.delete();
  }
  let added = 0;
  store.transaction(() => {
    const { nodes, edges } = store.graph();
    const files = new Map(nodes.filter(n => n.kind === "file").map(n => [n.title.toLowerCase(), n]));
    const components = new Map(nodes.filter(n => n.kind === "component").map(n => [n.title.toLowerCase(), n]));
    const linked = new Set(edges.filter(e => e.rel === "part_of" || e.rel === "lives_in").flatMap(e => [e.from, e.to]));
    for (const [path, summary] of records) {
      const key = path.toLowerCase();
      let file = files.get(key);
      if (!file) {
        file = store.add("file", { title: path, summary, tags: "tree-sitter" });
        files.set(key, file);
        added++;
      } else if (!file.summary || (file.summary.startsWith("[Tree-sitter] ") && file.summary !== summary)) {
        store.update(file.id, { summary });
      }
      if (linked.has(file.id)) continue;
      const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
      const title = "Module " + folder;
      let component = components.get(title.toLowerCase());
      if (!component) {
        component = store.add("component", { title, summary: "Source files in " + folder, tags: "tree-sitter" });
        components.set(title.toLowerCase(), component);
        added++;
      }
      store.link(file.id, "part_of", component.id);
    }
  });
  return "Parsed " + records.size + " source files, added " + added + " nodes, skipped " + skipped + " files.";
}
