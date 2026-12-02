---
description: "Use when branching, committing or merging in the PostgreSQL Query Booster repository — the dev integration branch, feature branches off dev, one Conventional Commit per change, the merge order into dev and the release merge into main."
applyTo: "**"
---

# Git workflow

`main` holds released states only. `dev` is the integration branch. Every
change is made on its own short-lived branch off `dev`, committed in small
Conventional Commits and merged back into `dev`; a finished release is merged
from `dev` into `main`.

```text
main            ●─────────────────────────────────────────────●   tag vX.Y.Z
                 \                                           /
dev               ●─────────●───────────●───────────────────●
                   \       / \         / \                 /
feature/<a>         ●──●──●   \       /   \               /
fix/<b>                        ●──●──●     \             /
release/<x.y.z>                             ●───────────●
```

## Branches

| Branch | Created from | Merged into | Holds |
| --- | --- | --- | --- |
| `main` | — | — | Released versions only; each merge from `dev` is a release and carries the tag `vX.Y.Z`. |
| `dev` | `main` | `main` | Everything finished for the next release; must always pass `npm test`. |
| `feature/<topic>` | `dev` | `dev` | A new feature or user-visible change. |
| `fix/<topic>` | `dev` | `dev` | A bug fix. |
| `docs/<topic>`, `refactor/<topic>`, `test/<topic>`, `chore/<topic>` | `dev` | `dev` | Work of that kind only. |
| `release/<x.y.z>` | `dev` | `dev` | The version bump and the CHANGELOG entry. |

`<topic>` is short, English and kebab-case, e.g. `feature/connection-colors`.

**Never commit directly on `main` or `dev`** — only merge commits land there.
Never rebase, amend or force-push commits that are already on `main` or `dev`.

## Working on a change

1. Start from the current `dev`: `git switch dev`, then
   `git switch -c feature/<topic>`.
2. Commit every logical step on its own, following
   [commit-message.instructions.md](commit-message.instructions.md)
   (Conventional Commits, e.g. `feat(connectionManager): ...`):
   - code and the tests for it go into the same commit;
   - the README / docs for the feature go into a separate `docs(...)` commit
     on the same branch;
   - every commit must compile (`npm run typecheck`).
3. Before merging, on the branch tip: `npm test` passes and `npm run lint`
   reports no errors.
4. Merge without fast-forward, keep git's default merge message and delete the
   branch:

   ```powershell
   git switch dev
   git merge --no-ff feature/<topic>   # "Merge branch 'feature/<topic>' into dev"
   git branch -d feature/<topic>
   ```

5. **One branch at a time.** Finish and merge a branch before starting the next
   one, and start the next one from the updated `dev`. A request with several
   features becomes several branches, merged one after another.

## Releasing

1. `git switch -c release/<x.y.z>` from `dev`.
2. Bump the version without a tag (`npm run patch` / `minor` / `major`), write
   the CHANGELOG entry following
   [changelog.instructions.md](changelog.instructions.md), refresh the README,
   and commit `chore: release <x.y.z>`.
3. Merge `release/<x.y.z>` into `dev` with `--no-ff` and delete it.
4. `git switch main`, `git merge --no-ff dev` (message `Merge branch 'dev'`),
   then `git switch dev` again.
5. Tag the merge commit on `main` with `npm run tag` (`release-tag.js` creates
   `vX.Y.Z` on `HEAD` and pushes the tag) — only when the user asks.

## Remote

Work locally. Push (`git push origin dev main`), tag or delete remote branches
only when the user asks for it.
