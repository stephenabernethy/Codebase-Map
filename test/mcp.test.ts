// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { commitOf, findGaps, formatGaps } from "../src/gaps.ts";
import { createServer, serverInstructions } from "../src/mcp.ts";
import { AGENTS_BLOCK, installSkill, skillSource, skillStatus, skillTarget, writeInstructions } from "../src/setup.ts";
import { initMap, MapStore } from "../src/store.ts";

const tmp = mkdtempSync(join(tmpdir(), "projmap-mcp-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const hasGit = spawnSync("git", ["--version"]).status === 0;

async function connect(server: ReturnType<typeof createServer>) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0].text, isError: !!r.isError };
  };
  return { client, call, close: async () => { await client.close(); await server.close(); } };
}

test("startup instructions tell the AI whether this folder has a map", () => {
  const empty = join(tmp, "nomap");
  mkdirSync(empty);
  assert.match(serverInstructions(undefined, empty), /no map yet.*map_init/);

  const withMap = join(tmp, "hasmap");
  mkdirSync(withMap);
  const s = new MapStore(initMap(withMap));
  s.add("component", { title: "Auth" });
  s.close();
  const text = serverInstructions(undefined, join(withMap, "sub", "dir")); // found from a subfolder too
  assert.match(text, /This project has a projmap documentation map \(1 nodes/);
  assert.match(text, /map_search/);
});

test("map_init never infers a project from the parent of a custom database folder", async () => {
  const dir = join(tmp, "custom-db");
  mkdirSync(join(dir, "data"), { recursive: true });
  const legacy = join(dir, "CLAUDE.md");
  writeFileSync(legacy, "Unrelated instructions");
  const { call, close } = await connect(createServer(join(dir, "data", "custom.db")));
  try {
    const result = await call("map_init");
    assert.ok(result.isError);
    assert.match(result.text, /requires a .projmap\/map.db path/);
    assert.equal(readFileSync(legacy, "utf8"), "Unrelated instructions");
    assert.ok(!existsSync(join(dir, ".projmap")));
    assert.ok(!existsSync(join(dir, ".gitattributes")));
  } finally {
    await close();
  }
});

test("map_init creates the map and project files from the AI side; tools then work", async () => {
  const dir = join(tmp, "fresh");
  mkdirSync(dir);
  const cwd = process.cwd();
  process.chdir(dir); // the app starts the server in the project folder
  try {
    const { call, close } = await connect(createServer());
    const before = await call("map_overview");
    assert.ok(before.isError);
    assert.match(before.text, /No project map here yet.*map_init/);

    const init = await call("map_init");
    assert.ok(!init.isError, init.text);
    assert.match(init.text, /Map created/);
    const ignored = readFileSync(join(dir, ".projmap", ".gitignore"), "utf8").split(/\r?\n/);
    for (const pattern of ["map.db", "map.db-journal", "map.db-wal", "map.db-shm", "map.jsonl.*.tmp"]) {
      assert.ok(ignored.includes(pattern));
    }
    for (const f of [".projmap/map.jsonl", ".projmap/.gitignore", ".gitattributes", "AGENTS.md"]) {
      assert.ok(existsSync(join(dir, f)), `${f} created`);
    }
    const claude = join(dir, "CLAUDE.md");
    assert.ok(!existsSync(claude));
    writeFileSync(claude, "# Custom instructions");
    assert.match((await call("map_add", { kind: "requirement", title: "Works offline", summary: "x" })).text, /added req-1/);
    assert.match((await call("map_init")).text, /Map already existed.*1 nodes/, "second call keeps the map");
    assert.ok(!existsSync(claude));
    assert.ok(readFileSync(join(dir, "AGENTS.md"), "utf8").includes("# Custom instructions"));
    await close();
  } finally {
    process.chdir(cwd);
  }
});

test("CLI and MCP report the package version", async () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8"));
  const run = spawnSync(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), "--version"], { encoding: "utf8" });
  assert.ifError(run.error);
  assert.equal(run.stdout.trim(), pkg.version);
  const { client, close } = await connect(createServer());
  try {
    assert.equal(client.getServerVersion()?.version, pkg.version);
  } finally {
    await close();
  }
});

