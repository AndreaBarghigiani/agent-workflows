# Consumer lint and formatting checks

The consumer owns its tooling and required checks. These workflows support any
configured tools, including ESLint/Prettier, Biome, Oxlint/Oxfmt, and tools for
other languages. They do not prescribe a package manager, script name, working
directory, or new tool.

## Declare checks where project rules already live

Use the consumer's existing root or path-specific `AGENTS.md` and engineering
documentation to identify required lint and format validation, formatting writes,
and their execution context and scope. Reference existing task definitions and
tooling configuration rather than copying flags, file patterns, or tool settings.
If commands are already documented, link that section. No new manifest, local
tracker, or duplicated tool configuration is needed.

A declaration can say: “Required lint and read-only format validation are the
commands in our engineering guide's Checks section. Run them in the documented
context and scope using the existing task definitions and tool configuration.
Apply the documented formatter to assigned changes before validation.” The linked
section must resolve to executable commands, not just tool names. Consumers can
also explicitly state that no lint or format tool is configured for a scope.

## Discover and pass the applicable commands

Read consumer instructions, relevant project documentation, and tooling
configuration for the affected paths. Inspect existing scripts, task definitions,
config files, and locally available tool documentation as needed to resolve the
actual invocations. Include path-specific rules, exclusions, and required
whole-project checks. A configured tool is not evidence that it ran; an absent
package script is not evidence that no tool is configured.

Resolve conflicting declarations or unknown invocations rather than guessing a
pass, inventing script names, installing tools, or weakening required scope.
Coordinators pass exact commands, working directory or other execution context,
required scope, and source references to both roles. Implementation receives the
formatting command and validation commands; review receives read-only validation
commands and the revision to check. Combined lint/format commands are acceptable
when they cover the required checks without writes during review.

Implementers format assigned changes and pass configured lint/format validation
before verified handoff. Reviewers independently execute applicable validation on
the reviewed revision without autofixes, formatting writes, or installations.
Read-only here means validation must not rewrite source, configuration, or the
reviewed diff. Resolve supported check-only modes from existing tooling guidance;
if no read-only mode is available, report that limitation. Advisory analysis stays
advisory unless consumer rules make it mandatory.

## Keep generated and vendored files out of formatters

A consumer checkout can contain two kinds of toolkit artifacts: generated
files, whose bytes a helper owns, and vendored links or copies, whose content
comes from the pinned toolkit or an upstream skill installer. Reformatting them
creates noise and can make a later readiness check report generated-content
drift. When a repository-wide formatter is configured,
give the owner the paths below to exclude. Never edit the consumer's formatter
configuration as part of setup or update.

The inventory is repository-relative. A trailing `/` means the directory and
everything under it; the other entries are files or symlinks. Rows marked
"format normally" are documented here because setup writes their first or
tracked copy, but the owner edits their content, so they are not formatter
exclusions.

