// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { commitOf, findGaps } from "../src/gaps.ts";
import { setupGit, writeGitAttributes } from "../src/setup.ts";
import { initMap, MapStore } from "../src/store.ts";
import { CONFLICT_MARK, edgeKey, emptyMap, mergeMaps, parse, resolveConflictedText, serialize, type MapData, type NodeRec } from "../src/sync.ts";

const tmp = mkdtempSync(join(tmpdir(), "projmap-sync-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const hasGit = spawnSync("git", ["--version"]).status === 0;

// ---------- merge rules ----------

const T0 = "2026-01-01T00:00:00.000Z", T1 = "2026-01-02T00:00:00.000Z", T2 = "2026-01-03T00:00:00.000Z";
function node(id: string, kind: string, title: string, extra: Partial<NodeRec> = {}): NodeRec {
  return { id, kind, title, summary: "", body: "", tags: "", created_at: T0, updated_at: T0, ...extra };
}
function mapOf(nodes: NodeRec[], edges: [string, string, string][] = []): MapData {
  const d = emptyMap();
  for (const n of nodes) d.nodes.set(n.id, n);
  for (const [from, rel, to] of edges) d.edges.set(edgeKey({ from, rel, to }), { from, rel, to, created_at: T0 });
  return d;
}

test("merge: both PCs created dec-2 for different things -> theirs renumbered, links follow", () => {
  const base = mapOf([node("dec-1", "decision", "Use SQLite"), node("comp-1", "component", "Auth")]);
  const ours = mapOf([...base.nodes.values(), node("dec-2", "decision", "Use SendGrid")], [["comp-1", "decided_by", "dec-2"]]);
  const theirs = mapOf([...base.nodes.values(), node("dec-2", "decision", "Signed cookies")], [["comp-1", "decided_by", "dec-2"]]);
  const r = mergeMaps(base, ours, theirs);
  assert.deepEqual(r.renamed, [["dec-2", "dec-3"]]);
  assert.equal(r.data.nodes.get("dec-2")?.title, "Use SendGrid");
  assert.equal(r.data.nodes.get("dec-3")?.title, "Signed cookies");
  assert.ok(r.data.edges.has("comp-1|decided_by|dec-2"));
  assert.ok(r.data.edges.has("comp-1|decided_by|dec-3"), "their link moved to the new id");
});

test("merge: edits, deletes and same-thing-twice", () => {
  const a = node("req-1", "requirement", "Login");
  const b = node("req-2", "requirement", "Reset password");
  const c = node("req-3", "requirement", "Export PDF");
  const base = mapOf([a, b, c], [["req-1", "relates_to", "req-2"]]);
  const ours = mapOf(
    [{ ...a, summary: "ours", updated_at: T1 }, { ...b, summary: "edited here" , updated_at: T1 }, c, node("dec-1", "decision", "Use SQLite", { updated_at: T1 })],
    [["req-1", "relates_to", "req-2"]],
  );
  const theirs = mapOf(
    [{ ...a, summary: "theirs (newer)", updated_at: T2 }, /* req-2 deleted */ /* req-3 deleted */ node("dec-2", "decision", "use sqlite", { updated_at: T2 })],
    [],
  );
  const r = mergeMaps(base, ours, theirs);
  assert.equal(r.data.nodes.get("req-1")?.summary, "theirs (newer)", "both edited: newer wins");
  assert.equal(r.data.nodes.get("req-2")?.summary, "edited here", "deleted there but edited here: kept");
  assert.ok(!r.data.nodes.has("req-3"), "deleted there, untouched here: deleted");
  assert.ok(!r.data.edges.has("req-1|relates_to|req-2"), "link deleted there, untouched here: deleted");
  const sqlite = [...r.data.nodes.values()].filter((n) => n.title.toLowerCase() === "use sqlite");
  assert.equal(sqlite.length, 1, "same decision added on both PCs is combined");
  assert.deepEqual(r.combined, [["dec-2", "dec-1"]]);
});

test("merge: independent edits to different fields of one node are both kept, both directions", () => {
  const a = node("req-1", "requirement", "Login", { summary: "old", body: "old body" });
  const base = mapOf([a]);
  const ours = mapOf([{ ...a, summary: "new summary", updated_at: T1 }]);
  const theirs = mapOf([{ ...a, body: "new body", updated_at: T2 }]);
  for (const [x, y] of [[ours, theirs], [theirs, ours]]) {
    const r = mergeMaps(base, x, y);
    const n = r.data.nodes.get("req-1")!;
    assert.equal(n.summary, "new summary");
    assert.equal(n.body, "new body");
    assert.equal(n.updated_at, T2);
    assert.deepEqual(r.conflicts, []);
  }
});

test("merge: the same field changed on both sides keeps both versions, ties included", () => {
  const a = node("req-1", "requirement", "Login", { summary: "old", tags: "a" });
  const base = mapOf([a]);
  for (const tie of [false, true]) {
    const ours = mapOf([{ ...a, summary: "ours", tags: "a b", updated_at: T1 }]);
    const theirs = mapOf([{ ...a, summary: "theirs", tags: "a c", updated_at: tie ? T1 : T2 }]);
    for (const [x, y] of [[ours, theirs], [theirs, ours]]) {
      const r = mergeMaps(base, x, y);
      const n = r.data.nodes.get("req-1")!;
      const both = `${n.summary}\n${n.body}`;
      assert.match(both, /ours/);
      assert.match(both, /theirs/);
      assert.ok(n.body.includes(CONFLICT_MARK), "the other version is visible");
      assert.deepEqual(n.tags.split(" ").sort(), ["a", "b", "c"], "tags are unioned");
      assert.deepEqual(r.conflicts, ["req-1 summary"]);
      if (!tie) assert.equal(n.summary, "theirs", "newer wins the field");
    }
  }
});

test("conflict markers without a common ancestor, and duplicate lines, keep both edits", () => {
  const a = node("req-1", "requirement", "Login");
  const mk = (n: NodeRec) => JSON.stringify({ node: n });
  const text = [
    "<<<<<<< HEAD", mk({ ...a, summary: "ours", updated_at: T1 }), "=======", mk({ ...a, body: "theirs", updated_at: T2 }), ">>>>>>> other",
  ].join("\n");
  const n = resolveConflictedText(text).data.nodes.get("req-1")!;
  assert.match(`${n.summary}\n${n.body}`, /ours/);
  assert.match(n.body, /theirs/);
  const dup = parse([mk({ ...a, summary: "one" }), mk({ ...a, summary: "two", updated_at: T1 })].join("\n")).nodes.get("req-1")!;
  assert.equal(dup.summary, "two");
  assert.match(dup.body, /one/, "earlier duplicate line is not silently dropped");
  const dir = join(tmp, "conflict-gaps");
  mkdirSync(dir);
  const s = new MapStore(initMap(dir));
  s.add("note", { title: "quotes it", body: `mentions "${CONFLICT_MARK}" mid-line` });
  s.add("note", { title: "has one", body: `x\n\n${CONFLICT_MARK} other version of summary ---\ny` });
  assert.deepEqual(findGaps(s).conflicts.map((n) => n.title), ["has one"]);
  s.close();
});

test("deleted ids are never reused, also after a cache rebuild; history follows the record", () => {
  const dir = join(tmp, "ids");
  mkdirSync(dir);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig-ids"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = t\n\temail = t@example.com\n");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, env, encoding: "utf8" });
  let s = new MapStore(initMap(dir));
  const first = s.add("change", { title: "First" });
  if (hasGit) git("init", "-q"), git("add", "-A"), git("commit", "-qm", "one");
  s.remove(first.id);
  if (hasGit) git("commit", "-qam", "two");
  const second = s.add("change", { title: "Second" });
  assert.equal(second.id, "chg-2", "chg-1 is not handed out again");
  if (hasGit) {
    assert.equal(commitOf(s, second.id), undefined, "not committed yet");
    git("add", "-A");
    git("commit", "-qm", "three");
    assert.match(commitOf(s, second.id) ?? "", / three$/);
  }
  s.remove(second.id);
  s.close();
  rmSync(join(dir, ".projmap", "map.db")); // cache rebuilt from map.jsonl (also what a clone does)
  s = new MapStore(join(dir, ".projmap", "map.db"));
  assert.equal(s.add("change", { title: "Third" }).id, "chg-3");
  s.close();
});

