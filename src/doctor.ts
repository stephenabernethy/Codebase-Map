// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// `projmap doctor`: checks that this PC is set up, and says how to fix anything that isn't.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./mcp.ts";
import { dirname } from "node:path";
import { claudeSettingsPath, cliPath, codexConfigPath, findClaude, gitMergeDriver, skillStatus } from "./setup.ts";
import { findMap } from "./store.ts";

type Check = { ok: boolean | "skip"; label: string; fix?: string };

export async function doctor(): Promise<boolean> {
  const checks: Check[] = [];
  const add = (ok: Check["ok"], label: string, fix?: string) => checks.push({ ok, label, fix });
  const cli = cliPath();
  const norm = (p: string) => p.replaceAll("\\", "/").toLowerCase();

  // Node
  const major = Number(process.versions.node.split(".")[0]);
  add(major >= 24, `Node.js ${process.versions.node}`, "Install Node.js 24 or newer from https://nodejs.org (LTS).");
  add(true, `projmap installed at ${cli.replace(/\/[^/]+$/, "")}`);

  // Claude Code
  const claude = findClaude();
  if (!claude) {
    add("skip", "Claude Code CLI not found (fine if you only use Codex on this PC)");
  } else {
    const r = spawnSync(claude, ["mcp", "get", "projmap"], { encoding: "utf8" });
    const out = `${r.stdout}${r.stderr}`;
    const registered = r.status === 0 && /projmap/i.test(out);
    add(registered, "Claude Code: projmap server registered", "Run: projmap setup claude");
    if (registered) add(norm(out).includes(norm(cli)), "Claude Code: points at this install", "projmap was moved or reinstalled. Run: projmap setup claude");
    add(fileHas(claudeSettingsPath(), "mcp__projmap"), "Claude Code: projmap tools pre-approved", "Run: projmap setup claude");
    const sk = skillStatus("claude");
    add(sk === "ok", `Claude Code: /projmap skill ${sk === "ok" ? "installed" : sk}`, "Run: projmap setup claude");
  }

  // Codex
  const codexPath = codexConfigPath();
  const codexText = existsSync(codexPath) ? readFileSync(codexPath, "utf8") : "";
  const block = tomlTable(codexText, "mcp_servers.projmap");
  if (!codexText) {
    add("skip", `Codex config not found at ${codexPath} (fine if you only use Claude Code on this PC)`);
  } else {
    add(!!block, "Codex: projmap server registered", "Run: projmap setup codex");
    if (block) {
      add(norm(block).includes(norm(cli)), "Codex: points at this install", "projmap was moved or reinstalled. Run: projmap setup codex");
      add(/default_tools_approval_mode\s*=\s*['"]approve['"]/.test(block), "Codex: projmap tools pre-approved", "Run: projmap setup codex");
      const sk = skillStatus("codex");
      add(sk === "ok", `Codex: projmap skill ${sk === "ok" ? "installed" : sk}`, "Run: projmap setup codex");
    }
  }

  // git (syncing a map between PCs)
  if (spawnSync("git", ["--version"]).error) {
    add("skip", "git not installed (optional: only needed to sync maps between PCs; then run projmap setup git)");
  } else {
    const driver = gitMergeDriver();
    add(!!driver, "git: projmap merge driver registered", "Run: projmap setup git");
    if (driver) add(norm(driver).includes(norm(cli)), "git: merge driver points at this install", "Run: projmap setup git");
  }

  // This folder
  const map = findMap();
  if (!map) {
    add("skip", `No map in ${process.cwd()} (run \`projmap init\` in a project to create one)`);
  } else {
    const project = dirname(dirname(map));
    const inGit = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: project, encoding: "utf8" }).stdout?.trim() === "true";
    if (inGit) {
      const attr = spawnSync("git", ["check-attr", "merge", "--", ".projmap/map.jsonl"], { cwd: project, encoding: "utf8" }).stdout ?? "";
      add(/merge: projmap/.test(attr), "This project: map.jsonl uses the projmap merge driver", "Run `projmap init` in the project root (adds the .gitattributes line)");
      const tracked = spawnSync("git", ["ls-files", "--error-unmatch", ".projmap/map.jsonl"], { cwd: project, encoding: "utf8" }).status === 0;
      add(tracked ? true : "skip", tracked ? "This project: map.jsonl is in git" : "This project: map.jsonl not committed yet (commit it to sync to your other PCs)");
    }
    // Talk to the MCP server the same way the apps do, in-process.
    try {
      const [a, b] = InMemoryTransport.createLinkedPair();
      const server = createServer(map);
      await server.connect(b);
      const client = new Client({ name: "projmap-doctor", version: "0" });
      await client.connect(a);
      const r = (await client.callTool({ name: "map_overview", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
      await client.close();
      await server.close();
      add(!r.isError, `Map ${map}: ${r.content[0].text.split("\n")[0]}`);
    } catch (e) {
      add(false, `Map ${map} could not be read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const c of checks) {
    const mark = c.ok === "skip" ? "-" : c.ok ? "OK " : "XX ";
    console.log(`${mark.padEnd(3)} ${c.label}`);
    if (c.ok === false && c.fix) console.log(`      fix: ${c.fix}`);
  }
  const bad = checks.filter((c) => c.ok === false).length;
  console.log(bad ? `\n${bad} problem${bad > 1 ? "s" : ""} found.` : "\nAll good.");
  return bad === 0;
}

/** The text of one TOML table (and its sub-tables), or undefined if absent. */
function tomlTable(text: string, name: string): string | undefined {
  let inside = false;
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (h) {
      const n = h[1].replace(/["']/g, "");
      inside = n === name || n.startsWith(name + ".");
    }
    if (inside) out.push(line);
  }
  return out.length ? out.join("\n") : undefined;
}

function fileHas(path: string, text: string): boolean {
  try {
    return readFileSync(path, "utf8").includes(text);
  } catch {
    return false;
  }
}
