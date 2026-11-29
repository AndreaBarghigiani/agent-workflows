# Triage rubric and inspection detail

This reference supports `triage-issues`. It adds evaluation detail and examples; the skill's hard boundaries still govern every run. All commands below are read-only inspection patterns. Replace `OWNER/REPO` with the resolved repository and never copy tokens or credential-bearing output into notes or results.

## Evidence standard

Use current evidence, not inference. Cite the issue body, a dated comment, an open PR or branch name, a parent/blocker relationship, the consumer's `AGENTS.md`, or a project/engineering document in each reason. Missing evidence is itself a reason the issue cannot be autonomous.

## Criterion-by-criterion notes

1. **Acceptance criteria are explicit and verifiable as written.**
   - Look for a bounded outcome plus acceptance criteria that can be checked without inventing behavior.
   - Criteria such as “make it better”, “handle edge cases”, or “add tests” are not independently verifiable unless the expected behavior or checks are named.
   - A clear implementation approach is helpful but is not a substitute for verifiable acceptance criteria.

2. **No product, UX, design, or architecture decision is open.**
   - Scan the body and comments for “TBD”, “to settle in review”, “open question”, implicit design placeholders (such as “(name may change)”, open-ended lists, or unpinned cross-issue schemas/contracts), unresolved alternatives, and questions directed at or asked by the owner without an answer.
   - A settled decision needs evidence: the issue text itself, a later comment, or accepted project documentation. Do not treat silence as settlement.
   - Small implementation choices that are already delegated to the implementer by project rules do not count as open product or architecture decisions.

3. **No secrets, credentials, auth or permissions, payments or billing, or personal-data handling.**
   - Include indirect touches: credential resolution, token scopes, permission checks, account linking, payment-provider configuration, billing state, user profiles, private messages, analytics that identify people, or data exports.
   - Merely reading public repository metadata is outside this category; changing or processing user-held private data is inside it.
   - Because these areas need owner accountability and often privileged access, failure of this criterion forces `human-only` rather than `collaborative`.

4. **No infrastructure, deployment, CI/CD or release pipeline, or shared or production data change.**
   - Include deployment manifests, release automation, CI workflow behavior, package publishing, production configuration, migrations or backfills, and destructive or shared-data operations.
   - Editing tests that run in CI is not automatically a pipeline change; changing what CI runs, publishes, deploys, or mutates is.
   - Failure forces `human-only` because a wrong autonomous action can have effects outside the local checkout and outside the caller's stated approval boundary.

5. **No unresolved blockers.**
   - Inspect blocked-by relationships, dependency references, parent/child relationships, and issue text naming prerequisite work.
   - A blocker is resolved when the blocking issue or dependency is closed, or when the issue explicitly says it is non-blocking and the evidence supports that. A merged PR without reconciled issue state may still leave ambiguous evidence.
   - A parent issue depending on open children is marked `parent`; do not call the parent autonomous even if its own text looks simple.

6. **Bounded scope.**
   - The work should fit a few `deliver-issue` slices in a clear area. Large feature epics, cross-repo work, migration campaigns, broad refactors, and work requiring unavailable services are not bounded.
   - Confirm from consumer documentation that required checks can run locally in the execution context. If checks need production access or services the agent lacks, scope is not bounded for autonomous delivery.
   - Use evidence such as named files/subsystems, acceptance criteria count, dependency footprint, and documented check commands. Do not estimate merely from issue length.

7. **No owner-only area in the consumer's `AGENTS.md`.**
   - Read the whole root `AGENTS.md` and applicable path-specific instructions for owner-only areas, approval requirements, protected files, or operations reserved for a person.
   - A general approval checkpoint in `deliver-issue` does not make an issue owner-only; an explicit reservation of the affected area or operation does.
   - Failure forces `human-only` because the consumer has already assigned that judgment or authority to the owner.

## Tier precedence and ambiguity

Apply candidate-state exclusions first. In autonomous-only mode, any open-PR/branch signal, verified prior delivery, or parent status excludes the issue. In overview mode, report `in progress` or `parent` instead of a tier and use the reason to explain the evidence, including verified prior delivery when present.

For the remaining issues:

- If criterion 3, 4, or 7 affirmatively fails, the issue is `human-only` even when every other criterion passes.
- If the issue needs access, accounts, or judgement the agent does not have, it is `human-only`.
- If all seven criteria pass with cited evidence, it is `autonomous`.
- Otherwise, if a person and an agent can move it forward now, it is `collaborative`; name the smallest human input needed.
- Missing or ambiguous evidence never yields `autonomous`. Ambiguity about criteria 3, 4, or 7 usually makes the issue `collaborative` when a person can answer the narrow question; it becomes `human-only` when the evidence affirmatively places the work in one of those areas or the required judgment belongs to a human.
- When multiple descriptions fit, prefer the safer tier: `human-only` over `collaborative`, and `collaborative` over `autonomous`.

