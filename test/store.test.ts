// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import * as fmt from "../src/format.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/mcp.ts";
import { writeCodexConfig } from "../src/setup.ts";
import { startUi } from "../src/ui.ts";
import { findMap, initMap, MapStore, toFtsQuery } from "../src/store.ts";

let dir: string;
let store: MapStore;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "projmap-"));
  store = new MapStore(initMap(dir));
});
after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("add assigns per-kind ids and rejects duplicates", () => {
  const a = store.add("requirement", { title: "Users can reset password", summary: "Email reset link" });
  const b = store.add("requirement", { title: "Users can log in" });
  const c = store.add("decision", { title: "Use SendGrid for email", summary: "Cheaper than SES for our volume", body: "Compared SES, Mailgun..." });
  assert.equal(a.id, "req-1");
  assert.equal(b.id, "req-2");
  assert.equal(c.id, "dec-1");
  assert.throws(() => store.add("requirement", { title: "users can RESET password" }), /already exists: req-1/);
  assert.throws(() => store.add("banana", { title: "x" }), /Unknown kind/);
  assert.throws(() => store.update(b.id, { title: "USERS can reset password" }), /already exists: req-1/);
  assert.equal(store.update(a.id, { title: "users can reset password" }).title, "users can reset password"); // own title, new case: ok
});

test("links, neighbors and cascade delete", () => {
  const auth = store.add("component", { title: "AuthService", summary: "Login and password reset" });
  const email = store.add("component", { title: "EmailService" });
  const file = store.add("file", { title: "src/auth/reset.ts" });
  store.link(auth.id, "implements", "req-1");
  store.link(auth.id, "depends_on", email.id);
  store.link(email.id, "decided_by", "dec-1");
  store.link(auth.id, "lives_in", file.id);
  store.link(auth.id, "lives_in", file.id); // duplicate is ignored

  assert.equal(store.links(auth.id).length, 3);
  const near1 = store.neighbors(file.id, 1).map((n) => n.node.id);
  assert.deepEqual(near1, [auth.id]);
  const near3 = store.neighbors(file.id, 3).map((n) => n.node.id);
  assert.ok(near3.includes("dec-1"), "decision is reachable 3 hops from the file");

  const tmp = store.add("note", { title: "temp" });
  store.link(tmp.id, "relates_to", auth.id);
  store.remove(tmp.id);
  assert.equal(store.links(auth.id).length, 3, "links to a deleted node are removed");
  assert.throws(() => store.link(auth.id, "Bad Rel", email.id), /Bad relationship/);
});

test("search puts exact ids, paths and filenames first, filters before limiting", () => {
  const d = mkdtempSync(join(tmpdir(), "projmap-rank-"));
  const s = new MapStore(initMap(d));
  try {
    for (let i = 0; i < 12; i++) s.add("file", { title: `lib/f${i}.ts`, summary: `file 13 notes ${i}` }); // distractors
    const target = s.add("file", { title: "src/gaps.ts", summary: "gap finder" });
    const dup = s.add("file", { title: "test/gaps.ts", summary: "file tests" });
    s.add("note", { title: "Gap finder notes", summary: "file 13 mention", tags: "x" });
    assert.equal(target.id, "file-13");
    assert.deepEqual(s.search("file-13", undefined, 1).map((h) => h.id), ["file-13"]);
    assert.deepEqual(s.search("FILE-13", undefined, 1).map((h) => h.id), ["file-13"], "mixed case id");
    assert.deepEqual(s.search("src\\gaps.ts", undefined, 1).map((h) => h.id), ["file-13"], "windows separators");
    assert.deepEqual(s.search("gaps.ts").map((h) => h.id).slice(0, 2).sort(), [dup.id, target.id].sort(), "both same-named files first");
    assert.deepEqual(s.search("gap finder", undefined, 1).map((h) => h.id), ["note-1"], "title phrase beats summary");
    assert.deepEqual(s.search("file 13", "note", 1).map((h) => h.id), ["note-1"], "kind filter applied before limit");
    assert.deepEqual(s.search("notes", undefined, 1, "x").map((h) => h.id), ["note-1"], "tag filter applied before limit");
    const all = s.search("file", undefined, 50).map((h) => h.id);
    assert.equal(new Set(all).size, all.length, "no duplicates");
  } finally {
    s.close();
    rmSync(d, { recursive: true, force: true });
  }
});

