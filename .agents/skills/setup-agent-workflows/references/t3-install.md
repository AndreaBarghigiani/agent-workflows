## Install in T3 Code

When T3 Code's tools such as `orchestrator_capabilities` are available (load a
deferred tool before calling it absent), derive the harness flags instead of
asking the owner to type them. The rest of this skill still applies.

Outside T3 Code (terminal, SSH, CI), skip this section: the explicit
`--codex-agents`, `--claude-skills` and `--memory` flags remain the documented
zero-code path, with no inventory query or harness question. Take that path too,
and say why, when the inventory cannot be read.

1. **Read the inventory** with `orchestrator_capabilities` (each provider's
   `providerInstanceId`, `driverKind`, `displayName`, `canRunChildTask` and
   `constraints`) and the T3 version with `t3_environment_read`
   (`serverVersion`).
2. **Map the providers** with the table and rules below, and show the result
   with the T3 version: detected harnesses and the flag each needs, unmapped
   providers and disabled ones.
3. **Ask one optional question** through T3's question flow: "Detected
   harnesses: <list>. Exclude any for this project?" Naming none, or declining
   to answer, keeps every detected mirror.
4. **Run the installer** and its `--check` with the flags of the harnesses that
   remain, plus the memory choice, recorded or asked as above. Keep the flag of
   any mirror the consumer already has; retiring one belongs to the
   [update drift check](../../update-agent-workflows/references/t3-drift-check.md#drift-check-in-t3-code).
5. **Align MCP services** by following the T3 Code alignment in
   [`configure-mcp`](../../configure-mcp/SKILL.md): read
   `.agents/mcp-requirements.json`, compare it with `t3_mcp_servers_read`,
   propose changes, apply only the entries the owner approves with
   `t3_mcp_server_update`, and report the sign-ins still needed. That skill owns
   the scope rules and caveats.
6. **Report** the T3 version, the harnesses detected, excluded and unmapped, the
   derived flags, the memory choice and the MCP outcome.

| Provider in `orchestrator_capabilities` | Installer flag | Reason |
| --- | --- | --- |
| `driverKind` `claudeAgent` | `--claude-skills` | Its children are Claude Code sessions, which read `.claude/skills`. |
| `driverKind` `codex` | `--codex-agents` | Its children are Codex sessions, which use `.codex/agents`. |
| `driverKind` `opencode` | none | Reads `.agents/skills` natively. |
| `driverKind` `grok` | none | No checkout artifacts; skipped. |
| `driverKind` `acpRegistry` with `displayName` `Devin` | none | No checkout artifacts; skipped. |
| `driverKind` `antigravity` | none | No checkout artifacts; skipped. |
| Anything else | none | Unmapped: report it and continue. |

- A provider whose `constraints` include `Provider instance is disabled.` is not
  detected.
- A flag needs at least one detected provider of its kind with
  `canRunChildTask: true`. Report a detected provider that cannot run child
  tasks, with its constraints, and derive nothing from it.
- Match only these fields, never model names: one harness can list another
  vendor's models.
- Never guess an unmapped or unknown provider into a row. Report its
  `providerInstanceId`, `driverKind` and `displayName`, and add no artifacts for
  it.

Choices are recorded as in any install: memory in the capabilities file and
harness mirrors as the links themselves, which later updates derive their flags
from. Exclusions are not stored. Another machine may detect a different set of
harnesses; say so in the report.
