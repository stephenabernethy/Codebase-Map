# Install projmap on Windows

Use Node.js 24 or newer with npm. Installation needs access to the npm registry for dependencies. The map stays in your project until you share it through Git or another tool. Your AI client may send retrieved text to its provider.

## Install a release

Open [GitHub Releases](https://github.com/stephenabernethy/Codebase-Map/releases/latest). For direct Codex setup, download and extract `projmap-codex-install.zip`, run `install-codex.cmd` and restart Codex. For Codex or Claude Code marketplace setup, download `projmap-0.3.1.tgz`, run `npm install -g ./projmap-0.3.1.tgz` from Downloads and follow the [marketplace instructions](README.md#codex-marketplace). Skip direct registration when using a plugin.

## Build a one-click installer for Codex

To hand projmap to someone without access to this repo, build the bundle on a PC that has it:

```powershell
git pull
npm ci
npm pack
Compress-Archive -Force -Path install-codex.cmd, installer/README.md, LICENSE, projmap-0.3.1.tgz -DestinationPath projmap-codex-install.zip
```

Send them `projmap-codex-install.zip`. They need Node.js 24+ (`winget install OpenJS.NodeJS.LTS`), then unzip it and double-click `install-codex.cmd`. It installs projmap globally, configures Codex, attempts Git setup and runs `projmap doctor`. Then they fully restart Codex. To update later, send a new zip and run it again.

## 1. Prerequisites

Open PowerShell and check:

```powershell
node --version   # needs v24 or newer
git --version    # needed to sync maps between PCs
```

If either is missing, install it (or ask IT for **Node.js LTS** and **Git for Windows**):

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

**Close and reopen PowerShell afterwards**, or the new commands won't be found.

## 2. Get projmap: pick one

### Option A: from source for development

```powershell
cd $HOME\Documents
git clone https://github.com/stephenabernethy/Codebase-Map.git
cd Codebase-Map
npm ci
npm link
```

**Update later:** see [Updating to a new version](#6-updating-to-a-new-version).

### Option B: a package file (no GitHub access needed at work)

On a PC that has the repo (e.g. home):

```powershell
cd $HOME\Documents\Codebase-Map
git pull
npm ci
npm pack          # creates projmap-0.3.1.tgz
```

Copy `projmap-0.3.1.tgz` to the work PC (OneDrive, USB, email to yourself), then on the work PC:

```powershell
npm install -g C:\path\to\projmap-0.3.1.tgz
```

**Update later:** see [Updating to a new version](#6-updating-to-a-new-version).

### Check it installed

```powershell
projmap version
```

If you get *"projmap is not recognized"*, open a new PowerShell window, or run:

```powershell
$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
```

## 3. Add it to Codex

```powershell
projmap setup codex git
```

(Use plain `projmap setup` if Claude Code is on this PC too.)

This makes three changes, all reversible:

| Where | What |
|---|---|
| `%USERPROFILE%\.codex\config.toml` | Adds a `[mcp_servers.projmap]` section so Codex can use the map, with `default_tools_approval_mode = 'approve'` so it doesn't ask before every map update. A backup is saved first as `config.toml.projmap-backup`. Nothing else in the file is changed. |
| `%USERPROFILE%\.codex\skills\projmap\SKILL.md` | The projmap skill: build or update a project's map on request |
| `%USERPROFILE%\.gitconfig` | The merge driver that combines map edits from two PCs |

This one config covers the Codex desktop app, the Codex CLI and the Codex IDE extension. **Restart Codex afterwards**: fully quit the desktop app, start a new CLI session, or reload the VS Code window.

### Or add it to Codex by hand

If you'd rather edit Codex's config yourself:

1. Find where projmap was installed:
   ```powershell
   projmap doctor     # the second line shows "projmap installed at <folder>"
   ```
   The file you need is `<folder>/cli.js`.
2. Open `%USERPROFILE%\.codex\config.toml` in a text editor and add this at the end, with your path in place of the example. Keep the single quotes and use forward slashes:
   ```toml
   [mcp_servers.projmap]
   command = 'C:/Program Files/nodejs/node.exe'
   args = ['C:/Users/YOU/Documents/Codebase-Map/dist/cli.js', 'mcp']
   startup_timeout_sec = 20
   default_tools_approval_mode = 'approve'
   ```
   Leave out the last line if you want Codex to ask before each map update.
3. Copy the skill: make the folder `%USERPROFILE%\.codex\skills\projmap\` and put a copy of `plugins\projmap\skills\projmap\SKILL.md` from the projmap folder in it. For Option B the projmap folder is `<npm root -g>\projmap`.
4. Restart Codex.

### Remove it from Codex

Delete the `[mcp_servers.projmap]` section from `config.toml` (or run `codex mcp remove projmap` if the `codex` CLI is on your PATH), and delete `%USERPROFILE%\.codex\skills\projmap\`.

## 4. Check everything

```powershell
projmap doctor
```

Every line should say `OK`. Lines starting with `-` are skipped checks (for example, Claude Code isn't installed); that's fine. Anything marked `XX` comes with the command that fixes it.

In the Codex CLI you can also type `/mcp`: `projmap` should be listed with its `map_*` tools.

## 5. Use it

Initialization and skill updates merge root and nested `CLAUDE.md` files into each folder’s `AGENTS.md` and remove the originals. Use `projmap init --no-agents` to skip this for a single CLI run.

In a project folder, either:

- **Let Codex do it:** open Codex in the project and ask *"Use the projmap skill to map this project"*. It creates the map and fills it in. Later, *"update the project map"* catches it up with code changes.
- **Or start it yourself:** run `projmap init` in the project folder, then ask Codex to fill it in.

From then on, Codex is told about the map whenever it starts in that project and checks it before reading code.

To look at the map:

```powershell
projmap ui        # opens http://127.0.0.1:4177/
```

To share a map with your other PC, review and commit `.projmap/map.jsonl`, `.projmap/.gitignore`, `.gitattributes` and any instruction file changes along with the code. After `git pull` on the other PC, the map updates by itself.

## 6. Updating to a new version

Do this on each PC after projmap itself changes (for example after new map tools were added at home).

**Option A (cloned from GitHub):**

```powershell
cd $HOME\Documents\Codebase-Map
git pull
npm ci                     # also rebuilds dist/
projmap setup codex git    # refreshes the installed skill; plain `projmap setup` if Claude Code is here too
projmap doctor
```

**Option B (package file):** on the PC with the repo, `git pull` and `npm pack` as in step 2, copy the new `.tgz` over, then on the work PC:

```powershell
npm install -g C:\path\to\projmap-0.3.1.tgz
projmap setup codex git
projmap doctor
```

Then **restart Codex** (and Claude Code) so they load the new tools. Rerunning `setup` is needed because the skill is a copy: without it the apps keep the old `/projmap` instructions, and `doctor` reports the skill as outdated. Your maps need nothing: they're read by whichever version is installed.

## Troubleshooting

| Problem | Fix |
|---|---|
| `projmap` / `node` not recognized | Open a new PowerShell window (or run the PATH line in step 2) |
| Codex doesn't list projmap | Restart Codex fully, then run `projmap doctor`. If the config is right but Codex still ignores it, your company may manage Codex's settings centrally and block extra MCP servers: ask IT. |
| Codex asks before every map update | The `default_tools_approval_mode = 'approve'` line is missing: run `projmap setup codex` again |
| Moved the projmap folder | Run `projmap setup codex git` again so the paths are updated |
| `doctor` says the merge driver is missing | `projmap setup git` |
| `doctor` says the skill is outdated, or a new `map_*` tool is missing | Follow [Updating to a new version](#6-updating-to-a-new-version), then restart the app |
| Codex says "No project map here yet" | Expected in a new project: ask it to map the project, or run `projmap init` |

## License

Copyright (C) 2026 Stephen Abernethy

Codebase-Map and its projmap CLI and plugins are licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`). The software is provided without warranty. Third-party dependencies retain their own licences.
