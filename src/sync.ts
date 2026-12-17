// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// Git-friendly text form of the map (.projmap/map.jsonl) and a 3-way merge for it.
//
// map.jsonl is the copy that goes into git: one JSON object per line, sorted, so diffs are
// readable and most merges are clean. map.db is a local cache rebuilt from it when it changes.
// When the same project is edited on two PCs, `mergeMaps` combines both sides node by node.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { KINDS } from "./kinds.ts";

export interface NodeRec {
  id: string;
  kind: string;
  title: string;
  summary: string;
  body: string;
  tags: string;
  created_at: string;
  updated_at: string;
  /** Stable identity that survives renumbering; ids can be renumbered by merges. Absent on legacy nodes. */
  uid?: string;
}
export interface EdgeRec {
  from: string;
  rel: string;
  to: string;
  created_at: string;
}
export interface MapData {
  nodes: Map<string, NodeRec>;
  edges: Map<string, EdgeRec>; // key: from|rel|to
  /** Highest id number ever deleted, per id prefix, so deleted ids are never handed out again. */
  next: Record<string, number>;
}

export const HEADER = '{"projmap":1,"about":"Project map for projmap. One entry per line. Merged by the projmap git merge driver."}';

export const edgeKey = (e: { from: string; rel: string; to: string }) => `${e.from}|${e.rel}|${e.to}`;

export function emptyMap(): MapData {
  return { nodes: new Map(), edges: new Map(), next: {} };
}

// ---------- text form ----------

const KIND_ORDER = Object.keys(KINDS);
function idOrder(a: string, b: string): number {
  const [pa, na] = splitId(a);
  const [pb, nb] = splitId(b);
  return pa === pb ? na - nb : pa < pb ? -1 : 1;
}
function splitId(id: string): [string, number] {
  const m = id.match(/^(.*)-(\d+)$/);
  return m ? [m[1], Number(m[2])] : [id, 0];
}

/** Stable text: header, nodes (by kind, then id number), then edges (sorted). */
export function serialize(d: MapData): string {
  const nodes = [...d.nodes.values()].sort(
    (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || idOrder(a.id, b.id),
  );
  const edges = [...d.edges.values()].sort((a, b) => idOrder(a.from, b.from) || a.rel.localeCompare(b.rel) || idOrder(a.to, b.to));
  const lines = [HEADER];
  const next = Object.fromEntries(Object.entries(d.next).filter(([, v]) => v > 0).sort(([a], [b]) => a.localeCompare(b)));
  if (Object.keys(next).length) lines.push(JSON.stringify({ next }));
  for (const n of nodes) {
    const { id, kind, title, summary, body, tags, created_at, updated_at, uid } = n;
    lines.push(JSON.stringify({ node: { id, kind, title, summary, body, tags, created_at, updated_at, ...(uid ? { uid } : {}) } }));
  }
  for (const e of edges) lines.push(JSON.stringify({ edge: { from: e.from, rel: e.rel, to: e.to, created_at: e.created_at } }));
  return lines.join("\n") + "\n";
}

export function hasConflictMarkers(text: string): boolean {
  return /^<{7}( |$)/m.test(text);
}

export function parse(text: string): MapData {
  if (hasConflictMarkers(text)) throw new Error("map.jsonl contains git conflict markers");
  const d = emptyMap();
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let obj: { node?: NodeRec; edge?: EdgeRec; next?: Record<string, number>; projmap?: number };
    try {
      obj = JSON.parse(line);
    } catch {
      throw new Error(`map.jsonl line ${i + 1} is not valid JSON`);
    }
    if (obj.node) {
      const p = obj.node as Partial<NodeRec> & { id: string };
      const n = { ...p, summary: p.summary ?? "", body: p.body ?? "", tags: p.tags ?? "" } as NodeRec;
      const prev = d.nodes.get(n.id);
      // Same id twice (e.g. both lines kept by a hand merge): keep both sides' edits, never drop one silently.
      d.nodes.set(n.id, prev && !sameNode(prev, n) ? mergeFields(undefined, prev, n, []) : n);
    }
    else if (obj.edge) d.edges.set(edgeKey(obj.edge), obj.edge);
    else if (obj.next) for (const [k, v] of Object.entries(obj.next)) d.next[k] = Math.max(d.next[k] ?? 0, Number(v) || 0);
  });
  return d;
}

