// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// MCP server: exposes the project map to Claude Code (or any MCP client) over stdio.
// Every tool returns short plain text so the AI spends as few tokens as possible.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as fmt from "./format.ts";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { commitOf, findGaps, formatGaps } from "./gaps.ts";
import { writeGitAttributes, writeInstructions } from "./setup.ts";
import { findMap, initMap, KINDS, MAP_DIR, MAP_FILE, MAP_TEXT, MapStore, SUGGESTED_RELS } from "./store.ts";

/** The git repository root containing `dir`, else `dir` itself. */
function projectRoot(dir: string): string {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? resolve(r.stdout.trim()) : resolve(dir);
}

const kindEnum = z.enum(Object.keys(KINDS) as [keyof typeof KINDS, ...(keyof typeof KINDS)[]]);
const relDesc = `Relationship name, lowercase. Suggested: ${SUGGESTED_RELS.join(", ")}`;

/**
 * Told to the AI when it connects (Claude Code and Codex both show MCP server instructions
 * to the model). This is what makes the AI use the map by default in any project that has one,
 * even if the project's AGENTS.md doesn't mention it.
 */
export function serverInstructions(dbPath?: string, cwd = process.cwd()): string {
  const found = dbPath ?? process.env.PROJMAP_DB ?? findMap(cwd);
  const how =
    "Before reading or changing code, call map_search for the area you're working on, then map_get / map_neighbors " +
    "on relevant ids, and open only the files the map points to. If the map doesn't cover what you need, look at just " +
    "the files involved and add what you learned (stricter project rules still apply). After changing code, record it: map_add kind " +
    "'change' linked (changes) to what it touched; new decisions as kind 'decision' with the reasoning in body; " +
    "new parts as component/file nodes. Keep summaries to one line. Never store secrets or personal data in the map.";
  if (!found) {
    return (
      "projmap keeps a project's documentation (requirements, decisions, components, files, steps) as a linked map " +
      "the AI can query cheaply. This folder has no map yet. If the user asks to map/document the project or build " +
      `the matrix, call map_init and then fill it in. Once a map exists: ${how}`
    );
  }
  let size = "";
  try {
    const s = MapStore.open(found);
    size = ` (${fmt.overview(s.overview(0)).split("\n")[0]})`;
    s.close();
  } catch {
    // unreadable right now; the tools will report why
  }
  return `This project has a projmap documentation map${size}. Use it as the first source of project knowledge. ${how}`;
}