test("CLI init skips migration on opt-out and merges shared instructions by default", () => {
  const dir = join(tmp, "init-cli");
  mkdirSync(dir);
  const agents = join(dir, "AGENTS.md");
  const legacy = join(dir, "CLAUDE.md");
  writeFileSync(agents, "Shared\n");
  writeFileSync(legacy, "Shared\nExtra\n");
  for (const flag of ["--no-agents", "--no-codex", ""]) {
    const run = spawnSync(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), "init", ...(flag ? [flag] : [])],
      { cwd: dir, encoding: "utf8" });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(legacy), Boolean(flag));
    assert.equal(readFileSync(agents, "utf8"), flag ? "Shared\n" : "Shared\n\nExtra\n\n" + AGENTS_BLOCK + "\n");
  }
});

test("nested migration preserves folder scope and skips dependencies and separate repositories", () => {
  const dir = join(tmp, "nested-instructions");
  const parent = join(dir, "packages");
  const child = join(parent, "client");
  mkdirSync(child, { recursive: true });
  writeFileSync(join(parent, "AGENTS.md"), "Shared\n");
  writeFileSync(join(parent, "CLAUDE.md"), "Shared\nPackage rules\n");
  writeFileSync(join(child, "claude.md"), AGENTS_BLOCK + "\nClient rules\n");
  const skipped = ["node_modules", ".venv", ".projmap", "other-repo"];
  for (const name of skipped) {
    mkdirSync(join(parent, name));
    writeFileSync(join(parent, name, "CLAUDE.md"), "Unrelated");
  }
  writeFileSync(join(parent, "other-repo", ".git"), "gitdir: elsewhere");
  assert.match(writeInstructions(dir), /2 nested/);
  writeInstructions(dir);
  assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), AGENTS_BLOCK + "\n");
  assert.equal(readFileSync(join(parent, "AGENTS.md"), "utf8"), "Shared\n\nPackage rules\n");
  assert.equal(readFileSync(join(child, "AGENTS.md"), "utf8"), "Client rules\n");
  assert.ok(!existsSync(join(parent, "CLAUDE.md")));
  assert.ok(!existsSync(join(child, "claude.md")));
  for (const name of skipped) {
    assert.equal(readFileSync(join(parent, name, "CLAUDE.md"), "utf8"), "Unrelated");
    assert.ok(!existsSync(join(parent, name, "AGENTS.md")));
  }
});

test("refreshing the project block preserves Windows line endings", () => {
  const dir = join(tmp, "windows-instructions");
  mkdirSync(dir);
  const path = join(dir, "AGENTS.md");
  writeFileSync(path, "Project rules\r\n");
  writeInstructions(dir);
  writeInstructions(dir);
  assert.equal(readFileSync(path, "utf8"), "Project rules\r\n\r\n" + AGENTS_BLOCK.replaceAll("\n", "\r\n") + "\r\n");
});

test("instruction migration keeps custom content once and refreshes only the managed block", () => {
  const dir = join(tmp, "migration");
  mkdirSync(dir);
  const agents = join(dir, "AGENTS.md");
  const legacy = join(dir, "claude.md");
  writeFileSync(agents, "# Shared\n\n" + AGENTS_BLOCK + "\n\nAgent rules\n");
  writeFileSync(legacy, "# Shared\r\n\r\n<!-- projmap:start -->\nold\n<!-- projmap:end -->\n\nClaude rules\n");
  writeInstructions(dir);
  assert.ok(!existsSync(legacy));
  const result = readFileSync(agents, "utf8");
  assert.equal(result.split("# Shared").length, 2);
  assert.equal(result.split(AGENTS_BLOCK).length, 2);
  assert.match(result, /Agent rules\s+Claude rules/);
  writeInstructions(dir);
  assert.equal(readFileSync(agents, "utf8"), result);
});

