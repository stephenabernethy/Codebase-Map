---
name: projmap
description: Build, update or load this project's projmap documentation map (requirements, decisions, components, files, setup steps and how they link; the "matrix"). Use when the user runs /projmap, or asks to map or document the project, build or update the matrix, or catch the map up with recent changes.
---

<!-- Copyright (C) 2026 Stephen Abernethy
     SPDX-License-Identifier: AGPL-3.0-only -->

# projmap: build or update the project map

The map lives in `.projmap/` and is reached through the projmap MCP tools (`map_*`). If those tools aren't available, check that `projmap --version` works. For marketplace installs, enable the plugin and restart the app. For direct installs, run `projmap setup` for the selected app and restart it. Avoid registering the server twice.

The user may add a word after the command: `update` (default), `rebuild` (review every entry, not just gaps) or `status` (report only, change nothing).

The map is shared through Git. Never copy credentials, tokens, private keys or personal data into entries. Describe configuration by variable name and omit its value.

## 1. Find out where things stand

Call `map_overview`.

- **"No project map here yet"**: with `status`, say there is no map (and that `/projmap` creates one) and stop; don't create it. Otherwise call `map_init`, then go to step 2.
- **"Several projects with maps are open"** (or `map_overview` shows `also open:`): ask the user which project, then call `map_use` with its folder before changing anything.
- **A map exists**: call `map_gaps`. With `status`, report the overview and gaps in a few lines and stop. Otherwise call `map_init` to migrate root and nested `CLAUDE.md` files into each folder's own `AGENTS.md`. Then go to step 3.

## 2. Build a new map

Work out the project from the cheapest sources first. Don't read every file.

1. Read the README, the package or project manifest(s), and the top-level folder layout (`git ls-files`).
2. Skim the entry points and the main modules. Read a file only when its name and location don't tell you its role.
3. Look for decisions: docs, ADRs, config choices, and `git log --oneline -30`.

Then add entries in this order, so links can point at existing ids. Use `map_add` with `links` to link in the same call:

| Order | Kind | What to capture | Typical links |
|---|---|---|---|
| 1 | `requirement` | What the project must do or guarantee (features, constraints), 5–15 | none |
| 2 | `decision` | Real choices and why (stack, storage, architecture, trade-offs). Put the reasoning and the rejected alternatives in `body`. | `relates_to` requirement |
| 3 | `component` | The major parts, 4–15 | `implements` requirement, `decided_by` decision, `depends_on` component |
| 4 | `file` | Entry points and core modules only (aim for up to ~30). Title = repo-relative path with `/`. | `part_of` component |
| 5 | `step` | How to set up, build, run, test and deploy | `relates_to` component |

Rules:

- If the repository's own instructions (CLAUDE.md, AGENTS.md) are stricter about what you may read or change, follow them.
- `summary` is one line, specific to this project ("Parses bank CSVs into transactions", not "Handles CSV").
- Never invent. If you aren't sure about something, leave it out or add a `note` saying what's unclear.
- Tests: add test files as `file` nodes linked `tests` to the component they cover.

## 3. Update an existing map

Work through the `map_gaps` output:

- **Merge conflicts to resolve**: both PCs changed the same field. Read the conflict block in the body, keep the right version with `map_update` and remove the block.
- **Source files not in the map**: add the ones that matter (entry points, core logic) as `file` nodes `part_of` the right component. Open only the files you need to describe. If a file doesn't fit any component, add the component. Files to leave out on purpose: add a glob to `.projmap/ignore` (one per line) so they stop being reported.
- **Files with uncommitted edits newer than their map entry**: look at `git diff` (and `git diff --cached`) for that file and `map_update` its entry (and component) if the edit changes what they say; updating it clears the flag.
- **File entries whose file no longer exists**: check `git log --diff-filter=R --name-status` for renames. Update the title if it was renamed; otherwise remove it with `map_delete` if the user agrees.
- **Files changed since their map entry was updated**: read the diff (`git log -p --since=<date> -- <file>`, or `git diff`), then `map_update` the file, and its component if its role changed. Record notable changes as `change` nodes linked `changes`.
- **Linked to a changed or missing file, not updated since**: check each one still describes the code. `map_update` it if not; if it's still right, `map_update` it anyway (e.g. re-save the summary) so it stops being flagged.
- **Requirements nothing implements**: link the component that does, or tell the user it's a real gap.
- **Components with no files**: link their files.

With `rebuild`, also re-read each component's main files and correct any summaries that are wrong.

## 4. Finish

- Run `map_gaps` again and say what's left, if anything. Don't claim the map is fully current: `map_gaps` checks files against git, not whether every summary is accurate.
- Report in 3–5 lines what was added or changed (counts by kind), anything you couldn't work out, and that the user can see the matrix with `projmap ui`.
- Remind them to commit `.projmap/map.jsonl` (plus `.gitattributes` and `AGENTS.md` if `map_init` created them) so the map syncs to their other PCs.