test("search ranks title hits and survives punctuation", () => {
  const hits = store.search("password reset");
  assert.equal(hits[0].id, "req-1");
  assert.ok(hits.some((h) => h.id === "comp-1"));
  assert.deepEqual(store.search("sendgrid", "decision").map((h) => h.id), ["dec-1"]);
  assert.deepEqual(store.search('"); DROP TABLE nodes; --'), []);
  assert.equal(toFtsQuery("  "), "");
  // search sees updates
  store.update("dec-1", { body: "Also supports webhooks" });
  assert.deepEqual(store.search("webhooks").map((h) => h.id), ["dec-1"]);
  // tag filter: with words, and on its own
  store.update("comp-1", { tags: "security, auth" });
  assert.deepEqual(store.search("password", undefined, 10, "security").map((h) => h.id), ["comp-1"]);
  assert.deepEqual(store.search("", undefined, 10, "AUTH").map((h) => h.id), ["comp-1"]);
  assert.deepEqual(store.search("", undefined, 10, "secur"), [], "whole tags only");
  // markdown export
  const md = fmt.markdown("Map", store.list(undefined, 999).map((r) => store.get(r.id)!), (id) => store.links(id));
  assert.match(md, /^# Map\n/);
  assert.ok(md.indexOf("## Requirements") < md.indexOf("## Components"), "kinds in their usual order");
  assert.match(md, /- implements \[users can reset password\]\(#req-1\)/);
});

test("findMap walks up from a subfolder", () => {
  assert.equal(findMap(join(dir, "a", "b")), join(dir, ".projmap", "map.db"));
});

test("MCP server: tools list and round trip", async () => {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createServer(store.path);
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["map_add", "map_delete", "map_gaps", "map_get", "map_init", "map_link", "map_list", "map_neighbors", "map_overview", "map_search", "map_unlink", "map_update", "map_use"],
  );

  const text = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0].text, isError: !!r.isError };
  };

  const added = await text("map_add", {
    kind: "change",
    title: "Add rate limit to password reset",
    summary: "Max 3 reset emails per hour",
    links: [{ rel: "changes", to: "comp-1" }],
  });
  assert.match(added.text, /^added chg-1 .*\(\+1 links\)/);

  const got = await text("map_get", { id: "comp-1" });
  assert.match(got.text, /<-changes- chg-1/);

  // A bad link rolls back the whole add.
  const bad = await text("map_add", { kind: "change", title: "Broken", summary: "x", links: [{ rel: "changes", to: "comp-999" }] });
  assert.ok(bad.isError);
  assert.equal(store.search("broken").length, 0);

  await client.close();
  await server.close();
});

test("MCP server finds the map from the client's roots (how one global Codex entry serves many projects)", async () => {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createServer(); // no --db: must resolve from roots
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0" }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(dir).href }] }));
  await client.connect(clientT);
  const r = (await client.callTool({ name: "map_search", arguments: { query: "sendgrid" } })) as { content: { text: string }[] };
  assert.match(r.content[0].text, /^dec-1 /);
  await client.close();
  await server.close();
});

test("viewer server: serves page and data, refuses other hosts and writes", async () => {
  const ui = await startUi({ db: store.path, port: 0, open: false });
  try {
    const page = await fetch(ui.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<title>projmap<\/title>/);
    assert.match(html, /data-view="timeline"/);
    const g = (await (await fetch(ui.url + "api/graph")).json()) as { nodes: { id: string; created_at: string }[]; edges: unknown[] };
    assert.ok(g.nodes.every(n => Number.isFinite(Date.parse(n.created_at))));
    const decisions = await (await fetch(ui.url + "api/search?q=sendgrid&kind=decision")).json() as { kind: string }[];
    assert.ok(decisions.length && decisions.every(n => n.kind === "decision"));
    assert.ok(g.nodes.some((n) => n.id === "comp-1"));
    assert.ok(g.edges.length > 0);
    const n = (await (await fetch(ui.url + "api/node?id=comp-1")).json()) as { node: { title: string } };
    assert.equal(n.node.title, "AuthService");
    assert.equal((await fetch(ui.url + "api/graph", { method: "POST" })).status, 405);
    // A page on another site pointing its own hostname at 127.0.0.1 is refused.
    const { request } = await import("node:http");
    const status = await new Promise<number>((ok) =>
      request(ui.url + "api/graph", { headers: { host: "evil.example.com" } }, (r) => ok(r.statusCode ?? 0)).end(),
    );
    assert.equal(status, 403);
  } finally {
    ui.close();
  }
});

test("writeCodexConfig adds, then replaces, its own table and keeps the rest", () => {
  const cfg = join(dir, "codex-config.toml");
  writeFileSync(cfg, `model = "x"\n\n[mcp_servers.other]\ncommand = "a"\n\n[projects.'C:\\x']\ntrust_level = "trusted"\n`);
  assert.equal(writeCodexConfig(cfg).result, "added");
  assert.equal(writeCodexConfig(cfg).result, "updated");
  const text = readFileSync(cfg, "utf8");
  assert.equal(text.match(/\[mcp_servers\.projmap\]/g)?.length, 1);
  assert.match(text, /\[mcp_servers\.other\]\ncommand = "a"/);
  assert.match(text, /trust_level = "trusted"/);
  assert.match(text, /args = \['.*cli\.ts', 'mcp'\]/);
  assert.ok(existsSync(cfg + ".projmap-backup"));
});
