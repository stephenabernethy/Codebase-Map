// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// The project map: a small knowledge graph stored in one local SQLite file.
// Nodes are pieces of documentation (requirements, decisions, components, ...),
// edges are named relationships between them. Full-text search via FTS5.

import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { KINDS, type Kind } from "./kinds.ts";
import {
  contentHash, describeMerge, edgeKey, emptyMap, hasConflictMarkers, parse, resolveConflictedText, serialize,
  type EdgeRec, type MapData, type NodeRec,
} from "./sync.ts";

export { KINDS, type Kind };

/** Suggested relationship names. Any lowercase word is allowed. */
export const SUGGESTED_RELS = [
  "implements", // component/file implements requirement
  "depends_on", // component depends on component
  "decided_by", // anything shaped by a decision
  "part_of", // component/file is part of component
  "lives_in", // component lives in file
  "changes", // change touched component/file/requirement
  "supersedes", // decision replaces older decision
  "relates_to", // anything else
];

export interface NodeRef {
  id: string;
  kind: Kind;
  title: string;
  summary: string;
}
export interface MapNode extends NodeRef {
  body: string;
  tags: string;
  created_at: string;
  updated_at: string;
  /** Stable identity for history ('' on nodes made before uids existed). */
  uid: string;
}
export interface Link {
  rel: string;
  dir: "out" | "in";
  node: NodeRef;
}
export interface Neighbor {
  node: NodeRef;
  depth: number;
  /** How it was reached, e.g. "comp-1 -depends_on->" */
  via: string;
}
export interface Overview {
  counts: Record<string, number>;
  edges: number;
  recent: NodeRef[];
}
export interface NodeInput {
  title: string;
  summary?: string;
  body?: string;
  tags?: string;
}

export const MAP_DIR = ".projmap";
export const MAP_FILE = "map.db";
export const MAP_TEXT = "map.jsonl";

/**
 * Walk up from `start` looking for a project map, like git looks for .git. Returns the
 * database path. A folder with only map.jsonl (a fresh clone) counts: the database is
 * built from it on open.
 */