test("legacy nodes without a uid: reused id history is reported as uncertain", { skip: !hasGit && "git not installed" }, () => {
  const dir = join(tmp, "legacy");
  mkdirSync(join(dir, ".projmap"), { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig-legacy"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = t\n\temail = t@example.com\n");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, env, encoding: "utf8" });
  const file = join(dir, ".projmap", "map.jsonl");
  const write = (nodes: NodeRec[]) => writeFileSync(file, serialize(mapOf(nodes)));
  git("init", "-q");
  write([node("chg-1", "change", "Old")]);
  git("add", "-A"), git("commit", "-qm", "old");
  write([]);
  git("commit", "-qam", "gone");
  write([node("chg-1", "change", "New", { created_at: T1 })]);
  git("commit", "-qam", "new");
  const s = MapStore.open(join(dir, ".projmap", "map.db"));
  assert.match(commitOf(s, "chg-1") ?? "", /uncertain/);
  s.close();
});

class FlakyStore extends MapStore {
  fail?: "before" | "replace";
  protected override writeText(text: string): void {
    if (this.fail === "before") throw new Error("disk full");
    super.writeText(text);
  }
  protected override replaceText(tmp: string): void {
    if (this.fail === "replace") throw new Error("rename failed");
    super.replaceText(tmp);
  }
}

