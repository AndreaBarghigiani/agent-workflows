# MCP configuration migration and onboarding

How existing consumers move to `configure-mcp` and the consumer-owned
connection model of issue #107 without losing configuration, authorization
boundaries or in-flight work. This covers both the general manifest-driven
flow ([`configure-mcp`](../.agents/skills/configure-mcp/SKILL.md)) and the
Basic Memory opt-in it interoperates with
([project-scope client connections](memory/connections.md)).

## Ownership model

Every client connection file is exactly one of:

- **Generated** — rendered from the machine-local profile, git-ignored,
  recorded in `.agents/memory/connections.json`, and governed by
  generation-equality: a file the helper wrote may be regenerated only
  while it still equals what the helper wrote.
- **Consumer-owned** — git-tracked or otherwise hand-maintained. Generation
  never writes it. The check validates it through the alignment path and
  reports the two kinds distinctly.

A registration maps to the memory service when its name equals the
routing's `mcp_server` value or the endpoint-equivalence heuristic matches
(a different registration name is preserved). It is *aligned* when the
connection structurally satisfies the service: a remote http(s) endpoint
and a credential environment-variable NAME, resolved against the machine
connection profile when available. A tracked literal endpoint is validated
structurally when no profile exists. Authentication state is never
verified by these checks — it is always reported as unverified, and live
verification remains a separate authorized action.

## Existing #100 opt-ins

Consumers that opted into `[connection] clients = [...]` in the reviewed
routing input keep that selection verbatim; it is the same input the
alignment path reads. Nothing about the generated, git-ignored path
changes: missing files render, drifted recorded entries update, and
generation-equality still governs. A consumer that never opted in sees no
new behavior and no new checks.

## Manual/generated mixtures

The two ownership kinds mix freely — per client, not per file. A consumer
may keep Claude's `.mcp.json` tracked and consumer-owned while Codex and
OpenCode files stay generated and ignored. Reports label each client's
entry as generated or consumer-owned; unrelated servers sharing a tracked
file are neither touched nor judged. The existing shadow and duplicate
checks (home-scope entries, OpenCode layers, Claude approval state, Codex
trust) run for the mapped registration name in either ownership mode.

## Stale ownership

The ignored `.agents/memory/connections.json` record describes only what
the helper generated. A recorded entry whose file becomes tracked is
released — the file is consumer-owned and the record is pruned — so the
ownership record can never be used to claim write access to a tracked
file. A recorded entry in a deselected client's untracked file still
reports as a leftover for manual reconciliation; in a tracked file it
reports as consumer-owned instead of failing.

## Files becoming tracked

This is the reported regression: a consumer opted in, then tracked
`.mcp.json`, `opencode.json`, `.codex/config.toml` and
`.claude/settings.local.json` with a manually added `basic_memory_nas`
entry alongside unrelated servers. The check now accepts that file when
the entry is verifiably aligned — endpoint matching the machine profile
(or structurally valid without one), credential referenced by
environment-variable name, no literal values, not disabled. When it is not
verifiably aligned, the check fails non-zero with a targeted alignment
instruction: what to change, in which file, to which shape. It is never a
rewrite demand and never an automatic edit.

Tracked `.claude/settings.local.json` acceptance is verified against
synthetic fixtures: they prove the *helper* reads and writes the file
correctly, not that a given client version honors the entries it
contains. Operational approval behavior for tracked settings remains
unverified until a live qualification on an authorized machine — verify
that the deployed Claude Code version honors the written
`enabledMcpjsonServers`/`disabledMcpjsonServers` entries, and record the
client version plus evidence separately, per this issue's live-check
deferral.

Generation stays blocked for tracked files deliberately: a generated file
must stay git-ignored (it carries machine-local profile data and must not
hide existing project configuration), so "generate anyway" would either
commit machine-local details or overwrite reviewed content. Tracking the
file is the consumer's declaration of ownership; the helpers respect it
and validate instead of writing.

## Checkout-only agent-led boundary

`configure-mcp` writes only inside the checkout. Claude Code project
registration uses the root `.mcp.json`; Claude `local` and `user` scope write
`~/.claude.json` and are rejected for agent-led setup even when a scope label
sounds project-specific. The helper resolves the real destination itself and
refuses absolute or parent-escaping paths, symlinked parent directories that
escape the checkout, existing or dangling symlinks into `$HOME`, and symlink
loops before any write. Unsupported clients, and clients without verified
evidence of a compatible checkout-scoped configuration, are reported as
unsupported or unverified; pass any outside-helper proposal through
`plan --external FILE` (`evaluateExternalProposal`) so the same reviewed plan
records its evidence and status (`proposed`, `unverified`,
`rejected-outside-checkout`, `rejected-git-boundary` or `use-helper`) without
translating outside-helper clients. Any unverified or rejected external
proposal refuses `apply`.

