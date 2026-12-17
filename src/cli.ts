#!/usr/bin/env node
// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// projmap command-line tool. Run `projmap help` for usage.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import * as fmt from "./format.ts";
import { installSkill, setupClaude, setupGit, writeCodexConfig, writeGitAttributes, writeInstructions } from "./setup.ts";
import { describeMerge, mergeFiles } from "./sync.ts";
import { commitOf, findGaps, formatGaps } from "./gaps.ts";
import { findMap, initMap, KINDS, MapStore, SUGGESTED_RELS } from "./store.ts";
import { capture, installHook, interview, reminder, seed } from "./capture.ts";

const HELP = `projmap — a local documentation map for your project, queryable by AI.

Copyright (C) 2026 Stephen Abernethy
GNU AGPL v3 only. Distributed without warranty. See LICENSE for redistribution terms.

Usage:
  projmap setup [claude] [codex] [git]     Once per machine: connect projmap to Claude Code and Codex
                                           (tools pre-approved) and register the git merge driver
                                           (default: all three)
  projmap version                          Print the installed version (also --version)
  projmap doctor                           Check this PC's setup (and the map in this folder)
  projmap init [--no-agents]               Once per project: create the map (.projmap/), .gitattributes,
                                           and AGENTS.md (migrates CLAUDE.md in each project folder)
  projmap new [--no-agents]                Create a map from four guided questions
  projmap hooks git|claude                 Install a project post-commit or Claude Stop hook
  projmap capture                          Record HEAD and link its changed paths
  projmap index                            Index tracked source files with Tree-sitter
  projmap add <kind> <title> [-s summary] [-b body] [-t tags]
  projmap update <id> [-T title] [-s summary] [-b body] [-t tags]
  projmap link <from-id> <rel> <to-id>     e.g.  projmap link comp-1 depends_on comp-2
  projmap unlink <from-id> <rel> <to-id>
  projmap show <id>                        Full node with its links
  projmap search [words...] [-k kind] [-t tag] [-n limit] [--semantic]
  projmap near <id> [-d depth]             Linked nodes, nearest first
  projmap list [kind]
  projmap overview
  projmap gaps                             What the map is missing or has out of date
  projmap export [-o file.md]              The whole map as one Markdown document (default: print it)
  projmap delete <id>
  projmap ui [--port 4177] [--no-open]     Open the map viewer (graph, matrix, list, timeline)
  projmap mcp                              Run the MCP server (Claude Code / Codex start this for you)

Syncing between PCs: commit .projmap/map.jsonl. After git pull the map reloads by itself;
if both PCs changed it, git merges it entry by entry (needs \`projmap setup git\` on each PC).

Options:
  --db <path>   Use this map file instead of searching upward for .projmap/map.db
  -b @file.md   Read the body from a file

Kinds: ${Object.keys(KINDS).join(", ")}
Suggested relationships: ${SUGGESTED_RELS.join(", ")}`;