export function createServer(dbPath?: string): McpServer {
  const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const server = new McpServer({ name, version }, { instructions: serverInstructions(dbPath) });

  // One registered server can serve many projects (Codex registers servers globally),
  // so the map is resolved on every call and open maps are cached by path.
  const stores = new Map<string, MapStore>();
  server.server.onclose = () => {
    for (const s of stores.values()) s.close();
    stores.clear();
  };

  /** Folders the client is working in: its MCP roots if it reports any, else where it started us. */
  async function workDirs(): Promise<string[]> {
    const dirs: string[] = [];
    if (server.server.getClientCapabilities()?.roots) {
      try {
        const { roots } = await server.server.listRoots(undefined, { timeout: 3000 });
        for (const r of roots) if (r.uri.startsWith("file:")) dirs.push(fileURLToPath(r.uri));
      } catch {
        // Client said it supports roots but didn't answer; fall back to the start folder.
      }
    }
    return dirs.length ? dirs : [process.cwd()];
  }

  const explicit = () => dbPath ?? process.env.PROJMAP_DB;
  const projectOf = (mapPath: string) => dirname(dirname(mapPath));
  let selected: string | undefined; // map chosen with map_use / map_init this session

  /** Maps reachable from the work folders, without duplicates (nested folders share one map). */
  async function openMaps(): Promise<{ dirs: string[]; maps: string[] }> {
    const dirs = await workDirs();
    const maps = [...new Set(dirs.map((d) => findMap(d)).filter((m): m is string => !!m))];
    if (selected && !maps.includes(selected)) selected = undefined; // roots changed: forget a project the client left
    return { dirs, maps };
  }

  /**
   * Which map to use: --db, then PROJMAP_DB, then the one chosen with map_use, then the only map
   * among the client's roots. With several, reads use the first; writes must be told which.
   */
  async function resolveMap(write: boolean): Promise<{ path: string; others: string[] }> {
    const fixed = explicit();
    if (fixed) return { path: fixed, others: [] };
    const { dirs, maps } = await openMaps();
    const path = selected ?? maps[0];
    if (!path) {
      throw new Error(
        `No project map here yet (looked from ${dirs.join(", ")}). Call map_init to create one for this project, or run \`projmap init\` in the project root.`,
      );
    }
    const others = maps.filter((m) => m !== path);
    if (write && !selected && others.length) {
      throw new Error(
        `Several projects with maps are open: ${maps.map(projectOf).join(", ")}. Call map_use with the project folder to choose which map to change.`,
      );
    }
    return { path, others };
  }

  let current: MapStore | undefined;
  let others: string[] = [];
  const map = () => current!;

  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    run: (args: z.infer<z.ZodObject<S>>) => string | Promise<string>,
    readOnly = true,
  ) =>
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint: readOnly } },
      // The SDK's callback type is generic over the schema; we know the shape matches.
      (async (args: z.infer<z.ZodObject<S>>) => {
        try {
          const r = await resolveMap(!readOnly);
          const path = r.path;
          others = r.others;
          current = stores.get(path);
          if (!current) stores.set(path, (current = MapStore.open(path)));
          else current.refresh(); // pick up a git pull / merge since the last call
          return { content: [{ type: "text" as const, text: await run(args) }] };
        } catch (e) {
          return { content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
        }
      }) as never,
    );

  tool("map_overview", "Size of the project map, the most recently updated nodes and which project it belongs to. Good first call in a new session.", {}, () =>
    [
      fmt.overview(map().overview()),
      `project: ${projectOf(map().path)}`,
      ...(others.length ? [`also open: ${others.map(projectOf).join(", ")} (map_use to switch; changes need a choice)`] : []),
    ].join("\n"),
  );

  server.registerTool(
    "map_use",
    {
      description: "Choose which project's map to use for the rest of this session, when the client has several project folders open.",
      inputSchema: { project: z.string().describe("The project folder (one of the open roots, or a folder inside it)") },
      annotations: { readOnlyHint: true },
    },
    async ({ project }: { project: string }) => {
      try {
        const fixed = explicit();
        if (fixed) throw new Error(`This server always uses ${fixed} (set by --db or PROJMAP_DB).`);
        const found = findMap(resolve(project));
        const { maps } = await openMaps();
        if (!found) throw new Error(`No map at or above ${project}. Call map_init with project set to create one.`);
        if (!maps.includes(found)) throw new Error(`${project} is not one of the open projects: ${maps.map(projectOf).join(", ") || "(none with a map)"}.`);
        selected = found;
        return { content: [{ type: "text" as const, text: `Using the map of ${projectOf(found)} for this session.` }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
      }
    },
  );

  tool(
    "map_gaps",
    "What the map is missing or has out of date: source files not in the map, file entries whose file is gone or " +
      "changed since, requirements nothing implements, components with no files. Use when updating an existing map.",
    {},
    () => formatGaps(findGaps(map())),
  );

  // map_init can't go through `tool` (that needs an existing map).
  server.registerTool(
    "map_init",
    {
      description:
        "Create a project map for the project you're working in (at its git root, else the working folder). Also adds " +
        "the .gitattributes merge line and the projmap block to AGENTS.md. Merges each project CLAUDE.md into its sibling AGENTS.md " +
        "and removes CLAUDE.md. Keeps any existing map. " +
        "With several project folders open, pass project.",
      inputSchema: { project: z.string().optional().describe("Project folder, needed when several are open") },
      annotations: { readOnlyHint: false },
    },
    async ({ project }: { project?: string }) => {
      try {
        const fixed = explicit();
        let dir: string;
        if (fixed) {
          // A custom database path doesn't identify a project to scan for instruction files.
          dir = projectOf(resolve(fixed));
          if (join(dir, MAP_DIR, MAP_FILE) !== resolve(fixed)) {
            throw new Error("map_init requires a .projmap/map.db path. Run projmap init in the intended project root.");
          }
        } else {
          const { dirs } = await openMaps();
          const roots = [...new Set(dirs.map(projectRoot))];
          if (project) {
            dir = projectRoot(resolve(project));
            if (!roots.includes(dir)) throw new Error(`${project} is not one of the open project folders: ${roots.join(", ")}.`);
          } else if (selected) dir = projectOf(selected);
          else if (roots.length > 1) throw new Error(`Several project folders are open: ${roots.join(", ")}. Call map_init with project set to one of them.`);
          else dir = roots[0];
        }
        const existed = existsSync(join(dir, MAP_DIR, MAP_FILE)) || existsSync(join(dir, MAP_DIR, MAP_TEXT));
        const path = initMap(dir);
        if (!fixed) selected = path; // later changes go to the map just created
        writeGitAttributes(dir);
        const instructions = writeInstructions(dir);
        const s = MapStore.open(path);
        const size = fmt.overview(s.overview(0)).split("\n")[0];
        s.close();
        return {
          content: [{
            type: "text" as const,
            text: `${existed ? "Map already existed" : "Map created"} at ${path} (${size}). ` +
              `Added/refreshed .gitattributes. AGENTS.md ${instructions}. Commit .projmap/map.jsonl to share it.`,
          }],
        };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
      }
    },
  );

  tool(
    "map_search",
    "Search the project map (requirements, decisions, components, files, steps, changes, notes). Returns one line per hit: id [kind] title — summary.",
    {
      query: z.string().describe("Words to search for"),
      semantic: z.boolean().optional().describe("Opt in to embedding map text with local Ollama"),
      kind: kindEnum.optional().describe("Only return this kind"),
      tag: z.string().optional().describe("Only return nodes with this tag. With an empty query, lists every node with it."),
      limit: z.number().int().min(1).max(50).optional().describe("Max results (default 10)"),
    },
    async ({ query, kind, tag, limit, semantic }) => {
      const store = map();
      return fmt.refs(semantic
        ? await (await import("./semantic.ts")).semanticSearch(store, query, limit ?? 10, kind, tag)
        : store.search(query, kind, limit ?? 10, tag));
    },
  );

  tool("map_get", "Full details of one node (summary, tags, body) and all its links. For a change, also the git commit that recorded it (see the code with git show).", { id: z.string().describe("Node id, e.g. dec-3") }, ({ id }) => {
    const n = map().get(id);
    if (!n) throw new Error(`No node with id "${id}"`);
    return fmt.full(n, map().links(n.id), n.kind === "change" ? commitOf(map(), n.id) : undefined);
  });

  tool(
    "map_neighbors",
    "Nodes linked to a node, nearest first, in both directions. Use depth 2 to see what a change could affect.",
    {
      id: z.string().describe("Node id"),
      depth: z.number().int().min(1).max(4).optional().describe("How many links away (default 1)"),
    },
    ({ id, depth }) => fmt.neighbors(map().neighbors(id, depth ?? 1)),
  );

  tool(
    "map_list",
    "List nodes, optionally of one kind (one line each).",
    {
      kind: kindEnum.optional(),
      limit: z.number().int().min(1).max(500).optional().describe("Max results (default 100)"),
    },
    ({ kind, limit }) => fmt.refs(map().list(kind, limit ?? 100), "(map is empty)"),
  );

  tool(
    "map_add",
    "Add a node to the project map, optionally linking it to existing nodes in the same call. Keep summary to one line; put detail and reasoning in body.",
    {
      kind: kindEnum,
      title: z.string().describe("Short name. Must be unique within its kind. For files use the repo-relative path."),
      summary: z.string().describe("One line describing it"),
      body: z.string().optional().describe("Details: reasoning for decisions, steps, notes"),
      tags: z.string().optional().describe("Space- or comma-separated tags"),
      links: z
        .array(z.object({ rel: z.string().describe(relDesc), to: z.string().describe("Existing node id") }))
        .optional()
        .describe("Links from the new node to existing nodes"),
    },
    ({ kind, title, summary, body, tags, links }) => {
      const s = map();
      // One change: if any link fails, the node isn't added either.
      const n = s.transaction(() => {
        const added = s.add(kind, { title, summary, body, tags });
        for (const l of links ?? []) s.link(added.id, l.rel, l.to);
        return added;
      });
      return `added ${fmt.ref(n)}${links?.length ? ` (+${links.length} links)` : ""}`;
    },
    false,
  );

  tool(
    "map_update",
    "Change fields of an existing node. Only the fields you pass are changed.",
    {
      id: z.string(),
      title: z.string().optional(),
      summary: z.string().optional(),
      body: z.string().optional(),
      tags: z.string().optional(),
    },
    ({ id, ...patch }) => `updated ${fmt.ref(map().update(id, patch))}`,
    false,
  );

  tool(
    "map_link",
    "Link two existing nodes: from -rel-> to.",
    { from: z.string(), rel: z.string().describe(relDesc), to: z.string() },
    ({ from, rel, to }) => {
      map().link(from, rel, to);
      return `linked ${from} -${rel}-> ${to}`;
    },
    false,
  );

  tool(
    "map_unlink",
    "Remove a link between two nodes.",
    { from: z.string(), rel: z.string(), to: z.string() },
    ({ from, rel, to }) => (map().unlink(from, rel, to) ? "unlinked" : "no such link"),
    false,
  );

  tool(
    "map_delete",
    "Delete a node and every link touching it. Use for entries that are wrong or gone (e.g. a file map_gaps says no longer exists).",
    { id: z.string().describe("Node id") },
    ({ id }) => {
      map().remove(id);
      return `deleted ${id}`;
    },
    false,
  );

  return server;
}

export async function startServer(dbPath?: string): Promise<void> {
  await createServer(dbPath).connect(new StdioServerTransport());
}