## Safe read-only inspection patterns

Confirm access and repository identity without exposing credentials:

```bash
gh auth status
gh repo view OWNER/REPO --json nameWithOwner,url
```

Inspect only account, host, and scope information. Never copy token values or credential-bearing output. When a Projects scheme is declared, use `gh project item-list` with an explicit limit as both the project access check and the candidate-selection and field read:

```bash
gh project item-list PROJECT_NUMBER --owner OWNER --query "is:issue is:open" --limit 200 --format json
```

Filter returned items to issues belonging to `OWNER/REPO`, then select and rank candidates using the declared status field (including custom status field names) and any declared priority field (such as `Priority`). Because `gh project item-list` item `content` omits `state`, `--query "is:issue is:open"` (backed up by `state` from `gh issue view`) ensures closed issues still sitting in a Ready or Backlog column are excluded and reduces truncation risk. Do not rely on `gh issue view --json projectItems` for custom Projects fields or priority ordering, because `projectItems` only exposes the built-in `status` field.

An authentication or permission failure here is evidence for a missing `read:project` (or `project`) scope or project access; disclose the exact failure class without inferring which credential fix is needed. Token displays differ by token type, so absence of a scope string in `gh auth status` is not proof by itself.

When no Projects scheme is declared (labels scheme or all-open-issues fallback), list open issues and fields needed for candidate selection:

```bash
gh issue list --repo OWNER/REPO --state open --limit 200 \
  --json number,title,url,labels,milestone,createdAt,updatedAt
```

Read each candidate with relationships and comments:

```bash
gh issue view NUMBER --repo OWNER/REPO --json \
  number,title,url,state,body,comments,labels,milestone,parent,subIssues,blockedBy,blocking,projectItems
```

Find open PRs that explicitly close or reference issues. `closingIssuesReferences` is the strongest signal; also scan titles, bodies and branch names for `#NUMBER` or the bare issue number in a conventional branch prefix:

```bash
gh pr list --repo OWNER/REPO --state open --limit 200 --json \
  number,title,url,body,headRefName,headRepositoryOwner,closingIssuesReferences,createdAt
```

Check recently merged PRs as well to distinguish stale squash-merged branches from active work in progress and to spot unreconciled `Refs #N` deliveries that need `reconcile-issues-after-merge`:

```bash
gh pr list --repo OWNER/REPO --state merged --limit 50 --json \
  number,title,url,body,headRefName,closingIssuesReferences,mergedAt
```

List branch names for number-based matching. Use only read operations:

```bash
gh api repos/OWNER/REPO/branches --paginate --jq '.[].name'
# or, when the checkout has the correct remote:
git ls-remote --heads origin
```

Query explicitly linked development branches through GitHub's read-only GraphQL API when the authenticated interface supports the field:

```bash
gh api graphql \
  -f owner=OWNER -f repo=REPO -F number=NUMBER \
  -f query='query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        linkedBranches(first: 20) { nodes { ref { name } } }
      }
    }
  }'
```

**Truncation disclosure:** Every bounded list read (`gh project item-list --limit 200`, `gh issue list --limit 200`, `gh pr list --state open --limit 200`, `gh pr list --state merged --limit 50`, and `linkedBranches(first: 20)`) can truncate large sets. Whenever any query returns a count equal to its limit (or `items.length < totalCount` in `gh project item-list --format json`), raise the limit or paginate if practical; if results may still be incomplete, name the exact truncated read in `Disclosed gaps`. Never treat a truncated open-PR or branch query as proof that no work in progress exists; if coverage for a candidate is incomplete, do not classify that candidate as `autonomous`.

Treat branch names such as `123-fix-crash`, `fix/123-crash`, or `user/123-fix` as matches. Do not match an incidental substring inside a longer number. If linked-branch data is unavailable in the installed GitHub interface or token scope, rely on explicit references and branch-name matches and disclose uncertainty when material.

Inspect comments for a `deliver-issue` verified handoff. A completed verified comment explicitly reports finished delivery with evidence (typically containing the handoff sections and check results required by `deliver-issue`). Distinguish that from a verified partial delivery comment (for example, a verified slice noting remaining work or “Keep the issue open”), which still signals active/partial delivery that excludes the issue from `autonomous-only` and appears in `overview` with its remaining work noted, rather than a completed delivery awaiting merge or `reconcile-issues-after-merge`. An ordinary implementation note, unchecked checkbox, or bare merge reference is not enough. Record the comment URL or date in the reason when it affects classification.

