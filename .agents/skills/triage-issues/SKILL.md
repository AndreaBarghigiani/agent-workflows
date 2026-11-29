---
name: triage-issues
description: "Classify one repository's open issues by the human involvement they need right now, using read-only evidence. Use when asked what can be worked on, either as an overview or as autonomous-only triage."
---

# Triage issues

Answer one question: **what can be worked on right now, and how much human involvement does each issue need?** The result is evidence for a person or caller to act on; it is never a delivery plan.

## Hard boundaries

- Stay strictly read-only. Make no comments and no label, status, Projects-field, assignee, or milestone changes. Create no branches or pull requests, delegate to no one, never invoke [`deliver-issue`](../deliver-issue/SKILL.md) or [`shape-issue`](../shape-issue/SKILL.md), and write no local state file. Repeated runs are naturally idempotent.
- Triage exactly one repository per run, resolved from the checkout remote or explicit project context. Cross-repo triage is one invocation per repository.
- Include no per-run cap, issue-selection policy, delivery procedure, or scheduling behavior. Those belong to the caller.
- Do not infer anything from cron or schedule context. Both modes behave identically when invoked by hand, from a paused schedule triggered manually, or on a timer.

## Inputs and access

1. Select the mode only from the request:
   - **overview** (default): report every tier with suggested next steps, and mark in-progress and parent items.
   - **autonomous-only**: report only the `autonomous` tier, ranked.
2. Read the consumer root `AGENTS.md`, relevant project and engineering docs, and the configured Basic Memory project for project decisions when memory routing is available. Configured `gh` is a prerequisite for this shared GitHub issue workflow; follow the [integration guidance](../../../docs/integrations.md).
3. Read the issue status scheme declared in the consumer root `AGENTS.md`:
   - a GitHub Projects status field: owner, project number, field name, which values count as ready or backlog, and optional priority ordering; or
   - labels: which labels count as ready or backlog, and optional priority ordering.
   When no status scheme is declared, triage all open issues and explicitly disclose that fallback.
4. Disclose access and context gaps rather than guessing: missing or unauthenticated `gh`; missing `read:project` (or `project`) scope when Projects is declared; no declared status scheme; unavailable Basic Memory routing when consulted for project decisions; truncated list reads when any query reaches its item limit.

## Candidates

Use the declared ready/backlog scheme to select open candidate issues; without a scheme, use all open issues. For every candidate, record:

- **Work in progress:** an open pull request referencing the issue, a linked branch, or a branch naming the issue number.
- **Prior delivery:** a `deliver-issue` verified comment.
- **Parent status:** a milestone-tracking or parent issue whose outcome depends on open children.
- **Milestone membership** when present. Report it, but do not perform milestone planning.

In autonomous-only mode, work in progress, verified prior delivery, or parent status excludes the issue. In overview mode, show the item marked as `in progress` or `parent`, and note verified prior delivery in its reason.

## Tier rubric

Use the detailed [rubric and configuration examples](references/rubric.md). Missing or ambiguous evidence never yields `autonomous`.

`autonomous` applies only when **all** criteria hold, each backed by cited evidence:

1. Acceptance criteria are explicit and verifiable as written.
2. No product, UX, design, or architecture decision is open: no “TBD”, “to settle in review”, “open question”, or unanswered owner question in the body or comments.
3. It does not touch secrets, credentials, auth or permissions, payments or billing, or personal-data handling.
4. It does not change infrastructure, deployment, CI/CD or release pipelines, or shared or production data.
5. It has no unresolved blockers: blocked-by issues, dependencies, and parents are closed or explicitly non-blocking.
6. Its scope is bounded: it fits a few `deliver-issue` slices in a clear area, with no cross-repo change, and the consumer's required checks can run locally.
7. Nothing in the consumer's `AGENTS.md` marks the area as owner-only.

`collaborative` means a person and an agent can move the issue forward together now: for example, criteria need sharpening with `shape-issue`, or one named decision needs answering before delivery. State the smallest human input needed.

`human-only` applies when criterion 3, 4, or 7 fails, or when the issue needs access, accounts, or judgement the agent does not have.

## Output

Produce a consistent, scannable list readable by both a person and a calling agent. Every entry includes:

- issue number, title, and URL;
- milestone membership when present;
- tier (`autonomous`, `collaborative`, or `human-only`) or, in overview mode, the `in progress` or `parent` mark;
- failing criteria by number (`none` for autonomous entries), including for overview items marked `in progress` or `parent`;
- a one-line evidence-backed reason;
- the suggested next step: `deliver-issue`, `shape-issue`, the specific decision or smallest human input to answer, or `owner`.

Rank autonomous entries by the consumer-declared order first (status, then priority when declared), then smallest bounded scope, then oldest. End the output with disclosed gaps, or explicitly state `none`.

## Relationship to other skills

- [`shape-issue`](../shape-issue/SKILL.md) is the suggested next step for collaborative issues whose criteria are weak.
- [`deliver-issue`](../deliver-issue/SKILL.md) is the suggested next step for autonomous issues. The caller invokes it, never triage. A schedule prompt can approve the delivery plan in advance with stated limits; triage still only reports candidates.
- [`deliver-milestone`](../deliver-milestone/SKILL.md) owns milestone planning. Triage only reports milestone membership.
- [`reconcile-issues-after-merge`](../reconcile-issues-after-merge/SKILL.md) runs after merge and records what landed; it is unrelated to triage except that it closes issues triage would otherwise keep listing.
