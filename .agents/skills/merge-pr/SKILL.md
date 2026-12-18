---
name: merge-pr
description: Merge an explicitly authorized pull request, update the current checkout to its target branch, reconcile linked issues, and safely delete the local source branch. Use when asked to merge a PR and wrap it up. For issue updates on an already merged PR without merging, use reconcile-issues-after-merge.
---

# Merge a pull request and wrap up

Take one identified pull request from authorized merge to an updated checkout, reconciled issues and a cleaned-up local branch. Track the four results separately; one succeeding does not establish another.

Read the consumer's root `AGENTS.md`, engineering workflow and merge conventions first. Use any available GitHub interface or tool that can perform the needed action; do not require a particular CLI, API, plugin or integration. Report an access gap without installing tools or changing authentication.

## 1. Confirm authorization and the pull request

- Identify one pull request and its repository. Resolve an ambiguous reference with the user.
- Merge only when the user has explicitly authorized merging that pull request. Invoking this skill, even with a PR number, is not authorization, and neither are passing checks or an approving review. Without it, report readiness, ask and wait.
- Merge authorization does not authorize tracker edits, deployment, messages or deletion of the remote branch.
- Record the PR URL, its target (base) repository and branch, its source (head) repository and branch, and its head SHA.

## 2. Check prerequisites and merge

- If the PR is already merged, do not merge again; verify it as below and continue. If it is closed without merge, stop.
- Verify that the PR is open and not a draft, has no conflicts, targets the intended branch, and meets the required checks, reviews and consumer rules on the recorded head SHA. Failed, pending or unknown required items block the merge. Do not bypass branch protection or use an administrator override.
- Use the merge method from the request or the consumer's conventions; ask if more than one remains plausible. Require the recorded head SHA to match when the interface supports it. If the head has changed since authorization, stop and confirm again.
- Do not use merge options that delete branches, such as `gh pr merge --delete-branch`. Enabling auto-merge or joining a merge queue needs its own request and is not a merge.

## 3. Verify the merged state

Reread the PR and confirm that it is merged, into which branch, at which head SHA, and record the merge commit. A successful command is not proof. If the merge failed, is only queued, or cannot be verified, stop here: do not reconcile, switch branches or delete anything.

## 4. Update the current checkout

Work only in the current checkout. Never switch, update, remove or prune another worktree.

- Skip this step if available session or workspace context shows another task is using the current checkout. A clean `git status` and `git worktree list` do not rule that out.
- Inspect `git status` and `git worktree list`. Skip this step during an unfinished merge, rebase, cherry-pick or bisect, or when a detached `HEAD` holds commits no branch or tag reaches.
- Find the configured remote for the PR's target repository. Skip if the remote is ambiguous or the target branch is checked out in another worktree.
- Fetch the target branch into a ref only this run uses: `git fetch <remote> refs/heads/<target>:<temp-ref>`, where `<temp-ref>` is `refs/merge-pr/<pr-number>-<token>` with a random token, such as a UUID, freshly generated for each attempt. Record `<tip>` with `git rev-parse --verify <temp-ref>` and stop this step if either command fails. Use only `<tip>` below: another fetch can overwrite `FETCH_HEAD`, and `<remote>/<target>` can stay stale after a successful fetch. However this step ends, delete a created temporary ref with `git update-ref -d <temp-ref>`.
- Before either switch form, and again before the fast-forward, check for a submodule collision: these commands can replace a submodule directory with a file or symlink and silently delete its untracked and ignored files, despite the flags below. From the worktree root, list gitlinks (mode `160000`) with `git ls-files --stage -z` and keep those whose directory is not empty, initialized or not. For each kept path and each of its parent directories, run `git --literal-pathspecs ls-tree <rev> -- <path>`, where `<rev>` is `refs/heads/<target>` when switching to an existing branch, and `<tip>` when creating it or fast-forwarding. A `blob` entry (file or symlink) is a collision; `tree`, `commit` or no entry is not.
- On a collision, or if the check fails, do not run that command or any later switch or update, and do not move or delete the directory to get past it. Keep source-branch cleanup pending and continue with reconciliation.
- Switch with `git switch --no-overwrite-ignore --no-recurse-submodules <target>`. If no local target branch exists, use `git switch --no-overwrite-ignore --no-recurse-submodules --no-track -c <target> <tip>`, then set `branch.<target>.remote` to `<remote>` and `branch.<target>.merge` to `refs/heads/<target>`.
- Update by fast-forward only with `git merge --ff-only --no-squash --no-autostash --no-overwrite-ignore <tip>`. Keep `--no-squash`: with `branch.<target>.mergeOptions=--squash`, a plain `--ff-only` merge can squash instead, succeeding while `<tip>` stays unreachable from `HEAD`. If the local branch has diverged, do not merge, rebase or reset.
- Before declaring the checkout update successful, and before any source-branch cleanup, require all of these:
  - the merge command succeeded;
  - the target branch is checked out: `git symbolic-ref HEAD` prints `refs/heads/<target>`;
  - `git merge-base --is-ancestor <merge-commit> <tip>` succeeds;
  - `git merge-base --is-ancestor <tip> HEAD` succeeds.
