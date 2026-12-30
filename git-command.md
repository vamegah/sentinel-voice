# Git commands used by the agent

Started 2026-12-29 at the owner's request. Every git command the agent runs from now on is added to the log at the end.

Sources and limits:
- Commands from the current session are taken from the session itself.
- Earlier sessions are known only from their summary, so they are listed without exact counts. Commands the agent may have run there and the summary does not mention are missing.
- The commit author email is written as `<author-email>` so no personal data is committed to this public repository. The real value is the owner's address.
- `git config` was never run by the agent; the shell-scope hook blocks it. The owner ran `git config --global http.sslBackend schannel` to fix the push SSL error.

## Commands so far

### Inspect state
| Command | Purpose |
|---|---|
| `git status --short` | List changed and untracked files before committing |
| `git status -sb` | Show the branch and how far it is ahead of `origin/main` |
| `git branch --show-current` | Confirm the current branch |
| `git branch --list 'task/*' --no-merged main` | Find task branches not merged into `main` |
| `git log --oneline -1` (also `-2`, `-3`) | Show the latest commits after a commit or merge |
| `git log --oneline origin/main..main` | List local commits not yet pushed |
| `git show task/T-062-failure-injection:tests/failure/failure-injection.test.ts` | Read a file from another branch (used by the T-061 review sub-agent) |
| `git rev-parse --short HEAD` | Record the reviewed commit (used by the T-061 review sub-agent) |
| `git ls-remote` | Check the remote after a push (in the earlier per-task routine) |

### Branches
| Command | Purpose |
|---|---|
| `git checkout -b <branch>` | Start a task branch from `main`: `task/T-053b-spans`, `task/T-054b-slo2`, `task/T-062-failure-injection`, `task/T-071a-spend-alert`, `task/OQ-37-idempotency-retention`, `task/R-21-confidence-closure`, `task/T-061-security-review` (sub-agent); earlier sessions: the R-11, T-056, T-053, T-054 and T-055 branches |
| `git checkout main` | Return to `main` before merging |
| `git branch -D task/OQ-37-idempotency-retention` | Attempted to delete the empty OQ-37 branch; BLOCKED by the shell-scope hook, not run |

### Commit
| Command | Purpose |
|---|---|
| `git add -A` | Stage all changes on the task branch |
| `git -c user.name=vamegah -c user.email=<author-email> commit -m "<message>"` | Commit with the owner's author identity without changing git config (also with a second `-m` for the body) |

### Merge
| Command | Purpose |
|---|---|
| `git merge --ff-only origin/main` | Bring local `main` up to date with the remote before merging (fast-forward only) |
| `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff <branch> -m "Merge <branch> into main"` | Merge a finished task branch into `main` with a merge commit |

### Push
| Command | Purpose |
|---|---|
| `git push -u origin <branch>` | Publish a task branch. Earlier sessions: ran, first failed on SSL, then worked after the owner's fix. 2026-12-29: BLOCKED by Kiro for `task/T-055-terraform`, not run |
| `git push origin main` | Publish `main` (earlier sessions). Not run on 2026-12-29; left to the owner |

## Log of new commands
Format: date, command, purpose, outcome. Only commands not run before are added as new rows above; every run from now on is logged here.

| Date | Command | Purpose | Outcome |
|---|---|---|---|
| 2026-12-29 | (file created) | | |
| 2026-12-29 | `git checkout -b task/docs-git-command-log` | Branch to add this file | Exit 0 |
| 2026-12-29 | `git status --short` | Confirm only this file is new | `?? git-command.md` |
| 2026-12-29 | `git add git-command.md` | Stage this file only | See next commit |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "Add git-command.md: log of git commands the agent runs"` | Commit this file | Recorded in the next update |
