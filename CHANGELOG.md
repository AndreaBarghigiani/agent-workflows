# Changelog

All notable changes to agent-workflows are documented here. This project uses
semantic versioning; see [Release versioning](docs/skill-distribution.md#release-versioning).

This is the public home of the library. It continues work earlier maintained in a
private repository, whose own changelog records those releases; version
numbering restarts here.

## [Unreleased]

### Changed

- `configure-mcp` keeps OAuth servers at the default project scope on T3 Code `0.1.17`, which lists project servers in Settings and offers sign-in at project scope; a project-scoped OAuth server was verified end-to-end in a fresh worktree with no client config files. It proposes all-projects scope from the start only on T3 `0.1.16` or earlier. See [issue #106](https://github.com/AndreaBarghigiani/agent-workflows/issues/106).

## [0.7.0] - 2026-12-19

T3 setup, safer merges and bounded reviews.

### Added

- A `merge-pr` skill merges an explicitly authorized pull request, verifies the merged state, fast-forwards the current checkout to the target branch, deletes the local source branch only when Git confirms it is safe, and reconciles linked issues through `reconcile-issues-after-merge`, reporting each result separately. It never force-deletes, deletes the remote branch or changes another worktree. See [issue #115](https://github.com/AndreaBarghigiani/agent-workflows/issues/115).
- In a T3 Code session, `setup-agent-workflows` derives the installer's harness flags from T3's own inventory through a documented provider mapping, asks one optional question about harnesses to exclude, runs the installer with the derived flags, and runs the `configure-mcp` alignment, registering only the entries the owner approves. Unmapped providers are reported, never guessed. See [issue #111](https://github.com/AndreaBarghigiani/agent-workflows/issues/111).
- In a T3 Code session, `update-agent-workflows` turns drift into explicit owner questions after the plan is accepted: harnesses added or removed, withdrawals of models the delivery profiles name (each pair the inventory does not list confirmed with an exact provider-and-model search; a search that cannot settle it is reported as unconfirmed), and MCP registrations that differ from `.agents/mcp-requirements.json`. The summary names the T3 version and lists each detected provider's visible models and omitted-model count next to the models the profiles use. Declining changes nothing. See [issue #111](https://github.com/AndreaBarghigiani/agent-workflows/issues/111).

### Changed

- The README and the Claude and Codex guides document both install paths: derived flags in T3 Code and explicit flags outside it. The installer's flags and behavior are unchanged. See [issue #111](https://github.com/AndreaBarghigiani/agent-workflows/issues/111).
- `review-issue` calibrates severity to the issue's scope, trust boundary and threat model, and states the threat model it assumed when the issue leaves it implicit. Findings now list blocking items first, then labeled non-blocking notes and design questions; notes and design questions alone no longer withhold verified approval. See [issue #116](https://github.com/AndreaBarghigiani/agent-workflows/issues/116).
- `deliver-issue` triages each review finding against the accepted scope before starting a fix pass, and pauses for an owner decision instead of another pass when blocking findings survive two fix passes, or immediately when a fix needs a new subsystem, parser or architectural expansion. The escalation carries the open findings, the diff's growth and the smallest decision needed, and never ships unverified work; milestone children escalate to the milestone caller. See [issue #116](https://github.com/AndreaBarghigiani/agent-workflows/issues/116).
- `t3_readiness --check`, `--prepare` and `--configure-action` on a consumer without `.agent-workflows-t3.json` now name the documented `--record-choice` setup commands, call out enabling or declining as the owner's reviewed decision and point to `docs/t3-checkout-readiness.md`, instead of a bare `Missing path` error. They still exit with status 1 and create no files. See [issue #119](https://github.com/AndreaBarghigiani/agent-workflows/issues/119).

## [0.6.0] - 2026-12-18

T3-first MCP setup, minimal tracked-AGENTS.md Basic Memory, and live-session delivery profiles.

### Changed

- Basic Memory routing and policy now live in a managed block of the tracked `AGENTS.md`, edited under review with the `setup-basic-memory` skill using the three scopes (`write_project`, `search_projects`, `related_projects`) and a short policy that tells agents to pass `project` explicitly on every scoped call; no command writes it. Nothing is generated under `.agents/memory/` and nothing is copied into a worktree, so every checkout reads the same routing. The block commits vault names, so in a public repository omit it, keep a local note or decline the capability. Blocks already in the shipped format fit as they are. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- The normal `install` now links, mirrors with `--claude-skills`, and `--check` verifies the optional `setup-basic-memory` skill for an explicit `enabled` memory choice, with the same decline, unknown, local-override, conflicting-link and containment refusals as before. `update plan` previews that link as an ordinary install edit and no longer writes, promises or parses the `AGENTS.md` routing block: it notes a missing block, an unpaired marker or an outdated pointer to `.agents/memory/config.md` and tells the owner to invoke the skill, and it keeps read-only notes for legacy `.agents/memory` files, a `memory_lifecycle.py` hook, old lifecycle instructions and a `t3.json` command naming a removed memory command. T3 readiness derives the same skill set from the shared toolkit and reports a tracked or captured T3 action that still runs a retired setup command as stale. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- Aligning an existing consumer takes about two minutes: link the skill with `install --memory enabled` and write the block with it from the scopes in the old `.agents/memory/config.toml`, remove `.agents/memory/` and `.agents/memory-routing.md` after review, drop `memory.routing_source` from `.agent-workflows-t3.json`, remove `setup_memory` and `setup_memory_connections` from the tracked and registered T3 worktree actions, refresh the tracked T3 launcher from the new pin after review, register Basic Memory through `configure-mcp`, then review the tracked routing and run `install --check` and `t3_readiness --check`. The numbered checklist is at the top of [`docs/memory/migration.md`](docs/memory/migration.md). `update plan` reports leftover legacy files and never read, edit or delete them. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- `memory_preflight` takes the Basic Memory server release only from `--server-release`; without it the verdict is `unknown`, and its record no longer carries routing or instruction state. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- The `t3_readiness` manifest `memory` object is now empty. `--check` reports a leftover `memory.routing_source` and rejects a legacy `memory.enabled` that conflicts with the recorded capability choice. `--check` and `--prepare` restore only skill and profile links. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- Claude Code auto memory is now set directly in the Claude settings files: `autoMemoryEnabled: false` in `.claude/settings.local.json` (untracked) or `.claude/settings.json` (tracked). The helper no longer records or replays the opt-out, and the plan no longer notes it. See the [Claude setup guide](docs/claude.md#claude-auto-memory). See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- Basic Memory's MCP server is registered through the same T3-first `configure-mcp` flow as every other service, and `update plan` reads existing client files only to note legacy hooks. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- `configure-mcp` is now a short T3-first workflow. It reads `.agents/mcp-requirements.json`, compares it with the servers registered in T3 Code and writes through T3's own tools only after explicit owner confirmation, at project scope unless the owner also confirms the all-projects scope. Outside T3 it follows the client's own CLI, such as `claude mcp add` or `codex mcp add`. It no longer parses or writes client configuration, discovers registrations or adopts them into the manifest. See [issue #104](https://github.com/AndreaBarghigiani/agent-workflows/issues/104).
- `update plan` no longer reports MCP findings, and its JSON document loses the `mcp` key. Git findings are unchanged. See [issue #104](https://github.com/AndreaBarghigiani/agent-workflows/issues/104).
- `install` and `update plan` no longer print the Antigravity setup notice. See [issue #104](https://github.com/AndreaBarghigiani/agent-workflows/issues/104).
- `inventory-delivery-capabilities` no longer reads a machine-local harness report or lists models from installed harness CLIs. It reports what the session can launch. See [issue #104](https://github.com/AndreaBarghigiani/agent-workflows/issues/104).

### Removed

- The `setup_memory` command and `scripts/setup_memory.ts`, with its dedicated test suite and the then-unused `scripts/lib/atomic.ts`; the dispatcher no longer lists it and no command replaces it. Before adopting this change, remove `setup_memory` from any T3 worktree creation action, script or hook that runs it, or it fails with an unknown command. Use `install --memory enabled` to link the memory setup skill and that skill to review the `AGENTS.md` routing. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- The `setup_memory_connections` command and `scripts/memory_connections.ts`. Before adopting this change, remove `setup_memory_connections` from any T3 worktree creation action or script that runs it, or the action fails with an unknown command; `update plan` notes it when it still finds it. Existing `.mcp.json`, `.codex/config.toml` and `opencode.json` entries and the `.agents/memory/connections.json` ownership record are left in place for review. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- The `--portable`, `--profile`, `--share-config` and `--claude-auto-memory` flags of the former `setup_memory`, and the `--check-routing-source` and `--reconcile-routing-source` flags of `t3_readiness`. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- The `[connection]`, `[claude]` and `[server]` tables of the routing file and `memory.routing_source`, with the generated `.agents/memory/config.md`; `docs/memory/connections.md`, the TOML routing examples and the machine-profile examples. See [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- The `mcp_configure` command and all its subcommands, including project and personal `add`, `check`, `plan`, `apply`, `discover`, `harnesses` and `adopt-manifest`, together with harness detection and the retired discovery, selections, migration and harness detection documents. The machine-local `mcp-selections.json` file is no longer read; the toolkit leaves it in place. See [issue #104](https://github.com/AndreaBarghigiani/agent-workflows/issues/104).
- The `setup_antigravity_mcp` command. Before adopting this change, remove that step from any T3 worktree creation action or script that runs it, or the action fails with an unknown command; `update plan` notes it in `t3.json`, and `t3_readiness --check` reports a tracked or captured action running it as stale, like the retired memory commands. `.agents/antigravity-mcp.json` is no longer read, existing `.agents/mcp_config.json` files are left as they are, and MCP registrations for worktrees are managed in T3. See [issue #104](https://github.com/AndreaBarghigiani/agent-workflows/issues/104).

### Fixed

- `update plan` no longer blocks on a named pipe, or touches an unusual file, at the client files its legacy-hook note still reads (`.codex/hooks.json`, `.codex/config.toml`, `.claude/settings.json` and `.claude/settings.local.json`); it names what is at the path in a note and writes nothing. The scan for a removed memory command skips non-regular `t3.json` files. See [issue #81](https://github.com/AndreaBarghigiani/agent-workflows/issues/81) and [issue #105](https://github.com/AndreaBarghigiani/agent-workflows/issues/105).
- The `.agents/mcp-requirements.json` validator no longer echoes a rejected URL, credential reference or machine-local pointer in its diagnostics, and refuses to read a file that is not a regular file instead of blocking on a named pipe. See [issue #104](https://github.com/AndreaBarghigiani/agent-workflows/issues/104).
- The documented manifest validation command in `configure-mcp` and `docs/mcp-requirements.md` prints only the validator's message on failure; before, an uncaught stack trace exposed the library's absolute path. See [issue #106](https://github.com/AndreaBarghigiani/agent-workflows/issues/106).

### Verified

- Owner-supervised live pilot on T3 Code `0.1.16` (pinned to `milestone/5-v0.6.0`) confirmed consumer migration via the seven-step checklist (`update plan`, `install --check`, `t3_readiness --check`, and the refreshed T3 launcher check all passed), fresh T3 worktree Basic Memory reads from tracked `AGENTS.md` routing via a T3 project-scoped registration across Claude Code `2.1.351` and Antigravity `1.5.32` with no generated client files and zero duplicate tools, consented read-only OAuth MCP calls in fresh worktrees across both harnesses using T3 all-projects scope (required on T3 `0.1.16` to surface Settings and inline chat sign-in, while non-OAuth project-scoped servers worked despite being hidden in Settings), and standalone manifest validation plus project-scoped `claude mcp add` fallback outside T3. See [issue #106](https://github.com/AndreaBarghigiani/agent-workflows/issues/106).

## [0.5.0] - 2026-12-15

Reliable Claude approvals, sturdier MCP setup and new update plan checks.

### Added

- `update plan` now reports Git findings before any stops, in text and JSON: the branch is behind its upstream according to local refs, or the old and new pins have separate histories, so a lower version number isn't a downgrade. The findings never change the exit code. The update procedure now says to run `git submodule update` after a local `git merge`. See [issue #56](https://github.com/AndreaBarghigiani/agent-workflows/issues/56).
- `docs/consumer-checks.md` lists the toolkit files a repository-wide formatter should skip, with Biome and Prettier examples. The setup and update skills give the owner that list when a formatter is configured. See [issue #58](https://github.com/AndreaBarghigiani/agent-workflows/issues/58).
- `update plan` now reports MCP findings for this machine, in text and JSON: registered servers without `.agents/mcp-requirements.json`, client files it could not read, and, when memory is enabled, whether each detected harness has a Basic Memory entry. The findings never change the exit code, and the update procedure tells agents to present them even when there are none. See [issue #53](https://github.com/AndreaBarghigiani/agent-workflows/issues/53).
- A project can record its Basic Memory server release and the date the owner confirmed it, in a `[server]` table in `.agents/memory/config.toml`. `memory_preflight` uses the record when `--server-release` is absent and names its source and date; a flag wins for that run, and a difference is reported. Setup also writes the record into the generated `.agents/memory/config.md`, which the preflight reads where `config.toml` is absent. Pins without this feature, including v0.4.0, refuse the new table: update the pin before recording the release. See [issue #54](https://github.com/AndreaBarghigiani/agent-workflows/issues/54).
- `inventory-delivery-capabilities` now reads the machine-local harness report, separates session-launchable providers from installed harness CLIs and unchecked cases, covers truncated T3 model catalogs with targeted searches or explicit partial counts, and avoids treating an unlisted model as withdrawn without provider evidence. See [issue #13](https://github.com/AndreaBarghigiani/agent-workflows/issues/13).

### Fixed

- `mcp_configure apply` now records a Claude server approval by adding only the selected registration name to `enabledMcpjsonServers`; it no longer adds a `permissions.allow` rule, preserves rules already present, and refuses plans written in the old `mcp__<name>` form until they are rebuilt. `check` and `plan` no longer treat a permission rule as approval. Claude will now ask before using the tools of newly set up servers unless the owner allows them. See [issue #85](https://github.com/AndreaBarghigiani/agent-workflows/issues/85).
- In a linked Git worktree, `mcp_configure check` and `plan` now read Claude approvals, permission rules and rejections from the main checkout's local settings as well as the worktree's own. Plans no longer propose an approval the main checkout already has, and a main-checkout rejection is named as something `apply` cannot lift. `apply` reads that file again and stops before writing anything if it now rejects the server or can't be read. Memory connection checks now treat every `disabledMcpjsonServers` rejection as immediate, including one in committed project settings or a tracked local file before workspace trust. See [issue #83](https://github.com/AndreaBarghigiani/agent-workflows/issues/83).
- In a linked Git worktree, Claude MCP discovery and the memory connection checks now use the main checkout's project record and both local settings files; `update plan` no longer reports every Claude entry as unknown merely because the checkout is a worktree. A prompt answer recorded in `~/.claude.json` now also counts only once the workspace is trusted. See [issue #72](https://github.com/AndreaBarghigiani/agent-workflows/issues/72).
- `update plan` no longer hangs when `.agents/mcp-requirements.json` is a named pipe or another unusual file, and `mcp_configure` reports a named pipe, broken link or directory in place of that file or of a Claude, Codex or Antigravity project file instead of calling it missing; `apply` never replaces one, and stops before writing anything when one appears after the plan or takes the place of a parent folder. Claude approvals recorded in untracked `.claude/settings.local.json` now count only once the workspace is trusted, while untracked local-settings rejections still apply. See [issue #73](https://github.com/AndreaBarghigiani/agent-workflows/issues/73).
- MCP guidance now says which entry answers when T3 and a client's project file use the same server name, with the tested client versions, and gives one missing-tool checklist that starts with the T3 registration. The T3 collision diagnostic names the effect for each colliding client and marks untested cases instead of applying one result to every client. See [issue #77](https://github.com/AndreaBarghigiani/agent-workflows/issues/77).
- Consumer-facing MCP configuration and harness-detection commands now use the pinned consumer dispatcher path, and validation rejects the library-only path in skills and consumer command docs. See [issue #57](https://github.com/AndreaBarghigiani/agent-workflows/issues/57).
- `mcp_configure check`, `plan` and `apply` now treat empty or whitespace-only Claude, OpenCode and Antigravity JSON/JSONC project files as zero registrations through the same narrow rule as `discover`; confirmed writes into empty canonical destinations produce valid JSON, alternate-only OpenCode projects still receive no-write manual paste actions, and malformed or undecodable files continue to block without being overwritten. See [issue #67](https://github.com/AndreaBarghigiani/agent-workflows/issues/67).
- `mcp_configure check`, `plan` and `apply` now recognize registrations in every OpenCode project file discovery reads (`opencode.json`, `opencode.jsonc`, `.opencode/opencode.json` and `.opencode/opencode.jsonc`); automated writes still target only `opencode.json`, while projects using only an alternate file get a no-write manual paste action and same-name overlaps are reported as file-naming conflicts. See [issue #49](https://github.com/AndreaBarghigiani/agent-workflows/issues/49).
- T3 readiness now reports local readiness separately from action registration: evidence-free checks pass with a prominent unverified warning, captured effective-action evidence can confirm registration by name or command independent of T3-derived IDs, and stale or absent registrations fail with the GUI import step. For a T3-enabled consumer using a null memory routing source, `--check` and `--prepare` now fail when the generated routing file is ignored or uncommitted; null sources are accepted only when that file is unignored, committed, clean and current, and update plans list registration evidence capture as a follow-up. See [issue #52](https://github.com/AndreaBarghigiani/agent-workflows/issues/52).
- `mcp_configure discover` now treats empty or whitespace-only JSON client configuration files as inspected sources with zero registrations, so an empty Antigravity user file no longer forces every T3 plan action into conflict; malformed files still block, and the T3 inventory diagnostic names the client and redacted source path. See [issue #51](https://github.com/AndreaBarghigiani/agent-workflows/issues/51).
- `mcp_configure check` now redacts registration endpoint hosts while keeping safe scheme, port and host-class facts; only URLs already declared in the tracked manifest remain nameable. Endpoint mismatch reporting and redacted `plan` placeholders are covered by regression tests for all supported clients.
- `mcp_configure plan` now represents owner-selected private source registrations as `<source_ref:client/registration>` placeholders, binds them to source-file digests, and resolves them only during `apply` without unredacting refreshed plans. Unsupported transport `type` values, whitespace-bearing or host-like command tokens, and `command_ref` commands with non-simple arguments are redacted across checkout-client and T3 check/plan output.
- Schemeless endpoint and non-simple credential-flag diagnostics no longer echo private endpoint text, and hidden remote `source_ref` endpoints now enforce the repository `.gitignore` boundary with redacted credential-material review diagnostics.
- Devin guidance and harness detection now distinguish T3 ACP exposure from Devin-owned and imported MCP configuration. The probe reports the confirmed project locations and documented user locations without treating shared files such as `.mcp.json` or `~/.claude.json` as Devin installation evidence, and agents report a missing T3 registration as unknown rather than absent. See [issue #55](https://github.com/AndreaBarghigiani/agent-workflows/issues/55).
- Manifest adoption now derives portable client-free service IDs, supports a validated optional decision `id`, uses `<service-id>-endpoint` for machine-local remote references instead of discovery-report `discovered-endpoint-N` positions, keeps colliding adopted IDs pending for an owner choice, and recognizes v0.4.0 `<client>-<id>` entries without duplicating them. The preview digest changes, so review a fresh preview rather than confirming one generated before this fix. Existing v0.4.0 manifests are not rewritten automatically; hand-correct an affected entry by removing the `<client>-` prefix from `id` and updating service-ID keys in `--mapping` and each machine descriptor's `registrations`; for a remote machine-local entry, replacing `discovered-endpoint-N` in `local_config_ref` with `<service-id>-endpoint` and renaming the matching `local_config_refs` key in each machine descriptor; for a stdio entry, keeping `command_ref` unchanged or, if renaming it to `MCP_COMMAND_<ID>`, renaming the matching environment variable or machine-descriptor key (`local_config_refs` / `env`) in the same edit; and optionally removing the client name from `purpose`. See [issue #48](https://github.com/AndreaBarghigiani/agent-workflows/issues/48).

## [0.4.0] - 2026-12-13

MCP discovery, portable configuration and supervised Gemini delivery.

### Added

- Use `mcp_configure harnesses` to identify installed MCP clients and their configuration locations without changing them. See harness detection and [PR #26](https://github.com/AndreaBarghigiani/agent-workflows/pull/26).
- Inventory existing MCP registrations, compare them with project requirements and adopt reviewed shared endpoints into a portable manifest. Keep personal selections local to the machine, choose from the service catalog and preview T3 changes offline before approving them. See [PR #36](https://github.com/AndreaBarghigiani/agent-workflows/pull/36).

### Fixed

- Agents following linked skills now resolve each reference from the physical directory of the Markdown file containing it, including nested references. Refresh updates the previous generated instructions and preserves owner customizations. See [PR #45](https://github.com/AndreaBarghigiani/agent-workflows/pull/45).
- `update plan` now previews managed link additions, retirements, policy changes and memory connection ownership cleanup. If the target changes how files are generated, the plan flags incomplete previews. Rerun it after adopting the pin and before refreshing. See [PR #46](https://github.com/AndreaBarghigiani/agent-workflows/pull/46).
- T3 verification now accepts empty environment and header maps returned for registrations that omitted them. Basic Memory registrations without a token are also supported. See [PR #37](https://github.com/AndreaBarghigiani/agent-workflows/pull/37), [PR #38](https://github.com/AndreaBarghigiani/agent-workflows/pull/38) and [PR #39](https://github.com/AndreaBarghigiani/agent-workflows/pull/39).

### Verified

- The [Antigravity guide](docs/antigravity.md) documents supervised Gemini implementation and independent review in T3 Code. A consumer refresh preserved owner settings, and a fresh worktree exposed linked and adopted skills. A bounded Basic Memory read succeeded with an explicitly approved temporary registration. Persistent access requires separate setup. See [PR #40](https://github.com/AndreaBarghigiani/agent-workflows/pull/40) and [PR #44](https://github.com/AndreaBarghigiani/agent-workflows/pull/44).

## [0.3.0] - 2026-11-30

Claude memory controls and issue triage.

### Added

- Memory-enabled Claude consumers can opt out of Claude Code auto memory per checkout with `setup_memory --claude-skills --claude-auto-memory off`. Updates preserve the opt-out, and `--check` reports drift and higher-priority overrides. See the [Claude setup guide](docs/claude.md#claude-auto-memory) and [PR #21](https://github.com/AndreaBarghigiani/agent-workflows/pull/21).
- Consumer installation and accepted update refreshes now finish by setting the clone-local `submodule.recurse=true` for Git worktree-root consumers, while `--check` verifies the exact value read-only. The setting is shared by the clone's worktrees, applies to every consumer submodule, stays out of `.gitmodules` and the index, and makes Git 2.56 recursion-aware commands — including on-demand submodule pushes by default — follow initialized submodule checkouts without initializing or moving them by itself.
- `triage-issues`: a read-only issue-triage skill that answers what can be worked on right now and how much human involvement each issue needs. It supports overview and autonomous-only modes selected from the request, reads a Projects-status-field or label scheme from the consumer's `AGENTS.md` with a disclosed all-open-issues fallback, applies an evidence-backed three-tier rubric, and ships with a supporting reference containing safe inspection patterns, output examples, and consumer `AGENTS.md` examples.
- `deliver-issue` now recognizes plan approval given explicitly in advance in the owner's request with stated limits, such as a scheduled task prompt. A material departure from those limits stops the issue and is reported rather than proceeding silently.

### Changed

- Memory-enabled consumers now tell agents in the always-loaded `AGENTS.md` block to save project decisions, findings and handoffs to Basic Memory, to report a note unsaved when Basic Memory is unavailable, and not to fall back to client-native memory. `setup_memory` recognizes the exact previous generated block as outdated, reports the repair in `--check`, and replaces only that block during normal setup and update while customized or malformed blocks still require reviewed migration.

## [0.2.1] - 2026-11-27

This version was prepared but never tagged or published. Its fix ships in 0.3.0.

### Fixed

- Fresh T3 worktrees can recreate selected no-auth Antigravity MCP registrations when a project opts in. Install and update planning report missing registration files, and setup preserves existing MCP configurations. See the worktree setup guide and [PR #7](https://github.com/AndreaBarghigiani/agent-workflows/pull/7).

## [0.2.0] - 2026-11-26

Run Antigravity Gemini delegates through T3 Code and align MCP services into Antigravity's workspace configuration.

### Added

- [Antigravity setup](docs/antigravity.md): an evidence-based guide to running Antigravity Gemini delegates through T3 Code's ACP integration. It covers provider, model and `thought_level` selection, Google sign-in routes, rule and skill discovery, harness worktrees, project `.agents/mcp_config.json` MCP servers, and the remaining gaps.
- `mcp_configure` (`configure-mcp`): added the opt-in `antigravity` client targeting `.agents/mcp_config.json` (`--clients antigravity`), aligning stdio (with inherited-environment credential prerequisites), no-auth remote (`serverUrl`), and OAuth remote services while reporting API-key/bearer remote services as `unsupported` because Antigravity does not expand environment references.

## [0.1.1] - 2026-11-25

Fit the generated T3 readiness action into T3 Code's script-ID limit.

### Fixed

- The generated T3 action id changes from `agent-workflows-checkout-readiness` to `agent-workflows-ready`: T3 limits script IDs to 24 characters and rejected the retired id when an entry carrying it reached a project update. `t3_readiness --configure-action` rewrites a retired-ID entry in place after the pin bump (plain, composed and Python-era entries), `update plan` lists the follow-up, and a generation-time check enforces the rule; import the action in T3 project settings after regeneration unless the project already registered it.

## [0.1.0] - 2026-11-24

Initial public snapshot of the agent-workflows library.

- The pinned workflow skills and the Node.js toolkit that installs, checks and updates them, behind a single TypeScript entry point (`bin/agent-workflows.ts`, Node.js 22.18 or newer). It includes the Basic Memory and MCP readiness and configuration helpers, optional T3 Code worktree setup and the read-only `update plan` command.