test("migration handles Claude-only projects and preserves both files on malformed markers", () => {
  const dir = join(tmp, "legacy-only");
  mkdirSync(dir);
  const agents = join(dir, "AGENTS.md");
  const legacy = join(dir, "CLAUDE.md");
  writeFileSync(legacy, "Keep this");
  writeInstructions(dir);
  assert.ok(!existsSync(legacy));
  const result = readFileSync(agents, "utf8");
  assert.equal(result, "Keep this\n\n" + AGENTS_BLOCK + "\n");
  const malformed = "<!-- projmap:start -->\nkeep me";
  writeFileSync(legacy, malformed);
  assert.throws(() => writeInstructions(dir), /markers/);
  assert.equal(readFileSync(legacy, "utf8"), malformed);
  assert.equal(readFileSync(agents, "utf8"), result);
});

test("several open projects: writes need a choice, the other project stays untouched", async () => {
  const [a, b, c] = ["proj-a", "proj-b", "proj-c"].map((n) => join(tmp, "multi", n));
  for (const d of [a, b, c]) mkdirSync(join(d, "sub"), { recursive: true });
  for (const d of [a, b]) new MapStore(initMap(d)).close();
  let roots = [c, b]; // first root has no map
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(st);
  const client = new Client({ name: "t", version: "0" }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0].text, isError: !!r.isError };
  };
  const count = (d: string) => readFileSync(join(d, ".projmap", "map.jsonl"), "utf8").split("\n").filter((l) => l.startsWith('{"node"')).length;

  assert.match((await call("map_add", { kind: "note", title: "to b", summary: "x" })).text, /added/, "only one root has a map");
  assert.match((await call("map_overview")).text, new RegExp(`project: ${b.replaceAll("\\", "\\\\")}`));
  assert.match((await call("map_init")).text, /Several project folders are open/);

  roots = [a, b];
  assert.ok(!(await call("map_search", { query: "x" })).isError, "reads still work");
  assert.match((await call("map_overview")).text, /also open: .*proj-b/);
  const refused = await call("map_add", { kind: "note", title: "where?", summary: "x" });
  assert.ok(refused.isError);
  assert.match(refused.text, /Several projects .*map_use/);
  assert.match((await call("map_use", { project: join(b, "sub") })).text, /Using the map of .*proj-b/);
  assert.match((await call("map_add", { kind: "note", title: "to b again", summary: "x" })).text, /added/);
  assert.equal(count(a), 0, "project a untouched");
  assert.equal(count(b), 2);
  assert.ok((await call("map_use", { project: c })).isError, "no map there");

  roots = [a, join(a, "sub")]; // root change mid-session; nested folders share one map
  assert.match((await call("map_add", { kind: "note", title: "to a", summary: "x" })).text, /added/);
  assert.equal(count(a), 1, "the choice of b was dropped when b left the roots");
  assert.equal(count(b), 2);

  roots = [c, b];
  assert.match((await call("map_init", { project: c })).text, /Map created/);
  assert.match((await call("map_add", { kind: "note", title: "to c", summary: "x" })).text, /added/);
  assert.equal(count(c), 1, "map_init selects the map it created");
  assert.equal(count(b), 2);
  await client.close();
  await server.close();
});

