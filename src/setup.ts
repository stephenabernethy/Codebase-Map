// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// Wires projmap into AI coding tools. Both work the same way:
//  - once per machine: register the MCP server for your user (Claude Code: `claude mcp add
//    --scope user`; Codex: ~/.codex/config.toml) and pre-approve its tools
//  - once per project: the map plus an instructions file (AGENTS.md)
// One registration serves every project: the server finds the map from the folder the app runs in.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const START = "<!-- projmap:start -->";
const END = "<!-- projmap:end -->";

export const AGENTS_BLOCK = `${START}
## Project map (projmap)

This project's documentation lives in a local knowledge map, reached through the \`projmap\` MCP tools.
Use it instead of reading the whole codebase.

**Before changing anything**
1. \`map_search\` the feature or area (returns one-line summaries).
2. \`map_get\` / \`map_neighbors\` on the relevant ids to see linked decisions, components and files.
3. Open only the files the map points to.
4. If the map doesn't cover what you need (no hits, or \`map_gaps\` lists the file as unmapped), look at just the files
   involved, then add what you learned to the map. Stricter rules elsewhere in this file still apply.

**After changing anything**
- Keep secrets and personal data out of the map. Its contents are shared through Git.
- Record it: \`map_add\` kind \`change\`, linked (\`changes\`) to the components/files/requirements it touched.
- New or changed decisions go in as kind \`decision\`, with the *why* in the body. Link old ones with \`supersedes\`.
- New parts of the system go in as \`component\` / \`file\` nodes, linked with \`implements\`, \`depends_on\`, \`part_of\`, \`lives_in\`.
- Keep \`summary\` to one line; put detail in \`body\`.
- \`map_gaps\` compares the map with git; it can't tell whether a summary is still accurate. Files left out on purpose
  go in \`.projmap/ignore\` (one glob per line) so they aren't reported again.
${END}`;

function readInstructions(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink > 1) throw new Error(`Cannot safely migrate linked or non-regular file: ${path}`);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  const markers = text.match(/<!-- projmap:(?:start|end) -->/g);
  if (text.includes("\0") || (markers && markers.join("") !== START + END)) {
    throw new Error(`Check encoding and projmap markers in ${path} before migrating`);
  }
  return text;
}

/** Keep the managed block at the root and migrate custom rules in their own folders. */
export function writeInstructions(projectDir: string): string {
  const skip = new Set([".git", ".projmap", "node_modules", ".venv"]);
  let nested = 0;
  function visit(dir: string): string {
    const entries = readdirSync(dir, { withFileTypes: true });
    const names = entries.map(entry => entry.name);
    const root = dir === projectDir;
    if (!root && names.some(name => name.toLowerCase() === ".git")) return "";
    let status = "";
    if (root || names.some(name => name.toLowerCase() === "claude.md")) {
      status = mergeInstructions(dir, names, root);
      if (!root) nested++;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !skip.has(entry.name.toLowerCase())) visit(join(dir, entry.name));
    }
    return status;
  }
  const status = visit(projectDir);
  return nested ? `${status}. Migrated CLAUDE.md in ${nested} nested folder${nested === 1 ? "" : "s"}` : status;
}