/** Hash of the content, ignoring Windows/Unix line-ending differences. */
export function contentHash(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

/**
 * Split a file that git left with conflict markers into ours / base / theirs.
 * Lines outside conflict blocks belong to all three. Without diff3-style base sections,
 * base is just the common lines, which mergeMaps handles (it treats both versions as edits).
 */
export function splitConflicts(text: string): { base: string; ours: string; theirs: string } {
  const base: string[] = [], ours: string[] = [], theirs: string[] = [];
  let state: "common" | "ours" | "base" | "theirs" = "common";
  for (const line of text.split(/\r?\n/)) {
    if (/^<{7}( |$)/.test(line)) { state = "ours"; continue; }
    if (/^\|{7}( |$)/.test(line) && state === "ours") { state = "base"; continue; }
    if (/^={7}$/.test(line) && (state === "ours" || state === "base")) { state = "theirs"; continue; }
    if (/^>{7}( |$)/.test(line) && state === "theirs") { state = "common"; continue; }
    if (state === "common") { base.push(line); ours.push(line); theirs.push(line); }
    else if (state === "ours") ours.push(line);
    else if (state === "base") base.push(line);
    else theirs.push(line);
  }
  return { base: base.join("\n"), ours: ours.join("\n"), theirs: theirs.join("\n") };
}

// ---------- 3-way merge ----------

export interface MergeResult {
  data: MapData;
  /** Their nodes that were given new ids because both sides created the same id. */
  renamed: [string, string][];
  /** Nodes that turned out to be the same entry (same kind + title) and were combined. */
  combined: [string, string][];
  /** "id field" for each field both sides changed differently; the other version is kept in the body. */
  conflicts: string[];
}

/** Start of the block mergeFields adds to a body when both PCs changed the same field differently. */
export const CONFLICT_MARK = "--- projmap merge conflict:";
const FIELDS = ["title", "summary", "body", "tags"] as const;

/**
 * Field-by-field 3-way merge of one node. A field changed on one side only takes that change.
 * Changed differently on both (or no base to compare with): the newer edit wins (tie: ours), and
 * the other version is appended to the body in a conflict block so nothing is lost. Tags are unioned.
 */
export function mergeFields(b: NodeRec | undefined, o: NodeRec, t: NodeRec, conflicts: string[]): NodeRec {
  const win = newer(o, t), lose = win === o ? t : o;
  const out: NodeRec = {
    ...win,
    created_at: o.created_at < t.created_at ? o.created_at : t.created_at,
    ...(o.uid || t.uid ? { uid: o.uid || t.uid } : {}),
  };
  const notes: string[] = [];
  for (const f of FIELDS) {
    const ov = o[f], tv = t[f];
    if (ov === tv) out[f] = ov;
    else if (b && ov === b[f]) out[f] = tv;
    else if (b && tv === b[f]) out[f] = ov;
    else if (f === "tags") out.tags = [...new Set(`${ov} ${tv}`.split(/\s+/).filter(Boolean))].join(" ");
    else {
      out[f] = win[f];
      if (f === "title" && ov.trim().toLowerCase() === tv.trim().toLowerCase()) continue; // case only
      notes.push(`${CONFLICT_MARK} other version of ${f} (edited ${lose.updated_at}) ---\n${lose[f]}\n--- end of conflict: keep one version, then delete this block ---`);
      conflicts.push(`${o.id} ${f}`);
    }
  }
  if (notes.length) out.body = [out.body, ...notes].filter(Boolean).join("\n\n");
  return out;
}

const sameNode = (a: NodeRec, b: NodeRec) =>
  a.kind === b.kind && a.title === b.title && a.summary === b.summary && a.body === b.body && a.tags === b.tags;
const newer = (a: NodeRec, b: NodeRec) => (b.updated_at > a.updated_at ? b : a); // tie: ours
const titleKey = (n: NodeRec) => `${n.kind}|${n.title.trim().toLowerCase()}`;

/**
 * Merge two edited versions of a map that share a common ancestor.
 * - Field by field (see mergeFields): one side's change is taken; both changed the same field:
 *   newer wins and the other version is kept in a conflict block in the body.
 * - Deleted on one side and untouched on the other: deleted. Deleted vs edited: kept.
 * - Both sides created the same id for different things: theirs gets the next free id
 *   (and its links follow). Both created the same thing (same kind + title): combined.
 */
export function mergeMaps(base: MapData, ours: MapData, theirs: MapData): MergeResult {
  const nodes = new Map<string, NodeRec>();
  const collide: NodeRec[] = [];
  const conflicts: string[] = [];
  const nextMax: Record<string, number> = { ...ours.next };
  for (const [k, v] of Object.entries(theirs.next)) nextMax[k] = Math.max(nextMax[k] ?? 0, v);

  for (const id of new Set([...ours.nodes.keys(), ...theirs.nodes.keys()])) {
    const b = base.nodes.get(id), o = ours.nodes.get(id), t = theirs.nodes.get(id);
    if (o && t) {
      if (sameNode(o, t)) nodes.set(id, newer(o, t));
      else if (b && sameNode(o, b)) nodes.set(id, t);
      else if (b && sameNode(t, b)) nodes.set(id, o);
      else if (b || titleKey(o) === titleKey(t)) nodes.set(id, mergeFields(b, o, t, conflicts));
      else { nodes.set(id, o); collide.push(t); }
    } else if (o) {
      if (!(b && sameNode(o, b))) nodes.set(id, o); // otherwise: they deleted it, we didn't touch it
    } else if (t) {
      if (!(b && sameNode(t, b))) nodes.set(id, t);
    }
  }

  // Give colliding nodes from their side fresh ids.
  const renamed = new Map<string, string>();
  const next = new Map<string, number>();
  const nextId = (kind: string) => {
    const prefix = (KINDS as Record<string, string>)[kind] ?? kind;
    let n = next.get(prefix) ?? Math.max(nextMax[prefix] ?? 0, ...[...nodes.keys()].map(splitId).filter(([p]) => p === prefix).map(([, x]) => x));
    n += 1;
    next.set(prefix, n);
    return `${prefix}-${n}`;
  };
  for (const t of collide) {
    const id = nextId(t.kind);
    renamed.set(t.id, id);
    nodes.set(id, { ...t, id });
  }

  // Two different ids for the same thing (same kind + title, e.g. both PCs added "Use SQLite"):
  // keep the lower id, point the other one's links at it.
  const alias = new Map<string, string>();
  const byTitle = new Map<string, NodeRec>();
  for (const n of [...nodes.values()].sort((a, b) => idOrder(a.id, b.id))) {
    const k = titleKey(n);
    const keep = byTitle.get(k);
    if (!keep) { byTitle.set(k, n); continue; }
    nodes.set(keep.id, { ...mergeFields(undefined, keep, n, conflicts), id: keep.id, ...(keep.uid || n.uid ? { uid: keep.uid || n.uid } : {}) });
    byTitle.set(k, nodes.get(keep.id)!);
    nodes.delete(n.id);
    alias.set(n.id, keep.id);
  }

  // Edges: their ids pass through `renamed`; deletions follow the same rule as nodes.
  const mapTheirs = (id: string) => renamed.get(id) ?? id;
  const theirsEdges = new Map<string, EdgeRec>();
  for (const e of theirs.edges.values()) {
    const m = { ...e, from: mapTheirs(e.from), to: mapTheirs(e.to) };
    theirsEdges.set(edgeKey(m), m);
  }
  const edges = new Map<string, EdgeRec>();
  for (const k of new Set([...ours.edges.keys(), ...theirsEdges.keys()])) {
    const o = ours.edges.get(k), t = theirsEdges.get(k);
    if (o && t) edges.set(k, o);
    else if (!base.edges.has(k)) edges.set(k, (o ?? t)!); // added on one side
    // else: in base, removed on one side -> removed
  }
  const finalEdges = new Map<string, EdgeRec>();
  for (const e of edges.values()) {
    const from = alias.get(e.from) ?? e.from, to = alias.get(e.to) ?? e.to;
    if (from === to || !nodes.has(from) || !nodes.has(to)) continue;
    const m = { ...e, from, to };
    finalEdges.set(edgeKey(m), m);
  }

  return { data: { nodes, edges: finalEdges, next: nextMax }, renamed: [...renamed], combined: [...alias], conflicts };
}

/** Repair a map.jsonl that git left with conflict markers. */
export function resolveConflictedText(text: string): MergeResult {
  const s = splitConflicts(text);
  return mergeMaps(parse(s.base), parse(s.ours), parse(s.theirs));
}

/**
 * Git merge driver: merge3 of the three versions git hands us, written back over `oursPath`
 * (git's %O %A %B). Each input may itself be empty (file added on both branches).
 */
export function mergeFiles(basePath: string, oursPath: string, theirsPath: string): MergeResult {
  const load = (p: string) => {
    const text = existsSync(p) ? readFileSync(p, "utf8") : "";
    return hasConflictMarkers(text) ? resolveConflictedText(text).data : parse(text);
  };
  const r = mergeMaps(load(basePath), load(oursPath), load(theirsPath));
  writeFileSync(oursPath, serialize(r.data));
  return r;
}

export function describeMerge(r: MergeResult): string[] {
  return [
    ...r.renamed.map(([a, b]) => `projmap: both sides created ${a}; theirs is now ${b}`),
    ...r.combined.map(([a, b]) => `projmap: ${a} was the same entry as ${b}; combined into ${b}`),
    ...r.conflicts.map((c) => `projmap: both sides changed ${c}; kept the newer, the other is in its body under "${CONFLICT_MARK}"`),
  ];
}