export function findMap(start = process.cwd()): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, MAP_DIR, MAP_FILE);
    if (existsSync(candidate) || existsSync(join(dir, MAP_DIR, MAP_TEXT))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Create the map in `dir` (if missing) and return the database path. If the project already
 * has a .projmap/map.jsonl (e.g. a fresh clone), the database is built from it.
 * Also writes .projmap/.gitignore so only the text copy goes into git.
 */
export function initMap(dir = process.cwd()): string {
  const folder = join(resolve(dir), MAP_DIR);
  mkdirSync(folder, { recursive: true });
  const ignore = join(folder, ".gitignore");
  if (!existsSync(ignore)) {
    writeFileSync(ignore, [
      "# Local cache, rebuilt from map.jsonl. Commit map.jsonl, not this.",
      "map.db", "map.db-journal", "map.db-wal", "map.db-shm", "map.jsonl.*.tmp", "",
    ].join("\n"));
  }
  const path = join(folder, MAP_FILE);
  const store = new MapStore(path);
  if (!existsSync(store.textPath)) store.save();
  store.close();
  return path;
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"; // millisecond precision: merges compare these
const SCHEMA_VERSION = 3;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS nodes (
  pk         INTEGER PRIMARY KEY,
  id         TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL,
  title      TEXT NOT NULL,
  summary    TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL DEFAULT '',
  tags       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_at TEXT NOT NULL DEFAULT (${NOW}),
  uid        TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS nodes_kind_title ON nodes(kind, title COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS edges (
  from_id    TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE ON UPDATE CASCADE,
  rel        TEXT NOT NULL,
  to_id      TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE ON UPDATE CASCADE,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  PRIMARY KEY (from_id, rel, to_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS edges_to ON edges(to_id);

CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  title, summary, body, tags,
  content='nodes', content_rowid='pk', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, title, summary, body, tags)
  VALUES (new.pk, new.title, new.summary, new.body, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, title, summary, body, tags)
  VALUES ('delete', old.pk, old.title, old.summary, old.body, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, title, summary, body, tags)
  VALUES ('delete', old.pk, old.title, old.summary, old.body, old.tags);
  INSERT INTO nodes_fts(rowid, title, summary, body, tags)
  VALUES (new.pk, new.title, new.summary, new.body, new.tags);
END;
`;

const REF_COLS = "n.id, n.kind, n.title, n.summary";
const REL_RE = /^[a-z][a-z0-9_]*$/;

export class MapStore {
  readonly db: DatabaseSync;
  readonly path: string;
  /** The git-friendly text copy next to the database (.projmap/map.jsonl). */
  readonly textPath: string;
  private depth = 0; // open transaction() calls
  private lastSig = ""; // mtime+size of map.jsonl when last checked

  constructor(path: string) {
    this.path = path;
    this.textPath = join(dirname(path), MAP_TEXT);
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON;");
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version > SCHEMA_VERSION) {
      throw new Error(`Map at ${path} was made by a newer projmap (schema ${user_version}). Upgrade projmap.`);
    }
    this.db.exec(SCHEMA);
    const cols = this.db.prepare("PRAGMA table_info(nodes)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "uid")) {
      // Cache from an older projmap: add the column and rebuild from map.jsonl.
      this.db.exec("ALTER TABLE nodes ADD COLUMN uid TEXT NOT NULL DEFAULT ''; DELETE FROM meta WHERE key = 'text_hash';");
    }
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    this.refresh();
  }

  /** Open the map at `path`, or the nearest one above the current folder. */
  static open(path?: string): MapStore {
    const found = path ?? findMap();
    if (!found || !(existsSync(found) || existsSync(join(dirname(found), MAP_TEXT)))) {
      throw new Error("No project map found. Run `projmap init` in the project root first.");
    }
    return new MapStore(found);
  }

  close(): void {
    this.db.close();
  }

  // ---------- sync with map.jsonl ----------

  /**
   * Run `fn` as one change: a single database transaction that also writes map.jsonl before it
   * commits. Nested calls join the outer one. If `fn` or the write throws, the database rolls back,
   * map.jsonl is left as it was, and the original error is rethrown.
   */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.refresh(); // never build on a stale copy (e.g. right after a git pull)
    this.depth++;
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.save(); // map.jsonl is the real copy: write it first, then commit the cache
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      this.lastSig = ""; // re-check map.jsonl on the next read
      throw e;
    } finally {
      this.depth--;
    }
  }

  /**
   * Write map.jsonl from the database (only if its content changed), via a temp file and rename
   * so it is never half-written. Refuses if the file changed since we last read it (another writer,
   * a git pull): the next call reloads it first.
   */
  save(): void {
    const text = serialize(this.exportData());
    const current = existsSync(this.textPath) ? readFileSync(this.textPath, "utf8") : undefined;
    const known = this.getMeta("text_hash");
    if (current !== undefined && contentHash(current) !== contentHash(text)) {
      if (known && contentHash(current) !== known) {
        throw new Error(`${this.textPath} was changed by someone else while saving; nothing was saved. Try again.`);
      }
      this.writeText(text);
    } else if (current === undefined) this.writeText(text);
    this.setMeta("text_hash", contentHash(text));
    this.lastSig = this.textSig();
  }

  /** Atomic write of map.jsonl. */
  protected writeText(text: string): void {
    const tmp = `${this.textPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, text);
      this.replaceText(tmp);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  /** Separate so tests can make the final step fail. */
  protected replaceText(tmp: string): void {
    renameSync(tmp, this.textPath);
  }

  /**
   * If map.jsonl changed since we last saw it (git pull, branch switch, merge, edit by hand),
   * rebuild the database from it. A file git left with conflict markers is merged and rewritten.
   * Cheap when nothing changed: one stat call.
   */
  refresh(): void {
    if (this.depth > 0) return;
    if (!existsSync(this.textPath)) {
      // Older map from before syncing existed: create the text copy.
      if (this.count() > 0) this.save();
      return;
    }
    const sig = this.textSig();
    if (sig === this.lastSig) return;
    let text = readFileSync(this.textPath, "utf8");
    if (hasConflictMarkers(text)) {
      const merged = resolveConflictedText(text);
      text = serialize(merged.data);
      this.writeText(text);
      for (const line of describeMerge(merged)) console.error(line);
      console.error(`projmap: merged git conflict in ${this.textPath}. Run \`git add\` on it to finish the merge.`);
    }
    if (contentHash(text) !== this.getMeta("text_hash")) {
      this.importData(parse(text));
      this.setMeta("text_hash", contentHash(text));
    }
    this.lastSig = this.textSig();
  }

  exportData(): MapData {
    const d = emptyMap();
    for (const n of this.db.prepare("SELECT id, kind, title, summary, body, tags, created_at, updated_at, uid FROM nodes").all() as unknown as NodeRec[]) {
      d.nodes.set(n.id, { ...n });
    }
    for (const r of this.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'next:%'").all() as { key: string; value: string }[]) {
      d.next[r.key.slice(5)] = Number(r.value);
    }
    for (const e of this.db.prepare("SELECT from_id AS 'from', rel, to_id AS 'to', created_at FROM edges").all() as unknown as EdgeRec[]) {
      d.edges.set(edgeKey(e), { ...e });
    }
    return d;
  }

  /** Replace everything in the database with `d`. */
  private importData(d: MapData): void {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM edges; DELETE FROM nodes; DELETE FROM meta WHERE key LIKE 'next:%';");
      const insN = this.db.prepare(
        "INSERT INTO nodes (id, kind, title, summary, body, tags, created_at, updated_at, uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const n of d.nodes.values()) {
        insN.run(n.id, n.kind, n.title, n.summary ?? "", n.body ?? "", n.tags ?? "", n.created_at, n.updated_at, n.uid ?? "");
      }
      for (const [k, v] of Object.entries(d.next)) this.setMeta(`next:${k}`, String(v));
      const insE = this.db.prepare("INSERT OR IGNORE INTO edges (from_id, rel, to_id, created_at) VALUES (?, ?, ?, ?)");
      for (const e of d.edges.values()) {
        if (d.nodes.has(e.from) && d.nodes.has(e.to)) insE.run(e.from, e.rel, e.to, e.created_at);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw new Error(`Could not load ${this.textPath}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private textSig(): string {
    try {
      const s = statSync(this.textPath);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return "";
    }
  }

  private count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as { c: number }).c;
  }

  private getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---------- nodes ----------

  add(kind: string, input: NodeInput): MapNode {
    return this.transaction(() => this.addRaw(kind, input));
  }

  private addRaw(kind: string, input: NodeInput): MapNode {
    const k = checkKind(kind);
    const title = input.title.trim();
    if (!title) throw new Error("title is required");
    const existing = this.db
      .prepare("SELECT id FROM nodes WHERE kind = ? AND title = ? COLLATE NOCASE")
      .get(k, title) as { id: string } | undefined;
    if (existing) throw new Error(`A ${k} titled "${title}" already exists: ${existing.id}`);

    const prefix = KINDS[k];
    const { m } = this.db
      .prepare("SELECT MAX(CAST(substr(id, ?) AS INTEGER)) AS m FROM nodes WHERE kind = ?")
      .get(prefix.length + 2, k) as { m: number | null };
    // Never reuse the id of a deleted node: its history in git belongs to that node.
    const id = `${prefix}-${Math.max(m ?? 0, Number(this.getMeta(`next:${prefix}`) ?? 0)) + 1}`;

    this.db
      .prepare("INSERT INTO nodes (id, kind, title, summary, body, tags, uid) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, k, title, clean(input.summary), clean(input.body), cleanTags(input.tags), randomBytes(6).toString("hex"));
    return this.get(id)!;
  }

  get(id: string): MapNode | undefined {
    return this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(normId(id)) as MapNode | undefined;
  }

  update(id: string, patch: Partial<NodeInput>): MapNode {
    return this.transaction(() => this.updateRaw(id, patch));
  }

  private updateRaw(id: string, patch: Partial<NodeInput>): MapNode {
    const node = this.mustGet(id);
    const sets: string[] = [];
    const vals: string[] = [];
    if (patch.title !== undefined) {
      if (!patch.title.trim()) throw new Error("title cannot be empty");
      const clash = this.db
        .prepare("SELECT id FROM nodes WHERE kind = ? AND title = ? COLLATE NOCASE AND id != ?")
        .get(node.kind, patch.title.trim(), node.id) as { id: string } | undefined;
      if (clash) throw new Error(`A ${node.kind} titled "${patch.title.trim()}" already exists: ${clash.id}`);
      sets.push("title = ?");
      vals.push(patch.title.trim());
    }
    if (patch.summary !== undefined) sets.push("summary = ?"), vals.push(clean(patch.summary));
    if (patch.body !== undefined) sets.push("body = ?"), vals.push(clean(patch.body));
    if (patch.tags !== undefined) sets.push("tags = ?"), vals.push(cleanTags(patch.tags));
    if (sets.length === 0) return node;
    sets.push(`updated_at = ${NOW}`);
    this.db.prepare(`UPDATE nodes SET ${sets.join(", ")} WHERE id = ?`).run(...vals, node.id);
    return this.get(node.id)!;
  }

  /** Delete a node and every link touching it. */
  remove(id: string): void {
    this.transaction(() => {
      const node = this.mustGet(id);
      this.db.prepare("DELETE FROM nodes WHERE id = ?").run(node.id);
      const m = node.id.match(/^(.*)-(\d+)$/);
      if (m && Number(m[2]) > Number(this.getMeta(`next:${m[1]}`) ?? 0)) this.setMeta(`next:${m[1]}`, m[2]);
    });
  }

  list(kind?: string, limit = 50): NodeRef[] {
    if (kind) {
      return this.db
        .prepare(`SELECT ${REF_COLS} FROM nodes n WHERE kind = ? ORDER BY n.pk LIMIT ?`)
        .all(checkKind(kind), limit) as unknown as NodeRef[];
    }
    return this.db
      .prepare(`SELECT ${REF_COLS} FROM nodes n ORDER BY n.kind, n.pk LIMIT ?`)
      .all(limit) as unknown as NodeRef[];
  }

  // ---------- edges ----------

  link(from: string, rel: string, to: string): void {
    this.transaction(() => {
      const a = this.mustGet(from);
      const b = this.mustGet(to);
      const r = rel.trim().toLowerCase();
      if (!REL_RE.test(r)) throw new Error(`Bad relationship "${rel}". Use a lowercase word like: ${SUGGESTED_RELS.join(", ")}`);
      if (a.id === b.id) throw new Error("A node cannot link to itself");
      this.db.prepare("INSERT OR IGNORE INTO edges (from_id, rel, to_id) VALUES (?, ?, ?)").run(a.id, r, b.id);
    });
  }

  unlink(from: string, rel: string, to: string): boolean {
    return this.transaction(() => {
      const res = this.db
        .prepare("DELETE FROM edges WHERE from_id = ? AND rel = ? AND to_id = ?")
        .run(normId(from), rel.trim().toLowerCase(), normId(to));
      return res.changes > 0;
    });
  }

  links(id: string): Link[] {
    const nid = normId(id);
    const out = this.db
      .prepare(`SELECT e.rel, ${REF_COLS} FROM edges e JOIN nodes n ON n.id = e.to_id WHERE e.from_id = ? ORDER BY e.rel, n.pk`)
      .all(nid) as unknown as (NodeRef & { rel: string })[];
    const inc = this.db
      .prepare(`SELECT e.rel, ${REF_COLS} FROM edges e JOIN nodes n ON n.id = e.from_id WHERE e.to_id = ? ORDER BY e.rel, n.pk`)
      .all(nid) as unknown as (NodeRef & { rel: string })[];
    return [
      ...out.map(({ rel, ...node }) => ({ rel, dir: "out" as const, node })),
      ...inc.map(({ rel, ...node }) => ({ rel, dir: "in" as const, node })),
    ];
  }

  /** Everything within `depth` links of `id`, nearest first (both directions). */
  neighbors(id: string, depth = 1, limit = 50): Neighbor[] {
    const start = this.mustGet(id).id;
    const seen = new Set([start]);
    const result: Neighbor[] = [];
    let frontier = [start];
    for (let d = 1; d <= depth && frontier.length && result.length < limit; d++) {
      const next: string[] = [];
      for (const fid of frontier) {
        for (const l of this.links(fid)) {
          if (seen.has(l.node.id)) continue;
          seen.add(l.node.id);
          next.push(l.node.id);
          const via = l.dir === "out" ? `${fid} -${l.rel}->` : `${fid} <-${l.rel}-`;
          result.push({ node: l.node, depth: d, via });
          if (result.length >= limit) break;
        }
        if (result.length >= limit) break;
      }
      frontier = next;
    }
    return result;
  }

  // ---------- search & overview ----------

  /** Ranked full-text search, optionally only one kind and/or one tag. Returns compact refs only (cheap on tokens). */
  search(query: string, kind?: string, limit = 10, tag?: string): NodeRef[] {
    const fts = toFtsQuery(query);
    const t = tag?.trim().toLowerCase();
    if (!fts && !t) return [];
    // Filters go in SQL so they apply before the limit.
    const filt: string[] = [];
    const fp: string[] = [];
    if (kind) filt.push("n.kind = ?"), fp.push(checkKind(kind));
    if (t) filt.push("(' ' || n.tags || ' ') LIKE ?"), fp.push(`% ${t} %`);
    const and = filt.map((f) => ` AND ${f}`).join("");
    if (!fts) {
      // A tag alone (no words) lists in id order.
      return this.db
        .prepare(`SELECT ${REF_COLS} FROM nodes n WHERE 1=1${and} ORDER BY n.kind, n.pk LIMIT ?`)
        .all(...fp, limit) as unknown as NodeRef[];
    }
    type Row = NodeRef & { body: string; tags: string };
    const cols = `${REF_COLS}, n.body, n.tags`;
    // Partial matches, ranked by bm25 (column weights: title, summary, body, tags).
    const rows = this.db
      .prepare(`SELECT ${cols} FROM nodes_fts f JOIN nodes n ON n.pk = f.rowid WHERE nodes_fts MATCH ?${and} ORDER BY bm25(nodes_fts, 10.0, 5.0, 1.0, 3.0)`)
      .all(fts, ...fp) as unknown as Row[];
    // Exact id / path / filename candidates FTS can't find (ids aren't indexed). LIKE is only a prefilter.
    const q = query.trim().replaceAll("\\", "/");
    const esc = q.replace(/[\\%_]/g, (c) => "\\" + c);
    const exact = this.db
      .prepare(`SELECT ${cols} FROM nodes n WHERE (n.id = ? OR replace(n.title, char(92), '/') LIKE ? ESCAPE '\\' OR replace(n.title, char(92), '/') LIKE ? ESCAPE '\\')${and}`)
      .all(q.toLowerCase(), esc, `%/${esc}`, ...fp) as unknown as Row[];
    const qn = q.toLowerCase();
    const words = qn.match(WORD_RE) ?? [];
    const tier = (r: Row): number => {
      const title = r.title.replaceAll("\\", "/").toLowerCase();
      if (r.id === qn || title === qn || title.endsWith("/" + qn)) return 0; // id, full path, filename
      const text = `${title}\n${r.summary}\n${r.body}\n${r.tags}`.replaceAll("\\", "/").toLowerCase();
      if (text.includes(qn)) return 1; // phrase
      const toks = text.match(WORD_RE) ?? [];
      return words.every((w) => toks.some((x) => x.startsWith(w))) ? 1 : 2; // all words (bm25 orders within), else partial
    };
    const seen = new Map<string, { ref: NodeRef; tier: number; i: number }>();
    [...rows, ...exact].forEach((r, i) => {
      if (seen.has(r.id)) return;
      const { id, kind: k, title, summary } = r;
      seen.set(r.id, { ref: { id, kind: k, title, summary }, tier: tier(r), i });
    });
    return [...seen.values()].sort((a, b) => a.tier - b.tier || a.i - b.i).slice(0, limit).map((x) => x.ref);
  }

  /** The whole map in one go (for the viewer): every node (without body) and every edge. */
  graph(): { nodes: (NodeRef & { tags: string; created_at: string; updated_at: string })[]; edges: { from: string; rel: string; to: string }[] } {
    const nodes = this.db
      .prepare(`SELECT ${REF_COLS}, n.tags, n.created_at, n.updated_at FROM nodes n ORDER BY n.kind, n.pk`)
      .all() as unknown as (NodeRef & { tags: string; created_at: string; updated_at: string })[];
    const edges = this.db
      .prepare("SELECT from_id AS 'from', rel, to_id AS 'to' FROM edges ORDER BY from_id, rel, to_id")
      .all() as unknown as { from: string; rel: string; to: string }[];
    return { nodes, edges };
  }

  overview(recent = 5): Overview {
    const rows = this.db.prepare("SELECT kind, COUNT(*) AS c FROM nodes GROUP BY kind").all() as { kind: string; c: number }[];
    const counts: Record<string, number> = {};
    for (const k of Object.keys(KINDS)) counts[k] = 0;
    for (const r of rows) counts[r.kind] = r.c;
    const { c } = this.db.prepare("SELECT COUNT(*) AS c FROM edges").get() as { c: number };
    const recentRows = this.db
      .prepare(`SELECT ${REF_COLS} FROM nodes n ORDER BY n.updated_at DESC, n.pk DESC LIMIT ?`)
      .all(recent) as unknown as NodeRef[];
    return { counts, edges: c, recent: recentRows };
  }

  private mustGet(id: string): MapNode {
    const n = this.get(id);
    if (!n) throw new Error(`No node with id "${id}"`);
    return n;
  }
}

// ---------- helpers ----------

export function checkKind(kind: string): Kind {
  const k = kind.trim().toLowerCase();
  if (!(k in KINDS)) throw new Error(`Unknown kind "${kind}". Use one of: ${Object.keys(KINDS).join(", ")}`);
  return k as Kind;
}

function normId(id: string): string {
  return id.trim().toLowerCase();
}

function clean(s: string | undefined): string {
  return (s ?? "").trim();
}

function cleanTags(s: string | undefined): string {
  return (s ?? "")
    .split(/[,\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .join(" ");
}

/** Turn free text into a safe FTS5 query: each word becomes a quoted prefix term, OR-ed. */
const WORD_RE = /[\p{L}\p{N}_]+/gu;

export function toFtsQuery(q: string): string {
  const words = q.toLowerCase().match(WORD_RE) ?? [];
  return words.map((w) => `"${w}"*`).join(" OR ");
}
