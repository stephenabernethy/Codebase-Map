# Codebase-Map

Codebase-Map provides the `projmap` CLI and a local server that gives Claude Code, Codex and other Model Context Protocol (MCP) clients a searchable map of a codebase. Link requirements, design decisions, files, tests and changes so a developer can find both the code and the reason behind it.

For example, a search for `password reset` can lead from a requirement to the component that implements it, the decision behind a rate limit and the tests that cover it. `projmap gaps` highlights files that may need a documentation update.

The map lives in `.projmap/map.jsonl` alongside your code. SQLite provides a local search cache. You can use the CLI and browser viewer without an AI client.

## Install from [GitHub Releases](https://github.com/stephenabernethy/Codebase-Map/releases/latest)

You need Node.js 24 or newer with npm. Sign in to GitHub with repository access while the project is private. Choose one installation method per assistant.

**Windows with Codex** — Download `projmap-codex-install.zip` from **Assets**, extract it and double-click `install-codex.cmd`. It installs the CLI, registers the server and skill for Codex, and attempts Git merge driver setup. Restart Codex. This method pre-approves the tools and requires no marketplace registration.

**Marketplace or CLI on Windows, macOS or Linux** — Download `projmap-0.3.1.tgz` from **Assets**. Open a terminal in the download folder and run the following commands. Leave the archive compressed.

```sh
npm install -g ./projmap-0.3.1.tgz
projmap --version
```

Both packages use the npm registry for dependencies. The automatic **Source code** archives are for development. See the [Windows installation guide](INSTALL.md) for troubleshooting.

### Codex marketplace

With the CLI installed and Git authenticated to GitHub, run these commands in a terminal.

```sh
codex plugin marketplace add stephenabernethy/Codebase-Map
codex plugin add projmap@codebase-map
```

You can also select **Codebase-Map** in the Codex plugin directory after adding the marketplace. Restart Codex and ask it to use the projmap skill.

### Claude Code marketplace

In Claude Code, run the following command.

```text
/plugin install projmap --marketplace stephenabernethy/Codebase-Map
```

For clients with separate marketplace and plugin commands, use these two lines instead.

```text
/plugin marketplace add stephenabernethy/Codebase-Map
/plugin install projmap@codebase-map
```

Restart Claude Code and use `/projmap:projmap status` to check the map.

Both plugins provide the same skill and start `projmap mcp` from your PATH. The CLI must be available to the app. Update it separately when installing a newer plugin. Run `projmap setup git` once if you want Git merge support. Skip the direct app setup below for apps using the plugin.

### Direct setup without a marketplace

If you installed the CLI package and prefer a user-wide MCP registration, choose one command.

```sh
projmap setup codex git    # Codex and Git
projmap setup claude git   # Claude Code and Git
projmap setup              # Both assistants and Git
```

Run `projmap doctor` and restart the configured apps. After a CLI upgrade, repeat your direct setup command to refresh the skill copies. The doctor checks direct registrations and may report missing settings for marketplace-only installations.

| Part | What `setup` does |
|---|---|
| Claude Code | Runs `claude mcp add --scope user projmap ...` and adds `mcp__projmap` to `permissions.allow` in `~/.claude/settings.json` |
| Codex (app, CLI and IDE extension) | Adds `[mcp_servers.projmap]` to `~/.codex/config.toml` with `default_tools_approval_mode = 'approve'` (backs up the file first) |
| git | Registers the projmap merge driver in `~/.gitconfig` (used only for files marked in `.gitattributes`, i.e. `map.jsonl`) |

### Privacy and permissions