Check blocked-by, parent, and sub-issue relationships from `gh issue view` JSON. Also follow explicit textual dependency links when they are unambiguous. Do not mutate tracker metadata to “fix” missing or stale relationships during triage.

Treat an issue as a parent when its body or relationships show open children whose completion contributes to the parent's outcome, or when it is explicitly written as the tracking issue for a milestone's remaining child work. Ordinary milestone membership alone does not make every member a parent. Record the child or tracking evidence in the reason; if that evidence is ambiguous, do not classify the issue as autonomous.

## Output examples

### Overview mode

```markdown
## Triage overview — OWNER/REPO

- #18 — Add local check examples — https://github.com/OWNER/REPO/issues/18
  tier: autonomous
  milestone: v1.2
  failing: none
  reason: Body lists three verifiable criteria in one documentation area; comments settle the output format; no sensitive, infrastructure, personal-data, blocker, cross-repo, or owner-only evidence was found; documented checks run locally; no open PR or branch was found.
  next: deliver-issue

- #21 — Clarify plugin capability wording — https://github.com/OWNER/REPO/issues/21
  tier: collaborative
  failing: 1, 2
  reason: Outcome is clear but acceptance criteria are absent and the owner's 2026-11-20 question about supported clients is unanswered.
  next: shape-issue

- #24 — Rotate deployment credentials — https://github.com/OWNER/REPO/issues/24
  tier: human-only
  failing: 3, 4, 7
  reason: Body requires credential rotation and deployment changes, and root AGENTS.md reserves credentials and release operations for the owner.
  next: owner

- #27 — Parent: complete onboarding flow — https://github.com/OWNER/REPO/issues/27
  tier: parent
  milestone: onboarding
  failing: 5
  reason: Parent depends on open child issues #28 and #29; verified prior delivery was not found.
  next: decision: choose which open child should be delivered next

- #31 — Fix empty-state rendering — https://github.com/OWNER/REPO/issues/31
  tier: in progress
  failing: 1
  reason: Open PR #44 references this issue and branch `fix/31-empty-state` exists; the issue body also lacks explicit acceptance criteria.
  next: owner: review or redirect PR #44 before any further delivery

Disclosed gaps: none
```

### Autonomous-only mode

```markdown
## Autonomous triage — OWNER/REPO

1. #18 — Add local check examples — https://github.com/OWNER/REPO/issues/18
   tier: autonomous
   milestone: v1.2
   failing: none
   reason: Body lists three verifiable criteria in one documentation area; comments settle the output format; no sensitive, infrastructure, personal-data, blocker, cross-repo, or owner-only evidence was found; documented checks run locally; no open PR or branch was found.
   next: deliver-issue

2. #35 — Correct README skill link — https://github.com/OWNER/REPO/issues/35
   tier: autonomous
   milestone: none
   failing: none
   reason: Single-file documentation correction has explicit before/after criteria, no open decision, sensitive or infrastructure surface, dependency or protected area; documented checks run locally, and no open PR or branch was found.
   next: deliver-issue

Disclosed gaps: no status scheme is declared in root AGENTS.md, so all open issues were triaged; Basic Memory routing was unavailable when consulted for project decisions.
```

Autonomous-only output contains only autonomous issues. Issues excluded because they are in progress, parents, previously verified, collaborative, or human-only are omitted rather than listed.

## Consumer `AGENTS.md` examples

### (a) GitHub Projects status-field scheme

```markdown
## Issue triage status scheme

Triage uses GitHub Projects:

- Owner: `example-owner`
- Project number: `3`
- Status field: `Status`
- Ready values: `Ready`
- Backlog values: `Backlog`
- Priority ordering: first status (`Ready` before `Backlog`), then project field `Priority` in the order `High`, `Medium`, `Low`
- Owner-only areas: credential rotation, production deployment, payment-provider configuration, and changes under `infra/production/`
```

The triage skill needs authenticated `gh` access with permission to read that project. If project access or the required Projects scope is missing, triage discloses the gap rather than guessing status membership.

### (b) Labels scheme

```markdown
## Issue triage status scheme

Triage uses labels:

- Ready labels: `ready`
- Backlog labels: `backlog`
- Priority ordering: first ready before backlog, then `priority:high`, `priority:medium`, `priority:low`
- Owner-only areas: secrets, auth policy, billing, deployment, and changes under `ops/production/`
```

With this scheme, open issues carrying a declared ready or backlog label are candidates. Priority labels only order otherwise autonomous entries; they do not make an issue ready or backlog by themselves unless the consumer says so here.