| Path | Kind | Written by | Formatter |
| --- | --- | --- | --- |
| `.agent-workflows/` | vendored library | the pinned toolkit checkout added by the consumer; setup does not write it, but generated links target it and formatters can traverse it | exclude; substitute the consumer's actual library path when it differs |
| `.agent-workflows-capabilities.json` | generated | `install.ts` records the Basic Memory choice | exclude |
| `.agent-workflows-t3.json` | generated | `t3_readiness.ts --record-choice` | exclude |
| `.agent-workflows-t3.mjs` | generated | `t3_readiness.ts --configure-action` copies the pinned launcher | exclude |
| `t3.json` | generated/merged | `t3_readiness.ts --configure-action`; owner actions are preserved, but the helper rewrites the JSON document when the managed action changes | exclude |
| `.agents/mcp_config.json` | generated/merged | `setup_antigravity_mcp.ts` or a confirmed `mcp_configure` apply; unrelated owner settings are preserved, but helper writes canonically serialize the document | exclude |
| `.agents/memory/config.md` | generated | `setup_memory.ts` renders it from reviewed routing; tracked in the shared-routing model | exclude |
| `.agents/memory-routing.md` | generated copy | `t3_readiness.ts --reconcile-routing-source` keeps it byte-identical to generated routing when this source is used | exclude |
| `.agents/delivery-profiles.json` | generated once | `install.ts --delivery-profiles` creates `{}`, then the consumer owns and edits it | format normally |
| `.agents/memory/config.toml` | copied reviewed input | `setup_memory.ts` installs the reviewed routing input; tracked only when the consumer shares it | format normally |
| `.agents/skills/add-secret`, `.claude/skills/add-secret` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/adopt-skills`, `.claude/skills/adopt-skills` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/configure-delivery-profiles`, `.claude/skills/configure-delivery-profiles` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/configure-mcp`, `.claude/skills/configure-mcp` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/cut-release`, `.claude/skills/cut-release` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/deliver-issue`, `.claude/skills/deliver-issue` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/deliver-milestone`, `.claude/skills/deliver-milestone` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/implement-issue`, `.claude/skills/implement-issue` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/inventory-delivery-capabilities`, `.claude/skills/inventory-delivery-capabilities` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/reconcile-issues-after-merge`, `.claude/skills/reconcile-issues-after-merge` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/review-issue`, `.claude/skills/review-issue` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/setup-agent-workflows`, `.claude/skills/setup-agent-workflows` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/setup-basic-memory`, `.claude/skills/setup-basic-memory` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/shape-issue`, `.claude/skills/shape-issue` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/triage-issues`, `.claude/skills/triage-issues` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.agents/skills/update-agent-workflows`, `.claude/skills/update-agent-workflows` | vendored links | `install.ts` links the pinned toolkit skill when included by the toolkit or memory choice | exclude |
| `.codex/agents/issue-implementer.toml` | vendored link | `install.ts --codex-agents` or T3 preparation links the pinned profile | exclude |
| `.codex/agents/issue-reviewer.toml` | vendored link | `install.ts --codex-agents` or T3 preparation links the pinned profile | exclude |
| `skills-lock.json` | vendored metadata | the upstream Skills CLI records the installed Basic Memory skill refs when the owner installs them | exclude when committed |
| `.agents/skills/memory-notes/`, `.claude/skills/memory-notes` | vendored copy/link | the upstream Skills CLI installs Basic Memory skill content and harness links when the owner asks | exclude when committed |
| `.agents/skills/memory-capture/`, `.claude/skills/memory-capture` | vendored copy/link | the upstream Skills CLI installs Basic Memory skill content and harness links when the owner asks | exclude when committed |
| `.agents/skills/memory-continue/`, `.claude/skills/memory-continue` | vendored copy/link | the upstream Skills CLI installs Basic Memory skill content and harness links when the owner asks | exclude when committed |
| `.agents/skills/memory-schema/`, `.claude/skills/memory-schema` | vendored copy/link | the upstream Skills CLI installs Basic Memory skill content and harness links when the owner asks | exclude when committed |

Do not add owner-edited configuration merely because a helper can write it:
`AGENTS.md`, `CLAUDE.md` and `.gitignore` are existing owner files with managed
edits; `.mcp.json`, `.codex/config.toml`, `opencode.json` and
`.claude/settings.local.json` are client configuration. Memory connection
generation writes `.mcp.json`, `.codex/config.toml` and `opencode.json` only as
ignored, untracked files; once any client file is tracked it is consumer-owned.
`.agents/mcp-requirements.json` and
`.agents/antigravity-mcp.json` are reviewed inputs, not generated output.
`.agents/memory/connections.json` is helper state and is git-ignored.

### Formatter examples

Biome 2 uses negated force-ignore globs in `files.includes`; `!!` also keeps
the scanner from indexing the path. The VCS setting makes Biome honor the
consumer's `.gitignore`, which covers generated machine-local connection files.
This complete example uses the exclusion rows above. Directory rows drop their
trailing `/`, which Biome does not need in order to exclude the directory tree:

```json
{
  "vcs": {
    "enabled": true,
    "clientKind": "git",
    "useIgnoreFile": true
  },
  "files": {
    "includes": [
      "**",
      "!!.agent-workflows", "!!.agent-workflows-capabilities.json", "!!.agent-workflows-t3.json",
      "!!.agent-workflows-t3.mjs", "!!t3.json",
      "!!.agents/mcp_config.json", "!!.agents/memory/config.md",
      "!!.agents/memory-routing.md", "!!.agents/skills/add-secret",
      "!!.claude/skills/add-secret", "!!.agents/skills/adopt-skills",
      "!!.claude/skills/adopt-skills", "!!.agents/skills/configure-delivery-profiles",
      "!!.claude/skills/configure-delivery-profiles", "!!.agents/skills/configure-mcp",
      "!!.claude/skills/configure-mcp", "!!.agents/skills/cut-release",
      "!!.claude/skills/cut-release", "!!.agents/skills/deliver-issue",
      "!!.claude/skills/deliver-issue", "!!.agents/skills/deliver-milestone",
      "!!.claude/skills/deliver-milestone", "!!.agents/skills/implement-issue",
      "!!.claude/skills/implement-issue", "!!.agents/skills/inventory-delivery-capabilities",
      "!!.claude/skills/inventory-delivery-capabilities", "!!.agents/skills/reconcile-issues-after-merge",
      "!!.claude/skills/reconcile-issues-after-merge", "!!.agents/skills/review-issue",
      "!!.claude/skills/review-issue", "!!.agents/skills/setup-agent-workflows",
      "!!.claude/skills/setup-agent-workflows", "!!.agents/skills/setup-basic-memory",
      "!!.claude/skills/setup-basic-memory", "!!.agents/skills/shape-issue",
      "!!.claude/skills/shape-issue", "!!.agents/skills/triage-issues",
      "!!.claude/skills/triage-issues", "!!.agents/skills/update-agent-workflows",
      "!!.claude/skills/update-agent-workflows", "!!.codex/agents/issue-implementer.toml",
      "!!.codex/agents/issue-reviewer.toml", "!!skills-lock.json",
      "!!.agents/skills/memory-notes", "!!.claude/skills/memory-notes",
      "!!.agents/skills/memory-capture", "!!.claude/skills/memory-capture",
      "!!.agents/skills/memory-continue", "!!.claude/skills/memory-continue",
      "!!.agents/skills/memory-schema", "!!.claude/skills/memory-schema"
    ]
  }
}
```

Prettier uses gitignore syntax in `.prettierignore`. Copy every path marked
"exclude" in the table unchanged, one per line. The same list therefore starts:

```text
.agent-workflows/
.agent-workflows-capabilities.json
.agent-workflows-t3.json
.agent-workflows-t3.mjs
t3.json
```

Oxfmt uses gitignore-style patterns in its configuration's `ignorePatterns`
array, resolved relative to that configuration file. Use the same paths as the
Prettier list:

```json
{
  "ignorePatterns": [
    ".agent-workflows/",
    ".agent-workflows-capabilities.json",
    ".agent-workflows-t3.json",
    ".agent-workflows-t3.mjs",
    "t3.json"
  ]
}
```

The abbreviated Prettier and Oxfmt blocks show syntax only; apply every
exclusion row from the inventory, including the toolkit links and any committed
upstream memory skills.

## Evidence and approval

Record evidence in the existing implementation/review handoff and authorized
issue record, not a separate tracker. For each check, report:

- Exact command and execution context, checked revision (including any uncommitted
  diff), and file/workspace/project scope.
- Actual result and exit status, or skipped/unavailable status with its reason.
- Whether the check is required, and any missing verification.

Distinguish “no tool configured for this scope” (supported by inspected sources)
from “configured but not run” (with the reason, such as missing dependencies,
unavailable execution environment, or an unknown safe command). Neither is a
successful execution. If no tool is configured and none is required, report that
fact without adding one; follow documented style. If project rules require a check
whose configuration or command is missing, report a mandatory verification gap.
Failed or unperformed mandatory checks prevent verified approval, closure
readiness, and a verified issue outcome comment. Unrelated existing failures
still require disclosure and do not authorize broad cleanup or a claimed pass.

Reuse a role's valid evidence when the relevant revision, checked scope, tool
configuration, dependencies, and other verification inputs are unchanged. An
implementer's run never substitutes for the reviewer's independent run. Once
both have run, a coordinator need not repeat them just to hand off. Changes to
reviewed code or relevant verification inputs require affected checks and review
again; unchanged evidence can be retained. Follow stricter consumer rerun rules.