Direct app setup pre-approves MCP tools for your user, including writes. Use them in projects you trust. The tools can change the map, read Git history and file status, update `.gitattributes` and migrate instruction files. Review the [initialization behavior](#initialize-a-project) before using the skill.

The CLI and MCP server run locally. Your AI client may send retrieved content to its provider. Anyone who can read the repository can read committed map entries, including old versions. Keep secrets, personal details and private infrastructure out of summaries, bodies and examples. Review staged changes before sharing them.

## Initialize a project

Run this from the root of the project you want to document. **By default this merges and removes root and nested `CLAUDE.md` files.** Use `projmap init --no-agents` to leave instruction files alone for this run.

```powershell
cd C:\path\to\your\project
projmap init
```

`init` creates:

| File | What it is | In git? |
|---|---|---|
| `.projmap/map.jsonl` | The map as text, one entry per line. **This is the copy you commit.** | yes |
| `.projmap/map.db` | Local database built from `map.jsonl` (fast search). Rebuilt automatically. | no (ignored by `.projmap/.gitignore`) |
| `.gitattributes` | One line telling git to merge `map.jsonl` with projmap | yes |
| `AGENTS.md` | Shared instructions for checking and updating the map | yes |

Both `projmap init` and `map_init` refresh the marked projmap block in the root `AGENTS.md`. In each project folder, they merge instructions outside the managed block in `CLAUDE.md` into that folder's own `AGENTS.md`, verify the result, then remove `CLAUDE.md`. The scan includes Git-ignored folders, so check for local-only instructions before committing. It skips linked directories, nested Git repositories, `.git`, `.projmap`, `node_modules` and `.venv`. Review and commit the merged files and deletions.

Use `--no-agents` to skip both instruction files and migration. The legacy `--no-codex` flag does the same. `--no-claude` is still accepted and has no effect.

## Start with a guided map

In a new project folder, run `projmap new` instead of `projmap init`. Answer four questions about your goal, technology stack, an architecture decision and its rationale, and the first setup step. The command creates and links four entries. It refuses to replace an existing map in the current folder or a parent. The same instruction migration applies unless you pass `--no-agents`.

## Index source files

Run `projmap index` in a mapped Git project. Tree-sitter reads the current working copies of tracked files, extracts up to 12 top-level declaration names per file and groups files into components by folder. Review the generated summaries and links with `projmap ui`. Rerun the command after source changes.

Supported languages include TypeScript, TSX, JavaScript, JSX, Python, Go, Rust, Java and C#. The indexer skips files over 1 MiB, symlinks and common build and dependency folders. It preserves existing component links and handwritten summaries. Edit the generated summary and remove its `[Tree-sitter]` prefix to take over maintenance. Use `projmap gaps` to review deleted files.

## Capture changes automatically

Both hooks are optional. Install each one from the project root after initializing a map.

| Command | Behavior | How to disable |
|---|---|---|
| `projmap hooks git` | Installs a local post-commit hook. Each commit that changes files outside the map creates a change entry with the commit hash and links to the affected file entries. | Remove the generated `post-commit` file at the path printed during installation. |
| `projmap hooks claude` | Adds a [Claude Code Stop hook](https://code.claude.com/docs/en/hooks#stop) to `.claude/settings.local.json`. When Claude finishes a response it gets one chance to record outstanding decisions and changes. | Remove the `projmap remind` entry from `hooks.Stop` in that file. |

The Git hook leaves the updated map unstaged. Review it and commit it separately or include it with the next change. A commit containing only `.projmap/map.jsonl` does not trigger another entry. Existing hooks are preserved. If you manage your own hooks, add `projmap capture` to your post-commit script. You can also run it manually for the current commit.

Keep Claude's local settings out of Git and ensure `projmap` is on Claude's PATH. Restart Claude Code after installation. The reminder can consume an additional model turn. It does not read the transcript.

## Search by meaning

Keyword search works without a model. For semantic search, install [Ollama](https://ollama.com/), start its local service and download the embedding model once.

```sh
ollama pull embeddinggemma
projmap search --semantic "how do we prevent account abuse" -n 5
```

Semantic search sends the query and up to 8,000 characters per matching map entry to the [Ollama embedding endpoint](https://docs.ollama.com/api/embed) at `127.0.0.1:11434`. Use a local model. Set `PROJMAP_EMBED_MODEL` to choose another installed embedding model. The first query builds the cache. Later queries reuse unchanged vectors in the ignored SQLite database. [sqlite-vec](https://github.com/asg017/sqlite-vec) ranks results by cosine distance. Filters such as `-k decision` and `-t security` apply before ranking. MCP clients can request the same behavior with `semantic: true` on `map_search`.

## Using it from Claude Code and Codex

Use `/projmap` with direct setup or `/projmap:projmap` with the Claude Code plugin. In Codex, ask for the projmap skill.

| You type | What happens |
|---|---|
| `/projmap` in a project with no map | Creates the map, then builds it: reads the README, manifests, layout and main modules, and adds requirements, decisions (with reasons), components, key files and setup steps, all linked |
| `/projmap` in a project with a map | Checks gaps, runs `map_init` (including instruction migration) and fills in what's missing: new source files, files changed since their entry, requirements nothing implements, components with no files |
| `/projmap rebuild` | Like update, but also re-checks every component's summary against its code |
| `/projmap status` | Reports the map's size and gaps; changes nothing |

In Codex, ask it to use the projmap skill (or say "map this project").

**Default use:** you don't need to ask. When Claude Code or Codex starts in a folder, the projmap server tells the AI whether that project has a map and to check it before reading code. This works even if the project's `AGENTS.md` doesn't mention projmap (for example, a repo cloned from elsewhere).

**From the terminal:** `projmap gaps` prints the same gap report.

## Syncing a map between PCs

Commit `.projmap/map.jsonl` along with your code, and push/pull as usual. That's all.

- **Every change** (from the CLI, Claude Code or Codex) is written to `map.jsonl` straight away.
- **After `git pull`** (or switching branches), projmap notices the file changed and reloads it the next time anything reads the map. The viewer picks it up within 3 seconds.
- **When both PCs changed the map**, git hands it to projmap's merge driver, which combines the two versions entry by entry instead of producing a conflict:

| Both PCs… | Result |
|---|---|
| added different entries | both kept |
| created the same id for different things (both made `dec-4`) | theirs becomes the next free id (`dec-5`), and its links follow |
| added the same thing (same kind and title) | combined into one |
| edited different fields of one entry | both edits survive |
| changed the same field differently | tags are combined. For other fields the newer value wins and the other version is saved in the body |
| one deleted an entry, the other didn't touch it | deleted |
| one deleted an entry, the other edited it | kept (the edit wins) |

The driver needs `projmap setup git` on each PC (it's part of plain `projmap setup`). If a merge without the driver leaves conflict markers, projmap repairs the file with the same rules the next time it opens the map. Then `git add .projmap/map.jsonl` to finish the merge.

**Project selection** follows `--db`, then `PROJMAP_DB`, then the selected open map. Otherwise the server searches upward from the client’s project folders or its working directory. If several maps are open, use `map_use` before editing. For `map_init`, an explicit database must use the path `.projmap/map.db` inside the project.

## The data model

**Kinds** (id prefix): `requirement` (req), `decision` (dec), `component` (comp), `file` (file), `step` (step), `change` (chg), `note` (note)

Each node has a `title` (unique within its kind), a one-line `summary`, a longer `body` and `tags`.

**Links** are named, directed relationships. Suggested names: `implements`, `depends_on`, `decided_by`, `part_of`, `lives_in`, `changes`, `supersedes`, `relates_to`.

```
comp-1 AuthService ──implements──▶ req-1 Users can reset password
   │ lives_in
   ▼
file-1 src/auth/reset.ts      chg-1 Add rate limit ──changes──▶ comp-1
```

## CLI

Try this in a newly initialized, empty map. The commands create a decision and component, link them and search the result.

```sh
projmap add decision "Limit password reset requests" -s "Allow three requests per hour" -t security
projmap add component "Account service"
projmap link comp-1 decided_by dec-1
projmap search password reset
projmap search -t security
projmap near comp-1 -d 2
projmap show dec-1
projmap overview
```

Use `projmap help` for more commands. `projmap export -o MAP.md` writes the entire map as Markdown. Review it before sharing.

## Viewer

```powershell
projmap ui            # opens http://127.0.0.1:4177/ in your browser
```

A local, read-only web page for checking what's in the map:

- **Graph**: every node and link. Click a node to highlight its links and see its details. Drag to rearrange, scroll to zoom, **Fit** to recentre.
- **Matrix**: requirements × components (or any two kinds). Each cell shows how a pair is linked; rows in orange have no link at all, so gaps stand out.
- **List** groups entries by kind and supports search.
- **Timeline** lists decisions by creation date, newest first, with links to superseded decisions. Search within decisions and select one to see its rationale and connections.

It refreshes every 3 seconds, so you can watch Claude Code or Codex update the map while they work. It listens on 127.0.0.1 only and refuses requests addressed to any other host name. Options: `--port 5000`, `--no-open`, `--db <path>`.

## MCP tools (what the AI sees)

| Tool | Purpose |
|---|---|
| `map_overview` | Map size and recently updated nodes |
| `map_use` | Select an open project for the session |
| `map_init` | Initialize or refresh the map, update `.gitattributes` and migrate instruction files recursively |
| `map_gaps` | What's missing or out of date compared with the code in git, including nodes linked to files that changed since |
| `map_search` | Full-text or opt-in semantic search with kind and tag filters |
| `map_get` | One node in full, with its links; for a `change`, the git commit that recorded it |
| `map_neighbors` | What's linked, up to 4 hops out (impact of a change) |
| `map_list` | List nodes, optionally by kind |
| `map_add` | Add a node, optionally with links, in one call |
| `map_update` / `map_link` / `map_unlink` / `map_delete` | Edit the map |

Output is plain text rather than JSON, which costs fewer tokens for the AI to read.

## Development

To build from source, clone the repository and run `npm ci` from its root. Use `npm link` only if you want your global command to run from this checkout.

```powershell
npm run build     # also runs automatically on npm install
npm test          # runs tests straight from the TypeScript source
npm run check     # type-check
npm run dev -- search reset   # run the CLI from source without building
```

The source includes `src/capture.ts` (guided setup and hooks), `src/indexer.ts` (Tree-sitter), `src/semantic.ts` (Ollama and vector ranking), `src/store.ts` (database and graph), `src/sync.ts` (map.jsonl format and merge rules), `src/format.ts` (text output), `src/cli.ts`, `src/mcp.ts`, `src/setup.ts` (connects Claude Code, Codex and git; writes `AGENTS.md` / `.gitattributes`), `src/doctor.ts`, `src/ui.ts` + `ui/index.html` (viewer).

## License

Copyright (C) 2026 Stephen Abernethy

Codebase-Map and its projmap CLI and plugins are licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`). The software is provided without warranty. Third-party dependencies retain their own licences.
