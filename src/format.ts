// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// Compact plain-text output, shared by the CLI and the MCP server.
// Plain lines cost far fewer tokens than JSON for the AI to read.

import { KINDS } from "./kinds.ts";
import type { Link, MapNode, Neighbor, NodeRef, Overview } from "./store.ts";

export function ref(n: NodeRef): string {
  return `${n.id} [${n.kind}] ${n.title}${n.summary ? " — " + n.summary : ""}`;
}

export function refs(list: NodeRef[], empty = "(nothing found)"): string {
  return list.length ? list.map(ref).join("\n") : empty;
}

export function full(n: MapNode, links: Link[], commit?: string): string {
  const lines = [`${n.id} [${n.kind}] ${n.title}`];
  if (n.summary) lines.push(`summary: ${n.summary}`);
  if (n.tags) lines.push(`tags: ${n.tags}`);
  if (n.kind === "change") lines.push(`commit: ${commit ?? "(not committed yet)"}`);
  lines.push(`updated: ${n.updated_at}`);
  if (n.body) lines.push("", n.body);
  if (links.length) {
    lines.push("", "links:");
    for (const l of links) {
      const arrow = l.dir === "out" ? `-${l.rel}->` : `<-${l.rel}-`;
      lines.push(`  ${arrow} ${ref(l.node)}`);
    }
  }
  return lines.join("\n");
}

export function neighbors(list: Neighbor[]): string {
  if (!list.length) return "(no linked nodes)";
  return list.map((x) => `${"  ".repeat(x.depth - 1)}${x.via} ${ref(x.node)}`).join("\n");
}

export function overview(o: Overview): string {
  const total = Object.values(o.counts).reduce((a, b) => a + b, 0);
  const counts = Object.entries(o.counts)
    .map(([k, c]) => `${k}: ${c}`)
    .join(", ");
  const lines = [`${total} nodes, ${o.edges} links (${counts})`];
  if (o.recent.length) lines.push("recently updated:", ...o.recent.map((n) => "  " + ref(n)));
  return lines.join("\n");
}

/** The whole map as one readable Markdown document, grouped by kind, for people without the tools. */
export function markdown(title: string, nodes: MapNode[], linksOf: (id: string) => Link[]): string {
  const out = [`# ${title}`, ""];
  const kinds = Object.keys(KINDS).filter((k) => nodes.some((n) => n.kind === k));
  for (const kind of kinds) {
    out.push(`## ${kind[0].toUpperCase()}${kind.slice(1)}s`, "");
    for (const n of nodes.filter((x) => x.kind === kind)) {
      out.push(`### ${n.title} <a id="${n.id}"></a>`, "", `\`${n.id}\`${n.summary ? " — " + n.summary : ""}`, "");
      if (n.tags) out.push(`Tags: ${n.tags}`, "");
      if (n.body) out.push(n.body, "");
      const links = linksOf(n.id).filter((l) => l.dir === "out");
      if (links.length) {
        for (const l of links) out.push(`- ${l.rel.replaceAll("_", " ")} [${l.node.title}](#${l.node.id})`);
        out.push("");
      }
    }
  }
  return out.join("\n");
}
