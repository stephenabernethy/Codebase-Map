// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { cliPath } from "./setup.ts";
import { MAP_DIR, MAP_FILE, MAP_TEXT, type MapStore } from "./store.ts";

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function project(store: MapStore): string {
  const root = dirname(dirname(resolve(store.path)));
  if (join(root, MAP_DIR, MAP_FILE) !== resolve(store.path)) throw new Error("Expected a project .projmap/map.db");
  return root;
}

export async function interview(): Promise<string[]> {
  const prompts = ["Project goal", "Technology stack", "Architecture decision and why", "First setup step"];
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  const answers: string[] = [];
  try {
    for (const label of prompts) {
      process.stdout.write(label + ": ");
      const answer = (await lines.next()).value?.trim();
      if (!answer) throw new Error("Every answer is required. No project was created.");
      answers.push(answer);
    }
  } finally {
    input.close();
  }
  return answers;
}

export function seed(store: MapStore, [goal, stack, decision, step]: string[]): void {
  store.transaction(() => {
    const req = store.add("requirement", { title: goal });
    const tech = store.add("component", { title: stack });
    const choice = store.add("decision", { title: decision });
    const setup = store.add("step", { title: step });
    store.link(tech.id, "implements", req.id);
    store.link(tech.id, "decided_by", choice.id);
    store.link(setup.id, "relates_to", tech.id);
  });
}

export function capture(store: MapStore): string {
  const root = project(store);
  const hash = git(root, "rev-parse", "HEAD").trim();
  const paths = git(root, "diff-tree", "--root", "--diff-merges=first-parent", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", hash)
    .split("\0").filter(p => p && p !== MAP_DIR + "/" + MAP_TEXT);
  if (!paths.length) return "No changes outside the map.";
  return store.transaction(() => {
    const title = "Commit " + hash;
    const nodes = store.graph().nodes;
    if (nodes.some(n => n.kind === "change" && n.title === title)) return "Already captured.";
    const files = new Map(nodes.filter(n => n.kind === "file").map(n => [n.title.toLowerCase(), n]));
    const change = store.add("change", { title, summary: "Changed " + paths.length + (paths.length === 1 ? " path" : " paths"), tags: "git" });
    for (const path of new Set(paths)) {
      const key = path.toLowerCase();
      const file = files.get(key) ?? store.add("file", { title: path });
      files.set(key, file);
      store.link(change.id, "changes", file.id);
    }
    return "Recorded " + change.id + ". Review and commit .projmap/map.jsonl separately.";
  });
}

export function installHook(store: MapStore, target: string): string {
  const root = project(store);
  if (target === "git") {
    if (git(root, "rev-parse", "--show-prefix").trim()) throw new Error("Initialize the map at the Git root first.");
    const config = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: root });
    if (config.status !== 1) {
      throw new Error("Custom core.hooksPath configured. Add projmap capture to your post-commit hook manually.");
    }
    const hook = resolve(root, git(root, "rev-parse", "--git-path", "hooks/post-commit").trim());
    const quote = (s: string) => "'" + s.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
    const script = "#!/bin/sh\n# projmap post-commit\n" + quote(process.execPath) + " " + quote(cliPath()) + " capture\n";
    mkdirSync(dirname(hook), { recursive: true });
    if (existsSync(hook)) {
      if (readFileSync(hook, "utf8") === script) return "Git hook already installed.";
      throw new Error("Existing post-commit hook preserved. Add projmap capture to it manually.");
    }
    writeFileSync(hook, script, { flag: "wx", mode: 0o755 });
    return "Installed " + hook;
  }
  if (target !== "claude") throw new Error("Usage: projmap hooks git|claude");
  const folder = join(root, ".claude");
  const path = join(folder, "settings.local.json");
  mkdirSync(folder, { recursive: true });
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!lstatSync(folder).isDirectory() || (stat && (!stat.isFile() || stat.nlink !== 1))) throw new Error("Expected local Claude settings.");
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings) || Array.isArray(settings.hooks)) {
    throw new Error("Invalid Claude settings. Existing file preserved.");
  }
  settings.hooks ??= {};
  const stops = settings.hooks.Stop ??= [];
  const command = "projmap remind";
  if (stops.some((group: { hooks: { command?: string }[] }) => group.hooks.some(h => h.command === command))) {
    return "Claude reminder already installed.";
  }
  stops.push({ hooks: [{ type: "command", command }] });
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: stat ? "w" : "wx" });
  return "Installed Claude Stop reminder in " + path;
}

export function reminder(event: { stop_hook_active?: boolean }): string {
  if (event.stop_hook_active) return "";
  return JSON.stringify({ decision: "block", reason: "Before finishing, check whether this task changed the project. If needed, record new decisions and changes in projmap once. Skip duplicates and omit secrets. If nothing needs recording, finish now." });
}