function mergeInstructions(projectDir: string, names: string[], root: boolean): string {
  const agents = names.filter(n => n.toLowerCase() === "agents.md");
  if (agents.length > 1) throw new Error("Multiple AGENTS.md files differ only in case");
  const path = join(projectDir, agents[0] ?? "AGENTS.md");
  const original = agents.length ? readInstructions(path) : "";
  const legacy = names.filter(n => n.toLowerCase() === "claude.md").map(name => {
    const file = join(projectDir, name);
    return { file, text: readInstructions(file) };
  });
  const block = /<!-- projmap:start -->[\s\S]*?<!-- projmap:end -->/;
  let merged = original;
  const normalize = (s: string) => s.replace(/\r\n/g, "\n").replace(/^\uFEFF|^\n+|\n+$/g, "");
  for (const { text } of legacy) {
    for (const part of text.split(block)) {
      const existing = normalize(merged.replace(block, ""));
      let extra = normalize(part);
      if (("\n" + existing + "\n").includes("\n" + extra + "\n")) continue;
      if (existing && extra.startsWith(existing + "\n")) extra = extra.slice(existing.length + 1);
      if (extra.trim()) merged = (merged ? merged.replace(/[\r\n]*$/, "") + "\n\n" : "") + extra + "\n";
    }
  }
  const updated = block.test(merged);
  if (root) {
    const newline = original.includes("\r\n") ? "\r\n" : "\n";
    const instructions = AGENTS_BLOCK.replaceAll("\n", newline);
    merged = updated ? merged.replace(block, () => instructions)
      : (merged ? merged.replace(/[\r\n]*$/, "") + newline.repeat(2) : "") + instructions + newline;
  }
  if (!agents.length || merged !== original) writeFileSync(path, merged, { flag: agents.length ? "w" : "wx" });
  if (legacy.length) {
    if (readInstructions(path) !== merged) throw new Error(`Could not verify ${path}`);
    for (const { file, text } of legacy) {
      if (readInstructions(file) !== text) throw new Error(`File changed during migration: ${file}`);
      unlinkSync(file);
    }
    return "updated (merged and removed CLAUDE.md)";
  }
  return !agents.length ? "created" : updated ? "updated" : "added";
}

/**
 * Absolute path to this install's CLI. Pointing at it directly works on Windows
 * without npx/cmd shims and needs no network access.
 * (cli.ts when running from source, cli.js once built.)
 */
export function cliPath(): string {
  const here = fileURLToPath(import.meta.url);
  return resolve(here, "..", "cli" + extname(here)).replaceAll("\\", "/");
}

// ---------- the /projmap skill ----------

/** The CLI and both marketplace plugins share a single skill. */
export function skillSource(): string {
  return resolve(fileURLToPath(import.meta.url), "..", "..", "plugins", "projmap", "skills", "projmap", "SKILL.md");
}

/** Where each app looks for user-level skills. Both use the same SKILL.md format. */
export function skillTarget(app: "claude" | "codex"): string {
  const home =
    app === "claude"
      ? (process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"))
      : (process.env.CODEX_HOME ?? join(homedir(), ".codex"));
  return join(home, "skills", "projmap", "SKILL.md");
}

/** Install (or refresh) the projmap skill so `/projmap` works in that app. */
export function installSkill(app: "claude" | "codex"): string {
  const target = skillTarget(app);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(skillSource(), target);
  return target;
}

/** Is the installed skill present and the same as this install's copy? */
export function skillStatus(app: "claude" | "codex"): "ok" | "missing" | "outdated" {
  const target = skillTarget(app);
  if (!existsSync(target)) return "missing";
  const norm = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  return norm(target) === norm(skillSource()) ? "ok" : "outdated";
}

/** The Claude Code CLI: on PATH, or the native installer's default location. */
export function findClaude(): string | undefined {
  const r = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["claude"], { encoding: "utf8" });
  const onPath = r.status === 0 ? r.stdout.split(/\r?\n/).find((l) => l.trim()) : undefined;
  if (onPath) return onPath.trim();
  const local = join(homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  return existsSync(local) ? local : undefined;
}

/** Claude Code's user settings: $CLAUDE_CONFIG_DIR/settings.json, default ~/.claude/settings.json. */
export function claudeSettingsPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json");
}

/**
 * Register projmap once for Claude Code at user scope (all projects, no per-project approval),
 * using Claude's own `claude mcp add`, and pre-approve its tools in ~/.claude/settings.json
 * so reading and updating the map never stops for a permission prompt.
 */
export function setupClaude(claude = findClaude()): { settings: string } {
  if (!claude) {
    throw new Error(
      "Claude Code CLI not found. Install it, or run:\n" +
        `  claude mcp add --scope user projmap -- "${process.execPath}" "${cliPath()}" mcp`,
    );
  }
  // Re-running replaces the old entry (e.g. after moving the projmap folder).
  spawnSync(claude, ["mcp", "remove", "--scope", "user", "projmap"], { encoding: "utf8" });
  const r = spawnSync(claude, ["mcp", "add", "--scope", "user", "projmap", "--", process.execPath, cliPath(), "mcp"], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`claude mcp add failed: ${(r.stderr || r.stdout || "").trim()}`);

  const path = claudeSettingsPath();
  const s = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  s.permissions ??= {};
  const allow: string[] = Array.isArray(s.permissions.allow) ? s.permissions.allow : [];
  if (!allow.includes("mcp__projmap")) allow.push("mcp__projmap");
  s.permissions.allow = allow;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(s, null, 2) + "\n");
  return { settings: path };
}