OpenCode inspection covers the same four project files as discovery:
`opencode.json`, `opencode.jsonc`, `.opencode/opencode.json` and
`.opencode/opencode.jsonc`. Automated writes remain limited to
`opencode.json`: the helper keeps writing there when it already exists and
may create it only when no OpenCode project file exists. When only
alternate OpenCode files exist, a missing service becomes a no-write manual
paste action naming the exact redacted entry and the highest-precedence
existing destination file; the helper never rewrites those files or creates a
competing `opencode.json` beside them. Same-name registrations in two
project files are conflicts naming both files. Unreadable, malformed,
symlinked or outside-checkout OpenCode files never count as absent, and
`apply` re-checks the project-file slots before writing.

Empty or whitespace-only Claude, OpenCode and Antigravity project files count
as zero registrations, through the same rule as
[discovery](mcp-discovery.md). `check` and `plan` name each empty file in a
diagnostic. A confirmed write turns an empty `.mcp.json`, `opencode.json` or
`.agents/mcp_config.json` into valid JSON, and a file that changed after
planning is still refused. An empty OpenCode file counts as an existing file:
an empty `opencode.json` stays the write destination, also beside another
OpenCode file, and an empty alternate file on its own gets the manual paste
action. An empty `.claude/settings.local.json` means no recorded approvals.
A named pipe, directory or broken symbolic link at a client configuration
path or `.claude/settings.local.json` is reported by `check` and `plan`, and
`apply` never replaces it. If it appears after the plan was made, `apply` stops
before writing anything. A symbolic link to a regular file is read as that file.

In a linked Git worktree, `check` and `plan` also read the main checkout's
`.claude/settings.local.json`, as Claude does. Nothing here writes that file. If
it rejects a server, can't be read or links outside the main checkout, the
Claude actions it affects are `unsupported` until you fix it there. `apply`
reads it again, and stops before writing anything if the problem appeared after
the plan was made.

In `check` output, inspected remote registration endpoints keep only safe
facts — scheme, optional port and host classification — with the host rendered
as `<redacted-host>`. A host may be named only when the exact URL is declared
in the tracked `.agents/mcp-requirements.json`; endpoint mismatches are still
reported without printing the private registered host. Unsupported transport
`type` values are reported as `<redacted>` rather than echoed. Stdio executable
tokens are named only when they are simple bare executable names;
whitespace-bearing launch strings, paths, URLs, bare hostnames and IP addresses
render as `<redacted-command>`.

In plan output, machine-local endpoints declared through `local_config_ref`
stay redacted as `<local_config_ref:...>`. Owner-selected source registrations
are references too: a remote endpoint not exactly declared in the manifest, or
a stdio argv beyond a safe executable plus simple flags, appears as
`<source_ref:client/registration>`, and the plan records the source client
file's digest. OpenCode source references also carry the project file they
were read from, so apply does not silently follow a registration that moved
between OpenCode files. Hidden remote `source_ref` endpoints are
machine-local. When such a hidden URL carries userinfo, a query string or a
fragment, the plan emits a redacted diagnostic naming only those component
kinds so the owner reviews the source entry before applying. `apply`
re-reads that source registration from the checkout, resolves the
placeholder only in memory for the write payload, and refreshes a
still-redacted plan; a changed source file
makes the plan stale before any write. A `command_ref` command may remain
visible only when it is a safe bare executable followed by simple flags.
Paths, URLs, whitespace-bearing tokens, bare hostnames or IP addresses, host
arguments, `=`-valued flags and other non-simple arguments redact it as
`<command_ref:...>`; resolved `command_ref` commands are always marked
machine-local. `apply --machine FILE` resolves them only in memory for the
write payload; refreshed plans remain redacted.
Inside a Git repository, files receiving machine-local values must be
ignored by a repository `.gitignore` (commit it so fresh checkouts inherit
the rule) — the portable inputs are the tracked
`.agents/mcp-requirements.json` and a tracked `.gitignore` rule, not
committed machine-local values. This boundary covers hidden remote
`source_ref` endpoints as well as `local_config_ref` endpoints and resolved
`command_ref` commands. Tracked destinations, unignored
destinations, `.git/info/exclude`, and destinations ignored only by a global
Git excludes file are refused before writing. Hidden stdio `source_ref`
commands stay redacted in plan output; when they target a tracked or
unignored destination the plan warns that the hidden source needs review so
private arguments are not committed, while harmless stdio commands are not
blanket-refused. The same repository `.gitignore` boundary is enforced when
that stdio source-backed service declares `local_config_ref` or
`command_ref`. Outside a Git repository (`git_status: not-git`), Git
tracking and ignore checks are unavailable and reported as `not-git`.
Unrelated registrations and settings are preserved.

