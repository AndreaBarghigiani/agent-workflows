# Changelog

All notable changes to agent-workflows are documented here. This project uses
semantic versioning; see [Release versioning](docs/skill-distribution.md#release-versioning).

This is the public home of the library. It continues work earlier maintained in a
private repository, whose own changelog records those releases; version
numbering restarts here.

## [Unreleased]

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

- Fresh T3 worktrees can recreate selected no-auth Antigravity MCP registrations when a project opts in. Install and update planning report missing registration files, and setup preserves existing MCP configurations. See the [worktree setup guide](docs/t3-checkout-readiness.md#recreate-an-antigravity-mcp-registration) and [PR #7](https://github.com/AndreaBarghigiani/agent-workflows/pull/7).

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