// ---------- git ----------

export const GITATTR_LINE = ".projmap/map.jsonl merge=projmap text eol=lf";

/**
 * Register the projmap merge driver in your global git config (once per PC). Repos opt in
 * through the .gitattributes line `projmap init` writes, so this only affects map.jsonl files.
 */
export function setupGit(): void {
  const q = (s: string) => `"${s.replaceAll("\\", "/")}"`;
  const run = (...args: string[]) => {
    const r = spawnSync("git", ["config", "--global", ...args], { encoding: "utf8" });
    if (r.error) throw new Error("git not found. Install Git for Windows first.");
    if (r.status !== 0) throw new Error(`git config failed: ${(r.stderr || "").trim()}`);
  };
  run("merge.projmap.name", "projmap map merge (combines both sides entry by entry)");
  run("merge.projmap.driver", `${q(process.execPath)} ${q(cliPath())} merge-driver %O %A %B`);
}

/** The merge driver command git has for projmap (global or repo config), if any. */
export function gitMergeDriver(cwd = process.cwd()): string | undefined {
  const r = spawnSync("git", ["config", "--get", "merge.projmap.driver"], { encoding: "utf8", cwd });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/** Make sure the project's .gitattributes routes map.jsonl through the projmap merge driver. */
export function writeGitAttributes(projectDir: string): "created" | "updated" | "ok" {
  const path = join(projectDir, ".gitattributes");
  const text = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  if (text?.split(/\r?\n/).some((l) => l.trim() === GITATTR_LINE)) return "ok";
  const add = `# projmap: merge the map entry by entry when two PCs changed it\n${GITATTR_LINE}\n`;
  writeFileSync(path, text === undefined ? add : text.replace(/\s*$/, "\n\n") + add);
  return text === undefined ? "created" : "updated";
}

/** Codex's user config: $CODEX_HOME/config.toml, default ~/.codex/config.toml. */
export function codexConfigPath(): string {
  return join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
}

/**
 * Register projmap once in Codex's config.toml (shared by the Codex app, CLI and IDE extension).
 * One entry serves every project: the server finds the map from the folder Codex runs in.
 * Replaces an existing [mcp_servers.projmap] entry; leaves everything else untouched.
 * Writes a backup next to the file first.
 */
export function writeCodexConfig(path = codexConfigPath()): { path: string; result: "created" | "updated" | "added"; backup?: string } {
  const toml = (s: string) => `'${s}'`; // TOML literal string: no escaping of backslashes
  const block = [
    "[mcp_servers.projmap]",
    `command = ${toml(process.execPath.replaceAll("\\", "/"))}`,
    `args = [${toml(cliPath())}, 'mcp']`,
    "startup_timeout_sec = 20",
    // projmap's tools only read and write the project map, so let Codex call them
    // without an approval prompt each time (otherwise logging every change asks you).
    "default_tools_approval_mode = 'approve'",
    "",
  ].join("\n");

  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, block);
    return { path, result: "created" };
  }

  const text = readFileSync(path, "utf8");
  const backup = path + ".projmap-backup";
  copyFileSync(path, backup);

  // Drop any existing [mcp_servers.projmap] table and its sub-tables (e.g. [mcp_servers.projmap.env]).
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  let found = false;
  for (const line of lines) {
    const header = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (header) {
      const name = header[1].replace(/["']/g, "");
      skipping = name === "mcp_servers.projmap" || name.startsWith("mcp_servers.projmap.");
      if (skipping) found = true;
    }
    if (!skipping) kept.push(line);
  }
  const body = kept.join("\n").replace(/\s*$/, "\n\n");
  writeFileSync(path, body + block);
  return { path, result: found ? "updated" : "added", backup };
}
