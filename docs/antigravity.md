# Antigravity through T3 ACP

**Supported for supervised single-issue implementation and independent
review through T3 Code.** Use a signed-in official ACP runtime and verify
the selected model in the target environment. Basic Memory is optional
and needs a working registration in the session.

This document is setup guidance for agents running Antigravity/Gemini
through T3 Code's Agent Client Protocol (ACP) integration. It is not a
consumer instruction file. Follow the shared
[client connection reference](../.agents/skills/setup-basic-memory/references/client-connection.md)
for inspect, reuse, conflict, and reporting rules; this page records
Antigravity-specific observations. Workflow policy stays canonical in the
installed skills; Codex TOML profiles in `.codex/agents` remain
Codex-specific and do not apply to Antigravity.

If an expected MCP tool is missing, use the shared [missing-tool checklist](../.agents/skills/setup-basic-memory/references/client-connection.md#missing-tool-checklist).

Scope is supervised single-issue implementation and review through T3
`delegate_task`. Native Antigravity orchestration, nested milestone
delivery, standalone `agy` CLI use, and automatic sign-in are out of scope.
Runtime verification refers to live sessions. Fixture verification covers
disposable local consumers. Example verification covers a manually mapped
launch. Documented and unverified paths have no live confirmation.

## Before launching a supervised task

1. Select the T3 environment that owns the checkout. Follow the
   [T3 provider setup](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md)
   to enable the official Antigravity ACP runtime there. For a personal
   subscription, sign in through the runtime’s native Google flow. See
   [Google’s clarification](https://discuss.ai.google.dev/t/conflicting-guidance-on-using-t3-code-with-personal-google-ai-subscriptions/197131/3).
   Keep API key and cloud billing routes separate.
2. Query `orchestrator_capabilities` in that environment. Match the exact
   provider instance, child-task permissions, model and option values.
   If a short listing omits a model, search the catalog before ruling it
   out. Ask the owner to resolve multiple matching instances, a disabled
   provider, a model that remains not listed or cannot launch, or an
   unsupported effort; absence from the list is not withdrawal evidence by
   itself.
3. For the example below, pass `implement.provider` as
   `target.providerInstanceId`, `implement.model` as `target.model`, and
   `implement.reasoning` as `target.options.thought_level` when advertised.
   For review, resolve the review role independently. Confirm the returned
   model and option, then check the child’s checkout and tool results
   before recording live support.

## How T3 runs Antigravity

- **Provider and runtime (runtime-verified):** `orchestrator_capabilities`
  advertises provider instance `antigravity` (driver `antigravity`),
  `canRunChildTask` and `canRunCrossProviderChildTask` true, no constraints.
  T3 starts "Antigravity ACP Server" `1.5.18` (`agy --version` `1.5.18`,
  via `mise`) with per-instance app-data directory
  `~/.t3/userdata/providers/antigravity/<instance-hash>/antigravity-acp`
  and config directory `.../config`.
- **Sign-in and auth routes (runtime-verified / unverified):** ACP
  `initialize` advertises `oauth-personal` ("Log in with Google"),
  `oauth-business` (Gemini Enterprise), `gemini-api-key` (Gemini Developer
  API), and `agent-platform` (Gemini Enterprise Agent Platform, formerly
  Vertex AI, with ADC) (runtime-verified). `t3-runtime-modes.json` records
  `authMethod: oauth-personal`, completed via T3's provider setup ACP login
  flow (`acp-login-*.log`) (runtime-verified). `gemini-api-key` and
  `agent-platform` are separately billed API/cloud routes and were not
  exercised (unverified). Standalone `agy models` reported "Please sign in",
  so T3's sign-in does not carry over to the standalone CLI
  (runtime-verified); the reverse is unverified.
- **Models and options (runtime-verified / unverified):** Selection happens
  in T3, not Antigravity config. `orchestrator_capabilities` advertises
  `gemini-4-neon` (Gemini 4 Neon) with `thought_level` in
  `low | medium | high | xhigh` (default `high`), plus
  `gemini-pro-orchestrator-neon` (Orchestrator (Neon)) and
  `gpt-oss-120b-medium` (GPT-OSS 120B (Medium)) with no advertised options
  (runtime-verified). Only `gemini-4-neon` was launched; `thought_level`
  `low`, `medium` and `high` were accepted (one child self-reported "Gemini 4 Neon
  (Low)") (runtime-verified), while internal effect is unverified.
- **Delivery profiles (documented):** Profile `reasoning` maps to T3's
  `thought_level` option at launch. Use the owner-directed
  [configure-delivery-profiles](../.agents/skills/configure-delivery-profiles/SKILL.md)
  skill to write `.agents/delivery-profiles.json` from live capabilities;
  see [delivery profiles](delivery-profiles.md). Never substitute targets
  silently:

```json
{
  "default": {
    "implement": {
      "provider": "antigravity",
      "model": "gemini-4-neon",
      "reasoning": "high"
    }
  }
}
```

- **Runtime modes (runtime-verified / unverified):** Advertised modes are
  `approval-required`, `auto-accept-edits`, `auto`, and `full-access`
  (runtime-verified). Child permission mode inherits from the parent by
  default — omit `runtimeMode` or pass `"inherit"`; see
  [deliver-issue](../.agents/skills/deliver-issue/SKILL.md) (documented).
  The November run used inherited `full-access`. The December probe
  explicitly requested `approval-required`.

## Workflow discovery (runtime-verified)

Verified in fresh `gemini-4-neon` children (`delegate_task`):

- **Shared checkout (`thought_level: low`):** Root `AGENTS.md` was present
  in startup context (`<user_rules>`) and quoted verbatim. The startup
  skills catalog listed all 16 project `.agents/skills` entries
  (`<root>/.agents/skills/<name>/SKILL.md`), six built-ins under
  `.../antigravity-acp/builtin/skills` (`agy-customizations`,
  `antigravity-guide`, `conversations`, `run-workflow`, `swarm_monitor`,
  `swarm_pane`), and three user skills from `.../config/skills`
  (`diagnose-crash`, `omarchy`, `omarchy-app`). Explicit reads of
  `implement-issue` frontmatter and reference-only `tailscale-web-dev`
  (`distribution: reference-only`), plus `gh auth status` and
  `gh issue view 4`, succeeded. No discovery adapter was needed. Because
  this repo is the library itself, `.agents/skills` holds real directories;
  the separate consumer exercise below covers links and adopted skills.
- **Worktree (`isolation: "worktree"`, `thought_level: medium`):** T3
  created `~/.t3/worktrees/agent-workflows/t3-<id>` on a new branch at the
  parent commit with a clean tree and kept lifecycle ownership. Root
  `AGENTS.md` and all 16 project skills auto-discovered from the worktree
  path; `gh issue view 4` worked; `npm ci`, `node scripts/validate.ts`,
  `npx tsc --noEmit`, and `node --test` (551 pass, 0 fail on Node v24.22.3)
  all exited 0. `t3_readiness --project . --check` exited 1 twice with
  `Missing path: .../.agent-workflows-t3.json` because this library is not
  a readiness consumer (deterministic check runtime-verified; generated
  [T3 checkout readiness](t3-checkout-readiness.md) action on a real
  consumer worktree unverified).

## Configuration locations and precedence

- `~/.t3/userdata/providers/antigravity/<instance-hash>/antigravity-acp`:
  per-instance app-data, built-in skills, and logs (runtime-verified).
- `~/.t3/userdata/providers/antigravity/<instance-hash>/config`:
  `config/skills` symlinks to `~/.gemini/config/skills`;
  `config/mcp_config.json` was empty (0 bytes) on this host
  (runtime-verified).
- `t3-runtime-modes.json`: records `authMethod: oauth-personal`
  (runtime-verified).
- `.agents/mcp_config.json`: project MCP config honored by ACP for a local
  stdio fixture (runtime-verified; see Shared MCP).
- **Precedence (unverified):** No global or built-in skill shared a name
  with a project skill, so same-name shadowing precedence is unverified.
- **Startup warning (runtime-verified / effect unverified):** Every ACP
  start logged `"Not reloading plugin MCP servers: cannot get the signed-in
  user ... You are not logged into Antigravity"` despite working T3 OAuth
  model calls; effect is unknown (plugin MCP servers were not used).

## Shared MCP

- **November 2026 (runtime-verified):** Every child received T3's `t3-code`
  server (`mcp_t3-code_*`) as an eager ACP session MCP server (log:
  `"Preloading 1 MCP servers of the session"`). No other user MCP server was
  configured in T3 or `config/mcp_config.json`.
- **December 2026 (startup only):** Gemini listed both `t3-code` and a
  T3-registered authenticated remote as lazy servers. The checkout had no
  project MCP file and the instance MCP file was empty. This suggests T3
  shared the registration. No remote tool was called, so authentication
  and effective access remain unverified.
- **T3 registration and same-name project-file behavior (issue #43,
  runtime-verified):** With T3 0.1.16 and Antigravity client 1.5.30 on
  macOS, a server registered only in T3 was listed and callable in a fresh
  session. When the same exact name was in T3 and the project file, both
  entries stayed: the plain name was the project file's entry, and T3's copy
  was `<name>_<hash>`; user-level files were not tested. See the shared
  [same-name results](../.agents/skills/setup-basic-memory/references/client-connection.md#same-name-registrations-in-t3-sessions).
- **Missing-server error (issue #43, runtime-verified):** Antigravity also
  answers `tool <tool> is not enabled for server <name>` for a server that
  is not registered. Treat that error as ambiguous: check whether the server
  is registered instead of reading it as evidence that an existing server is
  disabled.
- **Project `.agents/mcp_config.json` (runtime-verified):** A disposable
  stdio fixture (`aw-fixture`, read-only `fixture_ping`, no credentials)
  logged `server/discover`, `initialize`, `notifications/initialized`, and
  `tools/list` at startup, and a stdio fixture saw variables inherited from
  the environment T3 launches Antigravity with. Remote Streamable HTTP via
  `serverUrl` was runtime-verified with a local fixture on `127.0.0.1`;
  header values arrived literally, and `${VAR}`, `$VAR`, and `{env:VAR}`
  were passed literally without expansion in args, env, and headers
  (verified with Antigravity ACP `1.5.18`). Project MCP tools reach the
  model lazily through `call_mcp_tool` rather than an eager namespace. Of
  7 fresh sessions with a project fixture, 5 reached the tools (after an
  initial 15–20 s wait; one only on a re-check after about 40 s; in one, a
  remote server was visible at turn start and the stdio server only after
  the wait). In the other 2, ACP had spawned the server, but the child
  reported `call_mcp_tool` absent. Briefs should tell Antigravity
  children to look via `call_mcp_tool` and wait and re-check before
  concluding a project MCP server is missing; this is an upstream timing
  limitation (Antigravity ACP `1.5.18`).
- **Worktree registration setup:** A project can explicitly select no-auth
  remote registrations for its existing T3 creation action to restore. See
  [T3 worktree setup](t3-checkout-readiness.md#recreate-an-antigravity-mcp-registration).
- **`configure-mcp` support (documented / runtime-verified):**
  [configure-mcp](../.agents/skills/configure-mcp/SKILL.md)
  (`mcp_configure --clients antigravity`) aligns stdio, no-auth remote, and
  OAuth remote services from
  [`.agents/mcp-requirements.json`](mcp-requirements.md) into
  `.agents/mcp_config.json` under the check-only default and redacted-plan
  confirmation flow. Stdio credentials are reported as inherited-environment
  prerequisites (no `env` block is written), and the safety gate refuses
  writing or activating (`add`, `replace`, `reenable`) entries that carry
  `${VAR}`, `$VAR`, or `{env:VAR}` references, known secrets, unsafe URL
  components (userinfo, query strings, fragments), or literal `headers`/`env`
  entries, using redacted name/position diagnostics. No-op reuse of an
  already-enabled, matching, owner-written entry is allowed even when it
  carries literal headers or literal `env` values—writing and activating
  nothing, and reporting `auth-unverified` with header and `env` names
  only—unless the entry contains unexpanded reference syntax (`${VAR}`,
  `$VAR`, `{env:VAR}`) in command, args, `env`, URL, or headers, or the
  manifest declares an API-key/bearer remote service, which stays
  `unsupported` because Antigravity does not expand environment references
  (verified `1.5.18`: `${VAR}`, `$VAR`, and `{env:VAR}` arrive literally in
  args, env, and headers) and the toolkit never writes literal secrets. An
  empty or whitespace-only `.agents/mcp_config.json` is readable as zero
  registrations and can receive a confirmed write; malformed or undecodable
  files remain unreadable and are never overwritten.

## Basic Memory

Client MCP configuration and project routing stay separate:

- The November probe found no Basic Memory server. On December 12 the
  coordinator could reach Basic Memory, but the project lookup for
  `agent-workflows` returned `Project not found`. Coordinator access does
  not establish Gemini access. Verify the consumer’s intended project
  and live tool schemas in the child before a bounded read. Capture and
  resume require separate write approval in a disposable project.
- Like Devin and Grok, `antigravity` is not a valid `clients` selection for
  [project-scope connection generation](memory/connections.md) (documented).
- A memory-declined consumer needs no Antigravity-side memory configuration
  or live MCP access for installation, as exercised by the
  [consumer integration tests](../tests/test_consumer_integration.test.ts).

## Capability coverage

| Capability | Status | Observed result / notes |
| --- | --- | --- |
| T3 `delegate_task` (`gemini-4-neon`) | Runtime-verified | Launch accepted `low`, `medium` and `high`. Internal effort remains unverified. |
| Delivery profiles (`reasoning` map) | Example verified | Manually mapped the example to a live task. Consumer profile selection remains unverified. |
| Root `AGENTS.md` & project skills | Runtime-verified | Discovered 17 library skills and, separately, linked and adopted skills in a consumer. |
| Reference-only skill pointers | Runtime-verified | Explicit read of `tailscale-web-dev` frontmatter succeeded. |
| Harness worktree (`isolation: "worktree"`) | Runtime-verified | T3 owns lifecycle; discovery & validation suite ran. |
| T3 checkout-readiness consumer action | Partial | Readiness passed in a consumer and a fresh T3 worktree had the expected pin and routing. Direct bootstrap tested in fixtures. Automatic action execution was not traced. |
| GitHub CLI (`gh`) reads | Runtime-verified | `gh auth status` and `gh issue view 4` succeeded. |
| Local stdio `.agents/mcp_config.json` | Runtime-verified | Inherited env verified; lazy via `call_mcp_tool`; reached in 5 of 7 sessions, one only after ~40 s (ACP `1.5.18` timing limit). |
| Remote/auth MCP & `configure-mcp` | Runtime-verified / partial | Streamable HTTP `serverUrl` verified on `127.0.0.1` (no env expansion, literal headers); `configure-mcp --clients antigravity` aligns stdio, no-auth remote, and OAuth remote, and reports API-key/bearer remote `unsupported`; conflict and isolation checks passed in fixtures only. |
| Basic Memory | Runtime-verified read | An approved temporary registration enabled a bounded search. Persistence and writes remain unverified. |
| Consumer refresh | Runtime and fixture verified | Advancing the submodule pin added a skill and profile while preserving owner profiles, adapters, adopted skills, memory choices and MCP configuration. |
| Supervised implement & review delivery | Runtime-verified | Issue #4: Gemini implemented this guide (Codex-reviewed) and reviewed a separate README change. |

## Untested

- Same-name skill shadowing precedence and launch from a consumer profile.
- Generated T3 checkout-readiness action on a real consumer worktree.
- Project-file remote MCP with credential references (blocked by no env
  expansion), live OAuth login, and instance isolation.
- Same-name registration behavior outside the tested project-file exact-name
  case, including user-level files.
- Persistent Basic Memory registration across worktrees, capture and resume.
- `gemini-pro-orchestrator-neon`, `gpt-oss-120b-medium`, and internal
  effect of `thought_level` values.
- `oauth-business`, `gemini-api-key`, `agent-platform`, and standalone
  `agy` CLI sign-in carrying into T3.
- `auto-accept-edits`, `auto`, plan interaction mode,
  and Antigravity as parent thread.
- Windows. macOS and other T3 builds remain untested for supervised delivery;
  issue #43 covered only MCP registration behavior on macOS with T3 0.1.16.

## Evidence

### Consumer validation at toolkit revision `719e34f`

A real consumer refreshed the pin and installed managed skills. Hashes of
delivery profiles, adoption lock, MCP registrations, capability choices and
T3 settings stayed unchanged. A second refresh produced no tracked changes.
That revision missed some changes in the preview. With the
[updated planner](https://github.com/AndreaBarghigiani/agent-workflows/pull/46),
rerun the plan after adopting the pin and before refreshing to resolve
any preview marked incomplete because the target generators changed.

In a fresh T3 worktree, Gemini loaded the root rules before the Gemini
pointer and discovered the linked triage skill and adopted memory skill.
Gemini implemented a temporary checkout check and Claude independently
verified it. This confirms the resulting state, not which action produced it.

The four memory skills matched the owner-confirmed Basic Memory package
release `v1.0.0`. After an approved temporary checkout registration, the
startup list still omitted Basic Memory. Gemini inspected the cached
`bm_search` schema and successfully requested one result in the intended
project. Verify access with an authorized bounded read before diagnosing
a missing server ([#43](https://github.com/AndreaBarghigiani/agent-workflows/issues/43)).
The registration and temporary ignore rule were removed after the test.

### Linked references after refreshing from v0.3.0

Resolve each relative link from the physical directory of the Markdown
file containing it. For nested references, use the directory of the
reference file itself. If a target is missing, report its resolved path.
In a [separate upgrade test](https://github.com/AndreaBarghigiani/agent-workflows/issues/41#issuecomment-7669052364),
Gemini followed both project and Claude adapter links to the pinned
consumer checks and the nested Codex guide despite same-named files
in the consumer.

### Library probes

- 2026-12-12, Linux, T3-created library worktree at `e98be3d`. The
  coordinator parsed the example above and passed `thought_level: high`
  to the `antigravity` instance. T3 reported `gemini-4-neon-high` for the
  requested `gemini-4-neon`. The local `agy --version` was 1.5.29. The
  running ACP server version was not independently established.
  The child saw the root rules and all 17 project skills at startup,
  read `implement-issue` and its consumer checks reference, and ran
  `gh issue view 4 -R AndreaBarghigiani/agent-workflows --json title,state`
  successfully. The worktree remained clean. This exercised library files
  directly, without a consumer pin or generated readiness action.
- In that session, Basic Memory was absent from the startup server list.
  `t3-code.tool_search` returned no matches. The runtime rejected
  `bm_read` with a "not enabled for server" error before and after a
  40-second wait. Issue #43 shows that this error also appears when the
  server is not registered, so it does not prove a registered server was
  disabled. Cached schemas did not establish access. No memory content was read.
- 2026-11-26, Linux, the T3 build used for issue #4 validation, Antigravity
  ACP Server `1.5.18` (`agy --version` `1.5.18` via `mise`).
- `orchestrator_capabilities` recorded `antigravity` / `antigravity`,
  cross-provider child tasks, four runtime modes, and three models.
- Shared-checkout and worktree children verified discovery, explicit reads,
  `gh`, `npm ci`, `node scripts/validate.ts`, `npx tsc --noEmit`,
  `node --test` (551 pass, 0 fail on Node v24.22.3), and deterministic
  `t3_readiness --project . --check` exit 1 on the library checkout.
- Disposable `.agents/mcp_config.json` stdio and local `127.0.0.1`
  Streamable HTTP (`serverUrl`) fixtures verified ACP discovery, inherited
  stdio environment, literal header/arg/env handling (no `${VAR}`, `$VAR`,
  or `{env:VAR}` expansion in Antigravity `1.5.18`), and lazy `call_mcp_tool`
  availability (5 of 7 fresh sessions reached the tools, one only after a
  ~40 s re-check; in 2 the server was spawned but not exposed).
- End to end: `mcp_configure check`, `plan` and `apply --confirm` with
  `--clients antigravity` wrote a stdio and a `serverUrl` entry into
  `.agents/mcp_config.json` (a re-run wrote nothing), and a fresh
  `gemini-4-neon` session called both through `call_mcp_tool`.
- Issue #4 delivery: `gemini-4-neon` (`thought_level: high`) implemented
  this guide, and Codex `gpt-6.1-sol` reviewed it independently; its one
  finding (this claim was stated before the reviews finished) was fixed.
  `gemini-4-neon` (`thought_level: medium`) reviewed the separate README
  pointer change as reviewer and approved it with no findings.

## Gaps

- Authenticated remote services requiring credential references remain
  unsupported in the generated project file (`configure-mcp --clients antigravity` reports
  them `unsupported`) because `.agents/mcp_config.json` does not expand
  `${VAR}`, `$VAR`, or `{env:VAR}` (verified `1.5.18`); conflicts involving
  these unsupported authenticated remote entries and instance isolation are
  not live-tested.
- Project MCP tools appear lazily via `call_mcp_tool`, not eagerly, and
  exposing them has an upstream timing limitation in Antigravity ACP
  `1.5.18` (tools reached the model in 5 of 7 sessions, one only after a
  ~40 s re-check); briefs
  should tell children to wait and re-check before concluding a project MCP
  server is missing.
- ACP startup logs a plugin-MCP "not logged into Antigravity" warning
  despite working T3 OAuth calls; plugin MCP impact is unknown.
- For Basic Memory, `antigravity` is not a
  valid `clients` selection for connection generation.
- Same-name precedence outside the tested project-file exact-name case and
  automatic readiness action execution remain unverified.
- T3's OAuth sign-in does not carry over to standalone `agy`.