test("map_gaps finds unmapped, missing and changed files, and matrix gaps", { skip: !hasGit && "git not installed" }, () => {
  const dir = join(tmp, "gaps");
  mkdirSync(join(dir, "src"), { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig-gaps"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = t\n\temail = t@example.com\n");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, env, encoding: "utf8" });
  git("init", "-q");
  for (const f of ["src/a.ts", "src/b.ts", "src/c.ts", "README.md", "package-lock.json"]) writeFileSync(join(dir, f), "x");

  const s = new MapStore(initMap(dir));
  const req = s.add("requirement", { title: "Does things" });
  const lonely = s.add("requirement", { title: "Nobody does this" });
  const comp = s.add("component", { title: "Core" });
  s.add("component", { title: "Empty" });
  s.link(comp.id, "implements", req.id);
  s.link(s.add("file", { title: "src/a.ts" }).id, "part_of", comp.id);
  s.add("file", { title: "src/gone.ts" });
  git("add", "-A");
  git("commit", "-qm", "one");

  const g = findGaps(s);
  assert.deepEqual(g.unmappedFiles.sort(), ["src/b.ts", "src/c.ts"], "README/lockfile/.projmap ignored");
  assert.deepEqual(g.missingFiles.map((n) => n.title), ["src/gone.ts"]);
  assert.deepEqual(g.unimplemented.map((n) => n.id), [lonely.id]);
  assert.deepEqual(g.componentsWithoutFiles.map((n) => n.title), ["Empty"]);
  assert.equal(g.staleFiles.length, 0, "a.ts was committed after its entry, but within the same second");
  assert.deepEqual(g.needsReview.map((r) => r.node.title), [], "the missing file has no links, a.ts is current");

  // Make the map entry older than the file's last commit.
  writeFileSync(join(dir, "src/a.ts"), "changed");
  git("commit", "-qam", "edit a", "--date", "2099-01-01T00:00:00Z");
  spawnSync("git", ["commit", "--amend", "-q", "--no-edit"], { cwd: dir, env: { ...env, GIT_COMMITTER_DATE: "2099-01-01T00:00:00Z" } });
  const g2 = findGaps(s);
  assert.deepEqual(g2.staleFiles.map((x) => x.node.title), ["src/a.ts"]);
  assert.match(formatGaps(g2), /Files changed since their map entry was updated \(1\)/);
  assert.deepEqual(g2.needsReview.map((r) => `${r.node.title} via ${r.file}`), ["Core via src/a.ts"], "files and changes not flagged");
  assert.match(formatGaps(g2), /Linked to a changed or missing file/);

  // Entry updated, then committed together with the code: the commit is newer, but the entry is current.
  const aId = g2.staleFiles[0]!.node.id;
  s.update(aId, { summary: "updated with the code" });
  writeFileSync(join(dir, "src/a.ts"), "changed again");
  spawnSync("git", ["commit", "-qam", "edit a with map"], { cwd: dir, env: { ...env, GIT_COMMITTER_DATE: "2099-02-01T00:00:00Z" } });
  assert.deepEqual(findGaps(s).staleFiles, [], "entry was rewritten in the same commit as the file");

  // A change node's commit is the one that added it to map.jsonl.
  const chg = s.add("change", { title: "Edit a" });
  assert.equal(commitOf(s, chg.id), undefined);
  git("add", "-A");
  git("commit", "-qm", "record edit");
  assert.match(commitOf(s, chg.id) ?? "", /^[0-9a-f]{7,} record edit$/);

  // Files left out on purpose stop being reported.
  writeFileSync(join(dir, ".projmap", "ignore"), "# generated\nsrc/c*.ts\n");
  assert.deepEqual(findGaps(s).unmappedFiles, ["src/b.ts"]);
  s.close();
});

