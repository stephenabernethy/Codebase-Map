// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { capture, installHook, reminder } from "../src/capture.ts";
import { indexCode } from "../src/indexer.ts";
import { ollama, semanticSearch, type Embed } from "../src/semantic.ts";
import { initMap, MapStore } from "../src/store.ts";
import { commitOf } from "../src/gaps.ts";

const tmp = mkdtempSync(join(tmpdir(), "projmap features "));
after(() => rmSync(tmp, { recursive: true, force: true }));
const cli = join(import.meta.dirname, "../src/cli.ts");
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(tmp, "test.gitconfig") };
writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\nname = Test\nemail = t@example.com\n");
const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

test("guided creation accepts piped answers and links all four nodes", () => {
  const cwd = mkdtempSync(join(tmp, "guide"));
  execFileSync(process.execPath, [cli, "new", "--no-agents"], { cwd, env, input: "Build reports\nNode\nSQLite for offline use\nRun npm ci\n" });
  const store = MapStore.open(join(cwd, ".projmap/map.db"));
  try {
    assert.equal(store.graph().nodes.length, 4);
    assert.equal(store.graph().edges.length, 3);
    assert.equal(store.get("dec-1")?.title, "SQLite for offline use");
    assert.ok(!existsSync(join(cwd, "AGENTS.md")));
  } finally { store.close(); }
});

test("post-commit captures real Git commits once, omits map-only commits and respects existing hooks", () => {
  const dir = mkdtempSync(join(tmp, "git"));
  run(dir, "init", "-q");
  const store = new MapStore(initMap(dir));
  try {
    installHook(store, "git");
    assert.match(installHook(store, "git"), /already/);
    writeFileSync(join(dir, "code file.ts"), "export const a = 1;");
    run(dir, "add", "code file.ts");
    run(dir, "commit", "-qm", "First commit");
    store.refresh();
    assert.equal(store.get("file-1")?.title, "code file.ts");
    assert.equal(store.links("chg-1")[0].node.id, "file-1");
    assert.equal(commitOf(store, "chg-1"), run(dir, "rev-parse", "HEAD"));
    assert.match(capture(store), /Already/);
    run(dir, "add", ".projmap/map.jsonl");
    run(dir, "commit", "-qm", "Share map");
    store.refresh();
    assert.equal(store.list("change").length, 1);
    const path = join(dir, ".git/hooks/post-commit");
    writeFileSync(path, "# custom");
    assert.throws(() => installHook(store, "git"), /preserved/);
    assert.equal(readFileSync(path, "utf8"), "# custom");
  } finally { store.close(); }
});

test("Claude reminder merges settings once and never blocks a second stop", () => {
  const dir = mkdtempSync(join(tmp, "claude"));
  const store = new MapStore(initMap(dir));
  try {
    mkdirSync(join(dir, ".claude"));
    const path = join(dir, ".claude/settings.local.json");
    writeFileSync(path, JSON.stringify({ permissions: { allow: [] } }));
    installHook(store, "claude");
    installHook(store, "claude");
    const settings = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(settings.permissions.allow, []);
    assert.equal(settings.hooks.Stop.length, 1);
    assert.equal(JSON.parse(reminder({})).decision, "block");
    assert.equal(reminder({ stop_hook_active: true }), "");
  } finally { store.close(); }
});

test("Tree-sitter parses tracked TS and Python, preserves manual summaries and repeats safely", async () => {
  const dir = mkdtempSync(join(tmp, "parse"));
  run(dir, "init", "-q");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), "export class Invoice {} // class Ghost {}");
  writeFileSync(join(dir, "src/b.py"), "def total():\n    return 12\n");
  writeFileSync(join(dir, "src/local.ts"), "class Private {}");
  run(dir, "add", "src/a.ts", "src/b.py");
  const store = new MapStore(initMap(dir));
  try {
    await indexCode(store);
    const files = store.list("file");
    assert.equal(files.length, 2);
    assert.equal(store.list("component").length, 1);
    const ts = files.find(n => n.title.endsWith(".ts"))!;
    assert.match(ts.summary, /Invoice/);
    assert.doesNotMatch(ts.summary, /Ghost/);
    assert.ok(files.some(n => n.summary.includes("total")));
    store.update(ts.id, { summary: "Tree-sitter parses reviewed declarations" });
    writeFileSync(join(dir, "src/b.py"), "def subtotal():\n    return 42\n");
    await indexCode(store);
    assert.equal(store.get(ts.id)?.summary, "Tree-sitter parses reviewed declarations");
    assert.ok(store.list("file").some(n => n.summary.includes("subtotal")));
    assert.equal(store.graph().edges.length, 2);
  } finally { store.close(); }
});

test("Ollama adapter posts batched inputs to loopback and reports unavailable models", async t => {
  const mock = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:11434/api/embed");
    assert.equal(options.redirect, "error");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(String(options.body)), { model: "local", input: ["one", "two"] });
    return Response.json({ embeddings: [[1, 0], [0, 1]] });
  });
  assert.deepEqual(await ollama("local", ["one", "two"]), [[1, 0], [0, 1]]);
  mock.mock.mockImplementation(async () => new Response(null, { status: 404 }));
  await assert.rejects(ollama("missing", ["local"]), /install missing.*404/);
});

test("semantic search uses SQLite cosine distance, caches vectors and invalidates edited nodes", async () => {
  const store = new MapStore(initMap(mkdtempSync(join(tmp, "vectors"))));
  const calls: number[] = [];
  const embed: Embed = async (_, input) => {
    calls.push(input.length);
    return input.map(t => /fruit|pear/.test(t) ? [1, 0] : [0, 1]);
  };
  try {
    store.add("note", { title: "car" });
    store.add("decision", { title: "pear", tags: "food" });
    const before = readFileSync(store.textPath, "utf8");
    const search = () => semanticSearch(store, "fruit", 1, undefined, undefined, embed);
    assert.equal((await search())[0].title, "pear");
    await search();
    assert.deepEqual(calls, [1, 2, 1]);
    assert.equal(readFileSync(store.textPath, "utf8"), before);
    store.update("note-1", { title: "train" });
    await search();
    assert.deepEqual(calls, [1, 2, 1, 1, 1]);
    assert.equal((await semanticSearch(store, "car", 1, "decision", "food", embed))[0].title, "pear");
  } finally { store.close(); }
});
