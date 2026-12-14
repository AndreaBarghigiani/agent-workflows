# Harness-owned workspaces and fresh checkout readiness

The harness owns workspace selection, worktree paths, creation, relocation and
cleanup. Follow the current session's workspace binding and preserve existing
work. Do not create a second checkout to correct a path or move a checkout behind
an active session. Consumer instructions still govern task scope, branch choices
and authorization.

## Fresh checkout readiness

These are separate steps with separate purposes:

1. Initialize the revisions already pinned by the consumer, including nested
   submodules when needed:

   ```bash
   git submodule update --init --recursive
   ```

   This checks out the consumer's recorded library revision; it does not upgrade
   the library pin.
2. Install the consumer's derived toolkit and optional profiles from its
   reviewed library revision using `scripts/install.ts`. Record the Basic
   Memory choice with `--memory enabled` or `--memory declined`. Use `--check`
   to inspect links and migration state without writing. The helper verifies
   a registered library submodule stays detached at the recorded pin and
   detaches a clean attached checkout in place; dirty or diverged submodule
   state stops the install for review.
3. Configure optional local routing separately when the consumer has enabled
   Basic Memory. Skill links do not create routing, and routing does not prove
   client discovery or service access.

The install step writes the clone-local `submodule.recurse=true` to the shared
`.git/config` of a Git consumer; it is not staged, committed or written to
`.gitmodules`, and another clone stays unset until install or update runs
there. The setting applies to every submodule in the consumer. With Git 2.56,
`pull`, `checkout`, `switch`, `reset`, `restore`, `fetch`, `grep`, `push` and
`read-tree` recurse into initialized submodules. `clone` and `ls-files` do
not, and neither does `git worktree add`; `branch` recurses only when
`submodule.propagateBranches` is also enabled, which this install does not
set. When `push.recurseSubmodules` is unset, push defaults to
`--recurse-submodules=on-demand`, so it tries to publish a recorded submodule
commit missing from the submodule remote. A recursive branch checkout without
`--force` refuses when it would overwrite local changes in the submodule. A
path checkout such as `git checkout <commit> -- <submodule>` can overwrite
them without `--force`. `git reset --hard` can still overwrite them.
Recursive `grep` still searches a dirty submodule. Commands that call fetch
without their own `--no-recurse-submodules`, such as `git remote update`,
recurse;
`git -c submodule.recurse=0` is the one-command workaround.

This setting does not initialize or move a submodule checkout. A fresh clone
or newly added worktree can still need one `git submodule update --init`, and
a checkout already behind the recorded gitlink still needs one
`git submodule update`. After a local `git merge` that advances the gitlink,
run `git submodule update -- <submodule-path>` (the merge itself does not
move the submodule, even with `submodule.recurse=true`) and compare
`git rev-parse HEAD:<submodule-path>` with
`git -C <submodule-path> rev-parse HEAD`; they must match. Equivalently,
`git submodule status -- <submodule-path>` has no leading `+`, `-` or `U`
when the checkout matches. Each worktree has its own submodule checkout, so a
merge or pull in one worktree moves only that worktree's submodule.

Each checkout has its own links and local routing. A clean clone can initialize
the pin and repeat the consumer's selected setup; it should not copy credentials
or client-local configuration from another checkout.

The installer removes only the exact recognized legacy worktree policy block
from older versions. Customized, malformed or duplicate blocks require a
reviewed edit. Updating a submodule pin alone leaves an already embedded block
in the consumer's `AGENTS.md`; run the selected installation refresh to migrate
it. See [update-agent-workflows](../.agents/skills/update-agent-workflows/SKILL.md).
