// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

test("Codex and Claude marketplaces share one release, skill and MCP command", () => {
  const root = join(import.meta.dirname, "..");
  const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const pkg = json("package.json");
  assert.equal(pkg.license, "AGPL-3.0-only");
  assert.equal(json("package-lock.json").packages[""].license, pkg.license);
  assert.ok(pkg.files.includes("src/*.ts") && pkg.files.includes("tsconfig.json"));
  const codex = json(".agents/plugins/marketplace.json");
  const claude = json(".claude-plugin/marketplace.json");
  assert.equal(codex.name, "codebase-map");
  assert.equal(claude.name, codex.name);
  const dir = claude.plugins[0].source;
  const license = readFileSync(join(root, "LICENSE"), "utf8");
  assert.match(license, /GNU AFFERO GENERAL PUBLIC LICENSE/);
  assert.equal(readFileSync(join(root, dir, "LICENSE"), "utf8"), license);
  assert.equal(dir, codex.plugins[0].source.path);
  assert.equal(claude.plugins[0].version, pkg.version);
  const manifest = json(join(dir, ".codex-plugin/plugin.json"));
  for (const plugin of [manifest, json(join(dir, ".claude-plugin/plugin.json"))]) {
    assert.equal(plugin.version, pkg.version);
    assert.equal(plugin.license, pkg.license);
    assert.equal(plugin.name, codex.plugins[0].name);
    assert.equal(plugin.name, claude.plugins[0].name);
  }
  const skill = join(dir, manifest.skills, manifest.name, "SKILL.md").replaceAll("\\", "/");
  assert.ok(pkg.files.includes(skill));
  assert.match(readFileSync(join(root, skill), "utf8"), /^name: projmap$/m);
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.deepEqual(json(join(dir, manifest.mcpServers)).mcpServers.projmap, { command: "projmap", args: ["mcp"] });
});

// install-codex.cmd with stub npm and a stub projmap CLI, in folders with spaces.
const win = process.platform === "win32";
const tmp = mkdtempSync(join(tmpdir(), "projmap inst "));
after(() => rmSync(tmp, { recursive: true, force: true }));

function run(codes: { npm?: number; codex?: number; git?: number; doctor?: number }) {
  const dir = mkdtempSync(join(tmp, "kit dir "));
  copyFileSync(join(import.meta.dirname, "..", "install-codex.cmd"), join(dir, "install-codex.cmd"));
  writeFileSync(join(dir, "projmap-0.0.0.tgz"), "");
  const bin = join(dir, "stub bin");
  const prefix = join(dir, "npm prefix");
  mkdirSync(bin);
  mkdirSync(join(prefix, "node_modules", "projmap", "dist"), { recursive: true });
  writeFileSync(join(bin, "npm.cmd"), "@echo off\r\nif \"%1\"==\"prefix\" (echo %STUB_PREFIX%& exit /b 0)\r\nexit /b %STUB_NPM%\r\n");
  writeFileSync(
    join(prefix, "node_modules", "projmap", "dist", "cli.js"),
    "const a = process.argv.slice(2); const k = a[0] === 'setup' ? a[1] : a[0];\n" +
      "console.log('stub ' + a.join(' ')); process.exit(Number(process.env['STUB_' + k.toUpperCase()] || 0));\n",
  );
  const env = {
    ...process.env,
    PATH: `${bin};${process.env.PATH}`,
    STUB_PREFIX: prefix,
    STUB_NPM: String(codes.npm ?? 0),
    STUB_CODEX: String(codes.codex ?? 0),
    STUB_GIT: String(codes.git ?? 0),
    STUB_DOCTOR: String(codes.doctor ?? 0),
  };
  const r = spawnSync("cmd.exe", ["/d", "/c", join(dir, "install-codex.cmd")], { env, encoding: "utf8", input: "\r\n\r\n\r\n" });
  return { code: r.status, out: r.stdout + r.stderr };
}

test("installer: success", { skip: !win && "Windows only" }, () => {
  const r = run({});
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /stub setup codex/);
  assert.match(r.out, /Done\./);
  assert.doesNotMatch(r.out, /Note: the git merge driver/);
});

test("installer: failed npm install changes nothing", { skip: !win && "Windows only" }, () => {
  const r = run({ npm: 1 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Nothing in Codex was changed/);
  assert.doesNotMatch(r.out, /stub setup/);
});

test("installer: failed Codex setup is reported as partial, with a recovery command", { skip: !win && "Windows only" }, () => {
  const r = run({ codex: 1 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Codex setup failed/);
  assert.match(r.out, /setup codex/);
  assert.doesNotMatch(r.out, /Nothing in Codex was changed|Done\./);
});

test("installer: missing Git is optional", { skip: !win && "Windows only" }, () => {
  const r = run({ git: 1 });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Note: the git merge driver was not registered.*setup git/);
  assert.match(r.out, /Done\./);
});

test("installer: failed diagnostics fail the install", { skip: !win && "Windows only" }, () => {
  const r = run({ doctor: 1 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /found problems.*doctor/);
  assert.doesNotMatch(r.out, /Done\./);
});
