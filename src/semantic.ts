// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { MapStore, NodeRef } from "./store.ts";

export type Embed = (model: string, input: string[]) => Promise<number[][]>;

export const ollama: Embed = async (model, input) => {
  try {
    const response = await fetch("http://127.0.0.1:11434/api/embed", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, input }),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return (await response.json() as { embeddings: number[][] }).embeddings;
  } catch (err) {
    throw new Error("Local Ollama embedding failed. Start Ollama and install " + model + " (" + String(err) + ").");
  }
};

export async function semanticSearch(store: MapStore, query: string, limit: number, kind?: string, tag?: string, embed = ollama): Promise<NodeRef[]> {
  if (!query.trim()) throw new Error("Semantic search requires words.");
  const model = process.env.PROJMAP_EMBED_MODEL || "embeddinggemma";
  const nodes = store.graph().nodes.filter(n => (!kind || n.kind === kind) && (!tag || n.tags.split(" ").includes(tag.toLowerCase())));
  if (!nodes.length) return [];
  const vectors = await import("sqlite-vec");
  // A separate connection keeps extension loading disabled on the normal map connection.
  const db = new DatabaseSync(store.path, { allowExtension: true });
  try {
    vectors.load(db);
    db.enableLoadExtension(false);
    db.exec("CREATE TABLE IF NOT EXISTS embedding_cache(id TEXT PRIMARY KEY, digest TEXT NOT NULL, vector BLOB NOT NULL)");
    const find = db.prepare("SELECT digest, length(vector) AS bytes FROM embedding_cache WHERE id=?");
    const save = db.prepare("INSERT OR REPLACE INTO embedding_cache VALUES (?, ?, vec_f32(?))");
    const vector = (values: number[], size?: number) => {
      if (!Array.isArray(values) || !values.length || (size && values.length !== size) ||
          !values.every(Number.isFinite) || !values.some(v => v !== 0)) throw new Error("Invalid embedding returned by Ollama.");
      return new Float32Array(values);
    };
    const needle = vector((await embed(model, [query]))[0]);
    const pending = [];
    for (const n of nodes) {
      const text = [n.kind, n.title, n.summary, n.tags, store.get(n.id)?.body].join("\n").slice(0, 8000);
      const digest = createHash("sha256").update(JSON.stringify([model, text])).digest("hex");
      const row = find.get(n.id);
      if (row?.digest !== digest || row.bytes !== needle.byteLength) pending.push({ id: n.id, text, digest });
    }
    for (let i = 0; i < pending.length; i += 16) {
      const batch = pending.slice(i, i + 16);
      const data = await embed(model, batch.map(n => n.text));
      if (data.length !== batch.length) throw new Error("Incomplete embeddings returned by Ollama.");
      batch.forEach((n, j) => save.run(n.id, n.digest, vector(data[j], needle.length)));
    }
    db.exec("DELETE FROM embedding_cache WHERE id NOT IN (SELECT id FROM nodes)");
    const distance = db.prepare("SELECT vec_distance_cosine(vector, ?) AS d FROM embedding_cache WHERE id=?");
    return nodes.map(n => ({ n, d: Number(distance.get(needle, n.id)?.d) }))
      .sort((a, b) => a.d - b.d).slice(0, limit).map(r => r.n);
  } finally {
    db.close();
  }
}