- If any requirement fails, preserve the current state exactly, report the discrepancy with the observed revisions, skip source-branch cleanup and continue with reconciliation. Never reset, rebase, force a merge or discard anything to make the update succeed.
- If `HEAD` is ahead of `<tip>`, report that with the extra commits, even when Git says `Already up to date`.
- Preserve local work, including ignored files: never drop `--no-overwrite-ignore` or `--no-recurse-submodules` (with `submodule.recurse=true`, a recursive switch can replace ignored files inside submodules), and never stash, reset, clean, force or merge local changes to make the switch or update succeed. If Git refuses either command, leave the checkout as it is and report the reason, current branch and revision. Changes Git carries to the target branch stay uncommitted; say so.
- Submodule checkouts can therefore remain at their previous pins. After any switch or update, run `git submodule status --recursive` and report each entry marked `+` with its path and checked-out revision. Leave them as they are; do not run `git submodule update`.

## 5. Delete the local source branch when safe

Attempt this only after the checkout update in section 4 has met every success requirement. Identify the local branch belonging to the PR's source; a matching name alone is not enough, especially for a fork. Delete it with `git branch -d` only when all of these hold:

- it is not the target, default or another long-lived branch;
- it is not checked out in any worktree;
- its tip is reachable from both the recorded head SHA and the updated `HEAD` (`git merge-base --is-ancestor`), because `git branch -d` alone also accepts commits that are only on the branch's upstream;
- no uncommitted work started on it, and no other local state depends on it.

Otherwise keep it and report the reason and tip SHA. A squash or rebase merge normally leaves the source commits unreachable from the target, so expect to keep the branch. If Git refuses, accept the refusal. Never use `-D`, `--force`, ref deletion or another workaround, and never delete the remote branch.

## 6. Reconcile issues

Follow [reconcile-issues-after-merge](../reconcile-issues-after-merge/SKILL.md), passing the verified PR URL, merged state, merge commit, target branch, head SHA and check results. Its evidence and authorization rules govern every tracker change. Partial delivery, no linked issues and no tracker edits are valid findings; report them as such. A skipped checkout update or cleanup does not block reconciliation.

## 7. Report

Report each result with its observed state, evidence and any remaining action:

- **Merge:** PR, source and target branches, merge commit or blocker.
- **Checkout update:** current branch and revision, carried changes, submodules left at previous pins, or why it was skipped or stopped. Report a skip by the submodule collision check as its own outcome: affected path (or the check's failure), current branch and revision, and the remaining switch or fast-forward.
- **Reconciliation:** issues inspected, verified updates, partial work and unapplied proposals.
- **Branch cleanup:** deleted branch and former tip, nothing to delete, or why it was kept.

Call the combined workflow complete only when the merge is verified and nothing remains in any of the four results. Otherwise say which parts completed and what is left.