test("a failed save leaves map.jsonl and the cache unchanged, and keeps the original error", () => {
  const dir = join(tmp, "flaky");
  mkdirSync(dir);
  const path = initMap(dir);
  const s = new FlakyStore(path);
  s.add("component", { title: "A" });
  const before = readFileSync(s.textPath, "utf8");
  for (const [mode, msg] of [["before", /disk full/], ["replace", /rename failed/]] as const) {
    s.fail = mode;
    assert.throws(() => s.add("component", { title: "B" }), msg);
    assert.equal(readFileSync(s.textPath, "utf8"), before, `${mode}: file untouched`);
    assert.deepEqual(s.list().map((n) => n.title), ["A"], `${mode}: no phantom node in the cache`);
    assert.deepEqual(readdirSync(join(dir, ".projmap")).filter((f) => f.endsWith(".tmp")), [], "no temp files left");
  }
  s.fail = undefined;
  s.add("component", { title: "B" }); // retry works
  // Someone else changes map.jsonl in the middle of a change: refuse rather than overwrite it.
  assert.throws(
    () => s.transaction(() => {
      writeFileSync(s.textPath, readFileSync(s.textPath, "utf8") + JSON.stringify({ node: node("note-1", "note", "pulled") }) + "\n");
      s.add("component", { title: "C" });
    }),
    /changed by someone else/,
  );
  s.add("component", { title: "C" });
  s.close();
  const again = new MapStore(path);
  assert.deepEqual(again.list().map((n) => n.title).sort(), ["A", "B", "C", "pulled"]);
  parse(readFileSync(again.textPath, "utf8")); // valid JSONL
  // Two stores on the same map, interleaved: nothing lost.
  const other = new MapStore(path);
  again.add("note", { title: "x" });
  other.add("note", { title: "y" });
  again.add("note", { title: "z" });
  other.close();
  assert.deepEqual(again.list("note").map((n) => n.title).sort(), ["pulled", "x", "y", "z"]);
  again.close();
});

test("text form round-trips and is stable", () => {
  const d = mapOf([node("comp-2", "component", "B"), node("req-1", "requirement", "A", { body: "line 1\nline 2" }), node("comp-10", "component", "C")], [["comp-2", "implements", "req-1"]]);
  const text = serialize(d);
  assert.equal(serialize(parse(text)), text);
  const ids = text.split("\n").slice(1, 4).map((l) => JSON.parse(l).node.id);
  assert.deepEqual(ids, ["req-1", "comp-2", "comp-10"], "kind order, then numeric id order");
  assert.equal(parse(text).nodes.get("req-1")?.body, "line 1\nline 2");
});

// ---------- store <-> map.jsonl ----------

