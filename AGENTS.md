<!-- projmap:start -->
## Project map (projmap)

This project's documentation lives in a local knowledge map, reached through the `projmap` MCP tools.
Use it instead of reading the whole codebase.

**Before changing anything**
1. `map_search` the feature or area (returns one-line summaries).
2. `map_get` / `map_neighbors` on the relevant ids to see linked decisions, components and files.
3. Open only the files the map points to.
4. If the map doesn't cover what you need (no hits, or `map_gaps` lists the file as unmapped), look at just the files
   involved, then add what you learned to the map. Stricter rules elsewhere in this file still apply.

**After changing anything**
- Keep secrets and personal data out of the map. Its contents are shared through Git.
- Record it: `map_add` kind `change`, linked (`changes`) to the components/files/requirements it touched.
- New or changed decisions go in as kind `decision`, with the *why* in the body. Link old ones with `supersedes`.
- New parts of the system go in as `component` / `file` nodes, linked with `implements`, `depends_on`, `part_of`, `lives_in`.
- Keep `summary` to one line; put detail in `body`.
- `map_gaps` compares the map with git; it can't tell whether a summary is still accurate. Files left out on purpose
  go in `.projmap/ignore` (one glob per line) so they aren't reported again.
<!-- projmap:end -->
