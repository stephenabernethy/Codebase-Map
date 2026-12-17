// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// What the map is missing or has out of date, compared with the project on disk and in git.
// Used by `map_gaps` / `projmap gaps` so the AI can update a map without re-reading the project.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, matchesGlob } from "node:path";
import { MAP_DIR, MAP_TEXT, type MapStore, type NodeRef } from "./store.ts";
import { CONFLICT_MARK } from "./sync.ts";

const SOURCE_EXT = new Set(
  "ts tsx js jsx mjs cjs py cs fs vb go rs java kt kts swift rb php c cc cpp h hpp m mm vue svelte astro html css scss sass less sql sh ps1 psm1 bat cmd lua dart scala ex exs erl clj r jl"
    .split(" ")
    .map((e) => "." + e),
);
const SKIP = /(^|\/)(node_modules|dist|build|out|bin|obj|vendor|\.projmap|\.git|coverage|target)\//;
// Files deliberately left out of the map: one glob per line (e.g. scripts/** or **/*.sql), # for comments.
export const IGNORE_FILE = "ignore";

export interface Gaps {
  root: string;
  inGit: boolean;
  unmappedFiles: string[];
  missingFiles: NodeRef[];
  staleFiles: { node: NodeRef; changed: string }[];
  /** Mapped files with uncommitted (staged or unstaged) edits newer than their entry. */
  pendingFiles: { node: NodeRef; change: string }[];
  /** Nodes linked to a changed or missing file and not updated since: may describe old code. */
  needsReview: { node: NodeRef; file: string }[];
  unimplemented: NodeRef[];
  componentsWithoutFiles: NodeRef[];
  /** Nodes holding a merge conflict block (both PCs changed the same field). */
  conflicts: NodeRef[];
  /** Git checks that failed: the file results above are incomplete. */
  warnings: string[];
}

export function findGaps(store: MapStore): Gaps {
  const root = dirname(dirname(store.path));
  const warnings: string[] = [];
  // Literal pathspecs: file names with spaces, * or : are passed as-is.
  const env = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const gitOk = (what: string, ...args: string[]) => {
    const r = git(...args);
    if (r.status !== 0) warnings.push(`git ${what} failed: ${(r.stderr || r.error?.message || "").trim().split(/\r?\n/)[0]}`);
    return r.status === 0 ? r.stdout : "";
  };
  const inGit = git("rev-parse", "--is-inside-work-tree").stdout?.trim() === "true";
  const { nodes, edges } = store.graph();
  const files = nodes.filter((n) => n.kind === "file");
  const mapped = new Set(files.map((f) => norm(f.title)));
  const paths = files.filter((f) => looksLikePath(f.title));
  const exists = (f: NodeRef) => existsSync(join(root, norm(f.title)));

  const ignorePath = join(root, MAP_DIR, IGNORE_FILE);
  const ignored = existsSync(ignorePath)
    ? readFileSync(ignorePath, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
    : [];
  let unmappedFiles: string[] = [];
  const pending = new Map<string, string>(); // path -> what changed, from git status
  if (inGit) {
    unmappedFiles = gitOk("ls-files", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
      .split("\0")
      .map(norm)
      .filter((p) => p && SOURCE_EXT.has(extname(p).toLowerCase()) && !SKIP.test(p) && !mapped.has(p) && !ignored.some((g) => matchesGlob(p, g)));
    const parts = gitOk("status", "status", "--porcelain=v1", "-z", "--untracked-files=all").split("\0");
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i];
      if (e.length < 4) continue;
      const [x, y] = e;
      const p = e.slice(3);
      if (x === "R" || x === "C") {
        const orig = parts[++i] ?? "";
        if (x === "R") pending.set(orig, `renamed to ${p}`);
        pending.set(p, `${x === "R" ? "renamed" : "copied"} from ${orig}`);
      } else if (x === "?") pending.set(p, "new, not in git yet");
      else if (x !== "!") {
        const what = x === "D" || y === "D" ? "deleted" : x === "A" ? "added" : "modified";
        pending.set(p, `${what}, ${x !== " " && y !== " " ? "staged and unstaged" : x !== " " ? "staged" : "not staged"}`);
      }
    }
  }

  // Uncommitted edits: flagged until the entry is updated after the file's last write (mtime),
  // so reviewing the entry clears it without needing a commit.
  const pendingFiles: Gaps["pendingFiles"] = [];
  const pendingSince = new Map<string, number>();
  for (const f of paths) {
    const change = pending.get(norm(f.title));
    if (!change) continue;
    let since = Infinity; // gone from disk: always needs fixing
    try {
      since = statSync(join(root, norm(f.title))).mtimeMs;
    } catch {}
    if (since !== Infinity && since <= new Date(f.updated_at).getTime() + 1000) continue;
    pendingFiles.push({ node: f, change });
    pendingSince.set(f.id, since);
  }

  const missingFiles = paths.filter((f) => !pendingSince.has(f.id) && !exists(f));

  const staleFiles: Gaps["staleFiles"] = [];
  if (inGit) {
    for (const f of paths) {
      if (pendingSince.has(f.id) || !exists(f)) continue;
      const [hash, last] = gitOk("log", "log", "-1", "--format=%H %cI", "--", norm(f.title)).trim().split(" ");
      if (!last || new Date(last).getTime() <= new Date(f.updated_at).getTime() + 1000) continue;
      // Entry saved before the commit but committed with the code: that commit's map.jsonl diff rewrote its line.
      const mapDiff = gitOk("show", "show", "--format=", hash, "--", `${MAP_DIR}/${MAP_TEXT}`);
      if (mapDiff.includes(`\n+{"node":{"id":"${f.id}",`)) continue;
      staleFiles.push({ node: f, changed: last });
    }
  }

  // Changes are history, and files are already listed above: only flag what describes the code now.
  const needsReview: Gaps["needsReview"] = [];
  const flagged = new Set<string>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const touched = [
    ...staleFiles.map((s) => ({ id: s.node.id, title: s.node.title, since: new Date(s.changed).getTime() })),
    ...pendingFiles.map((p) => ({ id: p.node.id, title: p.node.title, since: pendingSince.get(p.node.id)! })),
    ...missingFiles.map((f) => ({ id: f.id, title: f.title, since: Infinity })),
  ];
  for (const f of touched) {
    for (const e of edges) {
      const other = e.from === f.id ? e.to : e.to === f.id ? e.from : undefined;
      const n = other && byId.get(other);
      if (!n || n.kind === "file" || n.kind === "change" || flagged.has(n.id)) continue;
      if (new Date(n.updated_at).getTime() + 1000 >= f.since) continue;
      flagged.add(n.id);
      needsReview.push({ node: n, file: f.title });
    }
  }

  const has = (pred: (e: { from: string; rel: string; to: string }) => boolean) => edges.some(pred);
  const kindOf = new Map(nodes.map((n) => [n.id, n.kind]));
  const unimplemented = nodes.filter(
    (n) => n.kind === "requirement" && !has((e) => e.to === n.id && e.rel === "implements") && !has((e) => e.from === n.id && e.rel === "implemented_by"),
  );
  const componentsWithoutFiles = nodes.filter(
    (n) =>
      n.kind === "component" &&
      !has((e) => (e.from === n.id && kindOf.get(e.to) === "file") || (e.to === n.id && kindOf.get(e.from) === "file")),
  );

  const conflicts = store.db
    .prepare("SELECT id, kind, title, summary FROM nodes WHERE instr(char(10) || body, char(10) || ?) > 0 ORDER BY kind, pk") // block starts a line
    .all(CONFLICT_MARK) as unknown as NodeRef[];

  return { root, inGit, unmappedFiles, missingFiles, staleFiles, pendingFiles, needsReview, unimplemented, componentsWithoutFiles, conflicts, warnings: [...new Set(warnings)] };
}