test("every change is written to map.jsonl, and edits to the file are picked up", () => {
  const dir = join(tmp, "auto");
  mkdirSync(dir);
  const store = new MapStore(initMap(dir));
  store.add("component", { title: "Auth" });
  store.link("comp-1", "relates_to", store.add("note", { title: "n" }).id);
  const text = readFileSync(store.textPath, "utf8");
  assert.match(text, /"title":"Auth"/);
  assert.match(text, /"edge":\{"from":"comp-1"/);

  // Someone else (git pull) changes the file: the next read sees it.
  writeFileSync(store.textPath, text.replace('"title":"Auth"', '"title":"AuthService"'));
  store.refresh();
  assert.equal(store.get("comp-1")?.title, "AuthService");
  assert.deepEqual(store.search("authservice").map((n) => n.id), ["comp-1"], "search index rebuilt too");
  store.close();
});

test("a fresh clone with only map.jsonl builds its database on open", () => {
  const a = join(tmp, "clone-src"), b = join(tmp, "clone-dst");
  mkdirSync(a); mkdirSync(join(b, ".projmap"), { recursive: true });
  const s = new MapStore(initMap(a));
  s.add("requirement", { title: "Users can log in" });
  writeFileSync(join(b, ".projmap", "map.jsonl"), readFileSync(s.textPath));
  s.close();
  const opened = MapStore.open(join(b, ".projmap", "map.db"));
  assert.equal(opened.get("req-1")?.title, "Users can log in");
  opened.close();
});

test("a map.jsonl left with git conflict markers is merged on open", () => {
  const dir = join(tmp, "conflict");
  mkdirSync(dir);
  const s = new MapStore(initMap(dir));
  s.add("decision", { title: "Use SQLite" });
  const lines = readFileSync(s.textPath, "utf8").trimEnd().split("\n");
  const mk = (id: string, title: string) => JSON.stringify({ node: node(id, "decision", title) });
  writeFileSync(
    s.textPath,
    [...lines, "<<<<<<< HEAD", mk("dec-2", "Ours"), "=======", mk("dec-2", "Theirs"), ">>>>>>> other"].join("\n") + "\n",
  );
  const origError = console.error;
  console.error = () => {};
  try { s.refresh(); } finally { console.error = origError; }
  assert.equal(s.get("dec-2")?.title, "Ours");
  assert.equal(s.get("dec-3")?.title, "Theirs");
  assert.doesNotMatch(readFileSync(s.textPath, "utf8"), /<<<<<<<|>>>>>>>/);
  s.close();
});

// ---------- the real thing: two PCs, one git repo ----------

test("two clones edit the map, git merges it with the projmap driver", { skip: !hasGit && "git not installed" }, () => {
  // Isolated git config, so the real ~/.gitconfig is never touched.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n");
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try { setupGit(); } finally { process.env.GIT_CONFIG_GLOBAL = saved; }

  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}${r.stdout}`);
    return r.stdout;
  };
  const origin = join(tmp, "origin.git"), home = join(tmp, "home-pc"), work = join(tmp, "work-pc");
  git(tmp, "init", "-q", "--bare", origin);

  // Home PC creates the project and its map.
  git(tmp, "clone", "-q", origin, home);
  const h = new MapStore(initMap(home));
  writeGitAttributes(home);
  h.add("component", { title: "AuthService", summary: "s0", body: "b0" });
  h.add("decision", { title: "Use SQLite" });
  git(home, "add", "-A");
  git(home, "commit", "-qm", "map");
  git(home, "push", "-q", "origin", "HEAD:main");

  // Work PC clones: the map is there without any extra step.
  git(tmp, "clone", "-q", origin, work);
  const w = MapStore.open(join(work, ".projmap", "map.db"));
  assert.equal(w.get("comp-1")?.title, "AuthService");

  // Both PCs add a decision (both get id dec-2) and link it.
  h.link("comp-1", "decided_by", h.add("decision", { title: "Use SendGrid" }).id);
  w.link("comp-1", "decided_by", w.add("decision", { title: "Signed cookies" }).id);
  w.update("dec-1", { summary: "One file, no server" });
  h.update("comp-1", { summary: "home summary" });
  w.update("comp-1", { body: "work body" });
  git(home, "commit", "-qam", "home edits");
  git(home, "push", "-q", "origin", "HEAD:main");
  git(work, "commit", "-qam", "work edits");

  // Work PC pulls: git uses the projmap driver, no conflict.
  git(work, "pull", "-q", "--no-rebase", "origin", "main");
  assert.equal(git(work, "status", "--porcelain").trim(), "", "clean merge, nothing left to resolve");

  w.refresh();
  const titles = w.list("decision").map((n) => `${n.id} ${n.title}`);
  assert.deepEqual(titles, ["dec-1 Use SQLite", "dec-2 Signed cookies", "dec-3 Use SendGrid"]);
  assert.equal(w.get("dec-1")?.summary, "One file, no server");
  assert.deepEqual(w.links("comp-1").map((l) => l.node.id).sort(), ["dec-2", "dec-3"]);
  assert.equal(w.get("comp-1")?.summary, "home summary", "field edits from both PCs kept");
  assert.equal(w.get("comp-1")?.body, "work body");
  // History follows each record through the renumbering.
  assert.match(commitOf(w, "dec-3") ?? "", / home edits$/, "renumbered on merge, still its own commit");
  assert.match(commitOf(w, "dec-2") ?? "", / work edits$/);
  h.close();
  w.close();
});
