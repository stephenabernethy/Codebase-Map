// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

// `projmap ui`: a small local web viewer for the map (graph, matrix, list).
// Plain node:http, no dependencies. Listens on 127.0.0.1 only, and is read-only.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findMap, MapStore } from "./store.ts";

// ui/index.html sits at the repo root, one level above both src/ and dist/.
const PAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "ui", "index.html");

export function startUi(opts: { db?: string; port?: number; open?: boolean }): Promise<{ url: string; close: () => void }> {
  const path = opts.db ?? findMap();
  if (!path) throw new Error("No project map found. Run `projmap init` in the project root first, or pass --db.");
  const store = MapStore.open(path);
  const port = opts.port ?? 4177;

  const server = createServer((req, res) => {
    // Only answer requests addressed to this machine (blocks DNS-rebinding tricks).
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost") return send(res, 403, "text/plain", "forbidden");
    if (req.method !== "GET") return send(res, 405, "text/plain", "read-only");

    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname.startsWith("/api/")) store.refresh(); // show changes pulled from git too
      switch (url.pathname) {
        case "/":
          // Read on each request so edits to the page show up on reload.
          return send(res, 200, "text/html; charset=utf-8", readFileSync(PAGE, "utf8"));
        case "/api/graph":
          return json(res, { path, ...store.graph(), overview: store.overview() });
        case "/api/node": {
          const n = store.get(url.searchParams.get("id") ?? "");
          if (!n) return json(res, { error: "not found" }, 404);
          return json(res, { node: n, links: store.links(n.id) });
        }
        case "/api/search":
          return json(res, store.search(url.searchParams.get("q") ?? "", url.searchParams.get("kind") || undefined, 50));
        default:
          return send(res, 404, "text/plain", "not found");
      }
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  return new Promise((ok, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) =>
      fail(e.code === "EADDRINUSE" ? new Error(`Port ${port} is busy. Try: projmap ui --port ${port + 1}`) : e),
    );
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : port}/`;
      if (opts.open !== false) openBrowser(url);
      ok({ url, close: () => { server.close(); store.close(); } });
    });
  });
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
}

function json(res: ServerResponse, data: unknown, status = 200): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(data));
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}