Reports keep three states distinct: registration, trust or approval, and
live project access. Registration or approval evidence never proves a live
read; live project access requires separate authorization and evidence.

## Fresh worktrees

Inherited tracked entries are validated through the same alignment path —
never rewritten from machine-local profiles. A missing or conflicting
tracked entry in a worktree fails the setup command with the targeted
alignment instruction; a worktree that restores only ignored generated
files renders them from that machine's profile as before. Prior alignment
metadata is not reusable write authorization: no persistent alignment
metadata exists — alignment decisions are per-invocation inputs recomputed
from the routing, the files and the machine profile on every run.

## Deselection and rollback

- **Deselect a client** by removing it from `[connection] clients`.
  Recorded generated leftovers are reported for manual removal — the
  helpers never delete client configuration. A deselected tracked file
  needs nothing: it was never written by the helper, and any stale
  ownership record for it is released.
- **Roll back the opt-in** by removing the `[connection]` table. The same
  leftover reporting applies. Consumer-owned entries remain valid client
  configuration after rollback; they simply stop being checked.
- **Roll back a configure-mcp apply** by reviewing the applied plan's diff
  and reverting the bounded edits it lists — the plan records every file
  and action it touched.

## Interrupted operations

All writes are atomic per file, and every write path preflights all
destinations first: a refusal — shadowing, unaligned consumer-owned
entries, conflicts, stale plans, a destination resolving outside the
project root — happens before anything is written.

A `configure-mcp` apply is *not* transactional across destination files:
a failure partway through (for example a filesystem error between
clients) leaves earlier destinations already changed. The plan file is
written back only after a fully successful apply, so a persisted plan
still records the pre-apply digests — rerunning it refuses as stale, by
design. Recovery is to run `check`, build a *fresh* plan against the
current files (work already applied now classifies as reuse), review,
record resolutions, confirm and apply.

For the generated-file helpers, the ownership record reflects only
completed writes, so rerunning the same command resumes where it
stopped.

## Metadata and schema compatibility

Alignment decisions, confirmed mappings, machine descriptors and plan
confirmations are per-invocation inputs — JSON files the owner supplies to
each command — never stored authorization. The only persisted records remain
the routing selection marker inside generated `.agents/memory/config.md`, the
generated-entry ownership record `.agents/memory/connections.json`
(git-ignored), the confirmed `configure-mcp` plan file the owner keeps for
review, and the versioned machine-local
[`mcp-selections.json`](mcp-selections.md) file outside every checkout. The
selections file records declined undeclared registrations and personal
services added through `mcp_configure add`; it is not alignment
authorization and never lives in a checkout.

## Which tool does what

- **`configure-mcp`** inspects the requirements manifest against `claude`,
  `codex`, `opencode` and opt-in `antigravity` and applies bounded, confirmed edits — it is the general
  alignment tool, including for tracked Basic Memory entries the check
  reports as unaligned. Its `add` command records an arbitrary
  owner-described service — a portable manifest entry on the project layer,
  or a machine-local personal selection on the personal layer — through the
  same previewed, digest-confirmed diff boundary before any client
  alignment.
- **`setup-basic-memory`** (and `setup_memory_connections.ts`) is Basic
  Memory's own profile-driven routing flow: it renders generated
  connection files and *validates* consumer-owned ones — it never edits
  tracked files.
- **`adopt-skills`** only consolidates skill copies; it does not inspect or
  change MCP configuration.
- **Routine installation/update** (`update-agent-workflows`) is
  configuration-preserving: it refreshes installed files and routing but
  does not create, delete or reclassify connection entries, and the check
  still runs afterwards under the same ownership model.

## Two-machine onboarding

Declare the requirements manifest (and the memory routing) once — both are
consumer-owned and portable. On each machine:

1. Create the machine-local connection profile once per OS account; it is
   never committed.
2. Run `setup_memory.ts --check` (or `setup_memory_connections.ts
   --check`) and `mcp_configure.ts check`; tracked consumer-owned entries
   validate structurally even before a profile exists, while generated
   entries need the profile.
3. Where alignment is wanted, review and apply a `configure-mcp` plan or
   edit the tracked entry per the emitted instruction.

Machine-side authentication stays per-machine: credential values, sessions
and approvals never transfer; each machine's client authenticates through
its own supported mechanism.

## Partial-completion reporting

Both tools report per client and per service what ran and what remains:
drift vs. consumer-owned-aligned vs. unknown-inspection per file, and the
specific prerequisite (machine profile, Codex trust, Claude approval) or
authorization step still open. A check result is local artifact state
only — it never asserts MCP connectivity, and an optional service's
failure leaves unrelated workflows usable.
