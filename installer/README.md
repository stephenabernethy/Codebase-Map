# projmap

**Give Codex and Claude Code a shared memory of your project.**

projmap connects requirements, design decisions, components, files and changes in a searchable map that lives alongside your code. A new teammate or AI session can pick up where the last one left off, even on another machine.

Suppose you're changing how a service retries failed payments. A code search can find the retry loop. If your team has mapped the feature, projmap can also point you to the decision behind the retry limit, the requirement it protects and the tests worth running.

## Why use it?

- **Spend less time explaining the codebase.** Your assistant can start with short summaries and open the files relevant to the task. This can reduce repeated reading and token use.
- **Keep the reasoning behind a change.** Link decisions to the components they affect so the next developer can see why an approach was chosen.
- **Spot documentation that needs attention.** Check for changed or missing files, requirements without an implementation link and components without linked files.
- **Share knowledge through Git.** Review map changes alongside code changes. Anyone with the repository can use the same map.

## Install on Windows with Codex

This bundle includes projmap 0.3.1, a Windows installer and this guide. You need Codex, Node.js 24 or newer with npm, and access to the npm registry for dependencies. Git is recommended for history and team sharing.

1. Check your Node.js version with `node --version`. If needed, run `winget install OpenJS.NodeJS.LTS` and reopen your terminal.
2. Extract the entire ZIP. Keep `install-codex.cmd` and `projmap-0.3.1.tgz` together.
3. Double-click `install-codex.cmd`. Read the checks at the end and follow any recovery instructions.
4. Fully quit and reopen Codex. Enter `/mcp` and check that **projmap** appears.

The installer installs projmap globally, registers its local Model Context Protocol (MCP) server and skill for your Codex user, and pre-approves its map tools, including writes. If Git is available, it also registers a merge driver for repositories that opt in through `.gitattributes`.

This installer sets up Codex directly. Skip the Codex marketplace plugin to avoid registering the server twice.

**Also using Claude Code?** Run `projmap setup claude` once after installation, then restart Claude Code.

## Map your first project

Open the repository root in Codex. Run `/projmap` or ask the assistant to **“Build or update this project's map using projmap.”** The first run can take a little time while the assistant identifies the main components and how they fit together.

Try asking a question about a feature you know well.

> Use projmap to explain how this feature works, why it was designed this way and which tests I should run before changing it. Flag anything the map doesn't cover.

Run these commands from the project folder.

| Command | What it does |
| --- | --- |
| `projmap index` | Parse tracked source with Tree-sitter and group files by folder. |
| `projmap hooks git` | Record future commits and changed file paths in the map for review. |
| `projmap ui` | Opens a read-only local viewer. Explore connections in Graph, compare requirements and components in Matrix, search in List, or review decisions in Timeline. |
| `projmap overview` | Shows map size and recent updates. |
| `projmap gaps` | Lists potential omissions and entries that may need review. |
| `projmap doctor` | Checks the installation and suggests fixes. |

## Keep the map useful

After a change, ask the assistant to update the affected entries and record important decisions. Review the results before committing. Gap checks help find omissions, but they cannot verify that a design explanation is correct.

Share `.projmap/map.jsonl` through Git. On first setup, also review and commit the generated `.projmap/.gitignore`, `.gitattributes` and `AGENTS.md` changes. Initialization merges each `CLAUDE.md` into `AGENTS.md` in the same folder and removes the old file. Include those deletions in the commit. The local SQLite cache, `.projmap/map.db`, stays out of Git.

projmap stores and searches the map locally without a separate hosting service or API key. Your AI assistant may send retrieved context to its model provider under your existing settings. Keep secrets out of the map.

## License

Copyright (C) 2026 Stephen Abernethy

Codebase-Map and its projmap CLI and plugins are licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`). The software is provided without warranty. Third-party dependencies retain their own licences.