async function main(argv: string[]): Promise<void> {
  const { values: o, positionals: p } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      summary: { type: "string", short: "s" },
      body: { type: "string", short: "b" },
      tags: { type: "string", short: "t" },
      title: { type: "string", short: "T" },
      kind: { type: "string", short: "k" },
      limit: { type: "string", short: "n" },
      depth: { type: "string", short: "d" },
      out: { type: "string", short: "o" },
      db: { type: "string" },
      "no-agents": { type: "boolean" },
      // Accept legacy flags. --no-claude is now a no-op.
      "no-claude": { type: "boolean" },
      "no-codex": { type: "boolean" },
      port: { type: "string" },
      "no-open": { type: "boolean" },
      version: { type: "boolean" },
      semantic: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...args] = o.version ? ["version"] : p;
  if (!cmd || cmd === "help" || o.help) return console.log(HELP);

  if (cmd === "remind") {
    const response = reminder(JSON.parse(readFileSync(0, "utf8")));
    if (response) console.log(response);
    return;
  }
  if (cmd === "init" || cmd === "new") {
    const dir = process.cwd();
    if (cmd === "new" && findMap()) throw new Error("A map already exists here or above. Use projmap init to refresh it.");
    const answers = cmd === "new" ? await interview() : undefined;
    const path = initMap(dir);
    if (answers) {
      const store = MapStore.open(path);
      try { seed(store, answers); } finally { store.close(); }
    }
    console.log(`Map ready: ${path}`);
    console.log("  commit .projmap/map.jsonl to git; map.db is a local cache (ignored)");
    const ga = writeGitAttributes(dir);
    if (ga !== "ok") console.log(`.gitattributes ${ga} (git merges the map entry by entry)`);
    if (!o["no-agents"] && !o["no-codex"]) console.log(`AGENTS.md ${writeInstructions(dir)} (shared map instructions)`);
    console.log("If you haven't yet on this machine, run `projmap setup` once so Claude Code, Codex and git can use the map.");
    return;
  }

  if (cmd === "merge-driver") {
    // Called by git (see `projmap setup git`): merge-driver %O %A %B
    if (args.length < 3) throw new Error("Usage: projmap merge-driver <base> <ours> <theirs>  (git runs this for you)");
    const r = mergeFiles(args[0], args[1], args[2]);
    for (const line of describeMerge(r)) console.error(line);
    return;
  }

  if (cmd === "setup") {
    // `projmap setup` = everything; `projmap setup claude|codex|git` = just those.
    const which = args.length ? args.map((a) => a.toLowerCase()) : ["claude", "codex", "git"];
    for (const app of which) {
      if (!["claude", "codex", "git"].includes(app)) throw new Error(`Unknown part "${app}". Use: projmap setup [claude] [codex] [git]`);
    }
    let failed = false;
    if (which.includes("git")) {
      try {
        setupGit();
        console.log("git: projmap merge driver registered in your global git config");
      } catch (e) {
        failed = true;
        console.error(`git: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (which.includes("claude")) {
      try {
        const r = setupClaude();
        console.log("Claude Code: projmap registered for your user (all projects)");
        console.log(`  tools pre-approved in ${r.settings}`);
        console.log(`  /projmap skill installed: ${installSkill("claude")}`);
      } catch (e) {
        failed = true;
        console.error(`Claude Code: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (which.includes("codex")) {
      try {
        const r = writeCodexConfig();
        console.log(`Codex: projmap ${r.result} in ${r.path} (tools pre-approved)`);
        if (r.backup) console.log(`  backup of the old file: ${r.backup}`);
        console.log(`  projmap skill installed: ${installSkill("codex")}`);
      } catch (e) {
        failed = true;
        console.error(`Codex: ${e instanceof Error ? e.message : String(e)}`);
        console.error("  Codex may be partly configured. Fix the problem above, then run: projmap setup codex");
      }
    }
    if (which.includes("claude") || which.includes("codex")) {
      console.log("Restart the apps to pick it up. One registration covers every project that has run `projmap init`.");
    }
    if (failed) process.exitCode = 1;
    return;
  }

  if (cmd === "doctor") {
    import("./doctor.ts")
      .then((m) => m.doctor())
      .then((ok) => { if (!ok) process.exitCode = 1; })
      .catch(fail);
    return;
  }

  if (cmd === "version") {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return console.log(pkg.version);
  }

  if (cmd === "ui") {
    import("./ui.ts")
      .then((m) => m.startUi({ db: o.db, port: o.port ? num(o.port, 4177) : undefined, open: !o["no-open"] }))
      .then(({ url }) => console.log(`projmap viewer: ${url}  (Ctrl+C to stop)`))
      .catch(fail);
    return;
  }

  if (cmd === "mcp") {
    // Imported lazily so normal CLI commands don't load the MCP SDK.
    import("./mcp.ts").then((m) => m.startServer(o.db)).catch(fail);
    return;
  }

  const store = MapStore.open(o.db);
  try {
    const need = (n: number, usage: string) => {
      if (args.length < n) throw new Error(`Usage: projmap ${usage}`);
    };
    switch (cmd) {
      case "index":
        console.log(await (await import("./indexer.ts")).indexCode(store));
        break;
      case "capture":
        console.log(capture(store));
        break;
      case "hooks":
        console.log(installHook(store, args[0]));
        break;
      case "add": {
        need(2, "add <kind> <title> [-s summary] [-b body] [-t tags]");
        const n = store.add(args[0], { title: args.slice(1).join(" "), summary: o.summary, body: readBody(o.body), tags: o.tags });
        console.log(`added ${fmt.ref(n)}`);
        break;
      }
      case "update": {
        need(1, "update <id> [-T title] [-s summary] [-b body] [-t tags]");
        const n = store.update(args[0], { title: o.title, summary: o.summary, body: readBody(o.body), tags: o.tags });
        console.log(`updated ${fmt.ref(n)}`);
        break;
      }
      case "link":
        need(3, "link <from-id> <rel> <to-id>");
        store.link(args[0], args[1], args[2]);
        console.log(`linked ${args[0]} -${args[1]}-> ${args[2]}`);
        break;
      case "unlink":
        need(3, "unlink <from-id> <rel> <to-id>");
        console.log(store.unlink(args[0], args[1], args[2]) ? "unlinked" : "no such link");
        break;
      case "show": {
        need(1, "show <id>");
        const n = store.get(args[0]);
        if (!n) throw new Error(`No node with id "${args[0]}"`);
        console.log(fmt.full(n, store.links(n.id), n.kind === "change" ? commitOf(store, n.id) : undefined));
        break;
      }
      case "search":
        if (!args.length && !o.tags) throw new Error("Usage: projmap search [words...] [-k kind] [-t tag]");
        console.log(fmt.refs(o.semantic
          ? await (await import("./semantic.ts")).semanticSearch(store, args.join(" "), num(o.limit, 10), o.kind, o.tags)
          : store.search(args.join(" "), o.kind, num(o.limit, 10), o.tags)));
        break;
      case "near":
        need(1, "near <id> [-d depth]");
        console.log(fmt.neighbors(store.neighbors(args[0], num(o.depth, 1))));
        break;
      case "list":
        console.log(fmt.refs(store.list(args[0] ?? o.kind, num(o.limit, 200)), "(map is empty)"));
        break;
      case "overview":
        console.log(fmt.overview(store.overview()));
        break;
      case "gaps":
        console.log(formatGaps(findGaps(store)));
        break;
      case "export": {
        const nodes = store.list(undefined, 1_000_000).map((r) => store.get(r.id)!);
        const md = fmt.markdown("Project map", nodes, (id) => store.links(id));
        if (o.out) {
          writeFileSync(o.out, md);
          console.log(`wrote ${o.out} (${nodes.length} nodes)`);
        } else console.log(md);
        break;
      }
      case "delete":
        need(1, "delete <id>");
        store.remove(args[0]);
        console.log(`deleted ${args[0]}`);
        break;
      default:
        throw new Error(`Unknown command "${cmd}". Run \`projmap help\`.`);
    }
  } finally {
    store.close();
  }
}

function readBody(b: string | undefined): string | undefined {
  return b?.startsWith("@") ? readFileSync(b.slice(1), "utf8") : b;
}

function num(s: string | undefined, dflt: number): number {
  if (s === undefined) return dflt;
  const n = Number.parseInt(s, 10);
  if (!Number.isFinite(n) || n < 1) throw new Error(`Expected a positive number, got "${s}"`);
  return n;
}

function fail(e: unknown): never {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

main(process.argv.slice(2)).catch(fail);