export function formatGaps(g: Gaps, max = 40): string {
  const ref = (n: NodeRef) => `${n.id} ${n.title}`;
  const section = (title: string, items: string[]) =>
    items.length ? [`${title} (${items.length}):`, ...items.slice(0, max).map((s) => "  " + s), ...(items.length > max ? [`  … ${items.length - max} more`] : [])] : [];
  const lines = [
    ...section(`Merge conflicts to resolve (body has "${CONFLICT_MARK}": keep one version, delete the block)`, g.conflicts.map(ref)),
    ...section(`Source files not in the map (to leave one out on purpose, add a glob to ${MAP_DIR}/${IGNORE_FILE})`, g.unmappedFiles),
    ...section("File entries whose file no longer exists", g.missingFiles.map(ref)),
    ...section("Files changed since their map entry was updated", g.staleFiles.map((s) => `${ref(s.node)} (changed ${s.changed.slice(0, 10)})`)),
    ...section("Files with uncommitted edits newer than their map entry (update the entry if the edit changes what it says)", g.pendingFiles.map((p) => `${ref(p.node)} (${p.change})`)),
    ...section("Linked to a changed or missing file, not updated since (check they're still true)", g.needsReview.map((r) => `${ref(r.node)} (via ${r.file})`)),
    ...section("Requirements nothing implements", g.unimplemented.map(ref)),
    ...section("Components with no files linked", g.componentsWithoutFiles.map(ref)),
  ];
  if (!g.inGit) lines.push("(not a git repository: file checks skipped)");
  for (const w of g.warnings) lines.push(`(incomplete: ${w})`);
  return lines.length
    ? lines.join("\n")
    : "No gaps found. Checked: source files git knows about, file entries against git history and uncommitted edits, " +
        "links. Not checked: whether summaries are accurate, or files outside git.";
}

function norm(p: string): string {
  return p.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

/** A repo-relative file path (spaces allowed), not a label like "Gap finder" or a path outside the project. */
export function looksLikePath(title: string): boolean {
  const p = norm(title);
  if (!p || /^\/|:|(^|\/)\.\.(\/|$)/.test(p)) return false; // absolute, drive letter, URL or ../
  return p.includes("/") || /\.[\p{L}\p{N}_-]{1,10}$/u.test(p);
}

/**
 * The commit that recorded a change node: the first commit whose map.jsonl added its line.
 * Projects commit the map with the code, so this is the code change too. Undefined if not committed yet.
 * Found by the node's uid, which survives renumbering; legacy nodes without one fall back to the id,
 * marked uncertain when that id was removed and added again in history.
 */
export function commitOf(store: MapStore, id: string): string | undefined {
  const n = store.get(id);
  if (!n) return undefined;
  const root = dirname(dirname(store.path));
  const captured = /^Commit ([0-9a-f]{40,64})$/.exec(n.title);
  if (captured && n.tags.split(" ").includes("git")) return captured[1];
  const needle = n.uid ? `"uid":"${n.uid}"` : `"id":"${n.id}"`;
  const r = spawnSync("git", ["log", "--reverse", "--format=%h %s", `-S${needle}`, "--", `${MAP_DIR}/${MAP_TEXT}`], {
    cwd: root,
    encoding: "utf8",
  });
  const hits = r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  if (!hits.length) return undefined;
  return !n.uid && hits.length > 1 ? `${hits[0]} (uncertain: id ${n.id} was removed and reused in history)` : hits[0];
}