test("map_gaps sees uncommitted edits and paths with spaces", { skip: !hasGit && "git not installed" }, () => {
  const dir = join(tmp, "pending gaps");
  const sub = join(dir, "my dir");
  mkdirSync(sub, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig-pending"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = t\n\temail = t@example.com\n");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, env, encoding: "utf8" });
  git("init", "-q");
  for (const f of ["main.ts", "old name.ts", "del.ts"]) writeFileSync(join(sub, f), `content of ${f}\n`);

  const s = new MapStore(initMap(dir));
  const main = s.add("file", { title: "my dir/main.ts" });
  const comp = s.add("component", { title: "Gap finder" });
  s.link(main.id, "part_of", comp.id);
  s.add("file", { title: "my dir/old name.ts" });
  s.add("file", { title: "my dir\\del.ts" }); // Windows separators
  s.add("file", { title: "my dir/missing file.ts" });
  for (const t of ["Node runtime", "../outside.ts", "C:/elsewhere/x.ts", "https://example.com/a.ts"]) s.add("file", { title: t });
  git("add", "-A");
  git("commit", "-qm", "one");
  assert.deepEqual(findGaps(s).pendingFiles, []);
  assert.deepEqual(findGaps(s).missingFiles.map((n) => n.title), ["my dir/missing file.ts"], "labels and outside paths not checked");

  // Unstaged edit, newer than the entry.
  const later = new Date(Date.now() + 5000);
  writeFileSync(join(sub, "main.ts"), "changed");
  utimesSync(join(sub, "main.ts"), later, later);
  git("mv", "my dir/old name.ts", "my dir/new name.ts");
  git("rm", "-q", "my dir/del.ts");
  writeFileSync(join(sub, "ünï code.ts"), "x");
  let g = findGaps(s);
  const pend = () => Object.fromEntries(g.pendingFiles.map((p) => [p.node.title, p.change]));
  assert.deepEqual(pend(), {
    "my dir/main.ts": "modified, not staged",
    "my dir/old name.ts": "renamed to my dir/new name.ts",
    "my dir\\del.ts": "deleted, staged",
  });
  assert.deepEqual(g.missingFiles.map((n) => n.title), ["my dir/missing file.ts"], "pending deletes/renames not listed twice");
  assert.deepEqual(g.needsReview.map((r) => r.node.title), ["Gap finder"]);
  assert.ok(g.unmappedFiles.includes("my dir/ünï code.ts") && g.unmappedFiles.includes("my dir/new name.ts"), g.unmappedFiles.join());
  assert.match(formatGaps(g), /uncommitted edits.*\n.*main\.ts \(modified, not staged\)/);

  git("add", "my dir/main.ts");
  g = findGaps(s);
  assert.equal(pend()["my dir/main.ts"], "modified, staged", "staged edits seen too");

  // Entry reviewed after the edit: no longer flagged, even though still uncommitted.
  const earlier = new Date(Date.now() - 5000);
  utimesSync(join(sub, "main.ts"), earlier, earlier);
  s.update(main.id, { summary: "reviewed" });
  s.update(comp.id, { summary: "reviewed" });
  g = findGaps(s);
  assert.equal(pend()["my dir/main.ts"], undefined);
  assert.deepEqual(g.needsReview, []);
  assert.deepEqual(g.warnings, []);

  // A failing git check is reported as incomplete coverage, not as "all current".
  const badIndex = join(tmp, "bad-index");
  writeFileSync(badIndex, "not an index");
  process.env.GIT_INDEX_FILE = badIndex;
  try {
    g = findGaps(s);
  } finally {
    delete process.env.GIT_INDEX_FILE;
  }
  assert.ok(g.warnings.length > 0);
  assert.match(formatGaps(g), /\(incomplete: git /);
  s.close();
});

test("instructions: targeted investigation, coverage limits, status never creates a map; user text kept", () => {
  assert.match(AGENTS_BLOCK, /look at just the files\s+involved, then add what you learned/);
  assert.match(AGENTS_BLOCK, /Stricter rules elsewhere in this file still apply/);
  assert.match(AGENTS_BLOCK, /can't tell whether a summary is still accurate/);
  assert.match(AGENTS_BLOCK, /\.projmap\/ignore/);
  assert.match(serverInstructions(undefined, join(tmp, "hasmap")), /look at just the files involved/);
  const skill = readFileSync(skillSource(), "utf8");
  assert.match(skill, /with `status`, say there is no map .* don't create it/);
  assert.match(skill, /map_use/);

  const dir = join(tmp, "instr");
  mkdirSync(dir);
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "# Mine\nNever read secrets/.\n\n<!-- projmap:start -->\nold block\n<!-- projmap:end -->\n\n## Also mine\n");
  assert.equal(writeInstructions(dir), "updated");
  const text = readFileSync(file, "utf8");
  assert.ok(text.startsWith("# Mine\nNever read secrets/.\n\n"));
  assert.ok(text.endsWith("\n\n## Also mine\n"));
  assert.ok(text.includes(AGENTS_BLOCK) && !text.includes("old block"));
});

test("the /projmap skill installs for both apps and doctor can tell if it's current", () => {
  const save = { c: process.env.CLAUDE_CONFIG_DIR, x: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = join(tmp, "claude-home");
  process.env.CODEX_HOME = join(tmp, "codex-home");
  try {
    assert.equal(skillStatus("claude"), "missing");
    installSkill("claude");
    installSkill("codex");
    assert.equal(skillStatus("claude"), "ok");
    assert.equal(skillStatus("codex"), "ok");
    assert.match(readFileSync(skillTarget("codex"), "utf8"), /^---\r?\nname: projmap\r?\n/); // git may check the skill out with CRLF on Windows
    writeFileSync(skillTarget("claude"), "old");
    assert.equal(skillStatus("claude"), "outdated");
    assert.ok(existsSync(skillSource()));
  } finally {
    for (const [k, v] of [["CLAUDE_CONFIG_DIR", save.c], ["CODEX_HOME", save.x]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
