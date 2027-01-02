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
| `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff <other-task-branch> -m "Merge <other> into <branch>"` | Bring one task branch's commits into another (first used for T-062: the failing tests into the fix branch) |

### Stash
| Command | Purpose |
|---|---|
| `git stash push -- <files>` | Set aside only the named source changes to run new tests against the old code |
| `git stash pop` | Restore the set-aside changes |
| `git mv <old> <new>` | Rename a tracked file (fails for untracked files) |
| `git check-ignore -q <path>` | Quiet check that a file is git-ignored (exit 0 when ignored) |
| `git ls-files -s <files>` | Show the mode git records for files (100755 = executable) |
| `git ls-files <dir>` | List tracked files, to confirm nothing ignored was committed |
| `git update-index --chmod=+x <files>` | Mark scripts executable in git from Windows, so they run on Linux |
| `git branch -f main origin/main` | Point local main back at GitHub's main after a refused push (branch pointer only; the refused commit stays in the reflog) |

### Push
| Command | Purpose |
|---|---|
| `git push -u origin <branch>` | Publish a task branch. Earlier sessions: ran, first failed on SSL, then worked after the owner's fix. 2026-12-29: BLOCKED by Kiro for `task/T-055-terraform`, not run |
| `git push origin main` | Publish `main`. 2026-12-29: run by the agent at the owner's request after it was left to the owner earlier that day |
| `git ls-remote --heads origin` | List branches on GitHub to find unpushed task branches |
| `git rev-parse main` | Compare the local `main` commit with the remote one |
| `git branch --format='%(refname:short)'` | List local branch names for the comparison |
| `git check-ignore -v <path>` | Confirm a file holding secrets would be ignored by git, and by which rule |

## Log of new commands
Format: date, command, purpose, outcome. Only commands not run before are added as new rows above; every run from now on is logged here.

| Date | Command | Purpose | Outcome |
|---|---|---|---|
| 2026-12-29 | (file created) | | |
| 2026-12-29 | `git checkout -b task/docs-git-command-log` | Branch to add this file | Exit 0 |
| 2026-12-29 | `git status --short` | Confirm only this file is new | `?? git-command.md` |
| 2026-12-29 | `git add git-command.md` | Stage this file only | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "Add git-command.md: log of git commands the agent runs"` | Commit this file | Exit 0, commit `ea263a3` |
| 2026-12-29 | `git checkout main` | Return to `main` | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff task/docs-git-command-log -m "Merge task/docs-git-command-log into main"` | Merge the file into `main` | Exit 0, merge `160c4d1` |
| 2026-12-29 | `git log --oneline -2` | Confirm the commit and merge | Showed `160c4d1` and `ea263a3` |
| 2026-12-29 | `git checkout -b task/T-062-fix` | Fix branch from `main`, keeping the uncommitted log rows | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff task/T-062-failure-injection -m "Merge task/T-062-failure-injection into task/T-062-fix"` | Bring the failing T-062 tests into the fix branch | Exit 0, merge `8fd9198` |
| 2026-12-29 | `git log --oneline -1` | Confirm the merge | Showed `8fd9198` |
| 2026-12-29 | `git stash push -- src/orchestrator/call-orchestrator.ts src/orchestrator/ticket-retry.ts` | Run the new tests against the code before the fix | Exit 0; 4 partial-state tests failed on the old code |
| 2026-12-29 | `git stash pop` | Restore the fix | Exit 0 |
| 2026-12-29 | `git status --short` | Confirm the fix and test files are back | 4 files modified |
| 2026-12-29 | `git add -A` | Stage the T-062 fix, tests and docs | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "T-062: fix F-01 to F-03, audit before the ticket ledger records the outcome" -m "<body>"` | Commit the fix on `task/T-062-fix` (not merged: PostgreSQL tests pending, Docker down) | Exit 0, commit `18013b0` |
| 2026-12-29 | `git checkout -b task/OQ-37-retention` | OQ-37 branch, stacked on `task/T-062-fix` so this log does not conflict | Exit 0 |
| 2026-12-29 | `git add -A` | Stage OQ-37 migration, code, tests and docs | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "OQ-37: idempotency key retention (decision 0022, migration 0010)"` | Commit OQ-37 on its branch (not merged: PostgreSQL tests pending, Docker down) | Exit 0, commit `a9a4603` |
| 2026-12-29 | `git log --oneline -1` | Confirm the OQ-37 commit | Showed `a9a4603` |
| 2026-12-29 | `git add -A` | Stage the definer-function list update and status rows | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "OQ-37 and T-062: status rows; definer-function list includes purge_idempotency_keys"` | Commit on `task/OQ-37-retention` | Exit 0, commit `0c16087` |
| 2026-12-29 | `git log --oneline -1` | Confirm the commit | Showed `0c16087` |
| 2026-12-29 | `git branch --show-current` | Confirm the release check runs on `task/OQ-37-retention` | `task/OQ-37-retention` |
| 2026-12-29 | `git status --short` | Confirm a clean tree before merging | Clean |
| 2026-12-29 | `git checkout main` | Return to `main` to merge | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff task/T-062-fix -m "Merge task/T-062-fix into main"` | Merge the T-062 fix (release check 14/14 on the stacked branch) | Exit 0, merge `09e5598` |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff task/OQ-37-retention -m "Merge task/OQ-37-retention into main"` | Merge OQ-37 | Exit 0, merge `2556207` |
| 2026-12-29 | `git log --oneline -3` | Confirm both merges | Showed `2556207`, `09e5598`, `0c16087` |
| 2026-12-29 | `git status --short` | Confirm a clean tree after merging | Clean |
| 2026-12-29 | `git status --short` | Check uncommitted files after the owner's milestone change | `.kiro/policies/phase-scope.json` and `git-command.md` modified |
| 2026-12-29 | `git checkout -b task/T-063-T-064-docs` | Branch for the operations guide and feature-freeze check; carries the owner's uncommitted milestone change | Exit 0 |
| 2026-12-29 | `git status --short` | Check the tree after the docs edits | 6 files modified, including the owner's `.kiro/policies/phase-scope.json` |
| 2026-12-29 | `git add .kiro/policies/phase-scope.json` | Stage only the owner's milestone change | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "Owner: advance currentMilestone to M6 (phase scope)"` | Commit the owner's change on its own | Exit 0, commit `caa5552` |
| 2026-12-29 | `git log --oneline -1` | Confirm the commit | Showed `caa5552` |
| 2026-12-29 | `git add -A` | Stage the T-063 and T-064 docs | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "T-063 operations guide with residency limits; T-064 feature-freeze check of README and readiness"` | Commit the docs | Exit 0, commit `b7c009c` |
| 2026-12-29 | `git log --oneline -1` | Confirm the commit | Showed `b7c009c` |
| 2026-12-29 | `git add -A` | Stage the release-gate note | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "operations: how to run the release gate and the database tests"` | Commit the note | Exit 0, commit `225fc53` |
| 2026-12-29 | `git log --oneline -1` | Confirm the commit | Showed `225fc53` |
| 2026-12-29 | `git checkout main` | Return to `main` | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff task/T-063-T-064-docs -m "Merge task/T-063-T-064-docs into main"` | Merge T-063 and T-064 (gate 14/14 without the database variable; `test:db` 115 passed) | Exit 0, merge `df3864d` |
| 2026-12-29 | `git log --oneline -1` | Confirm the merge | Showed `df3864d` |
| 2026-12-29 | `git status --short` | Confirm a clean tree after merging | Clean |
| 2026-12-29 | `git branch --show-current` | Confirm `main` before committing the log | `main` |
| 2026-12-29 | `git add git-command.md` | Stage the pending log rows | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "git-command.md: log rows for T-062, OQ-37, T-063 and T-064 work"` | Commit the rows on `main` | Exit 0, commit `a620dd5` |
| 2026-12-29 | `git log --oneline -1`; `git log --oneline origin/main..main` | Confirm the commit and count unpushed commits | `a620dd5`; 5 ahead |
| 2026-12-29 | `git push origin main` | Publish `main` (owner request) | Exit 0, `2556207..a620dd5` |
| 2026-12-29 | `git ls-remote --heads origin`; `git branch --format='%(refname:short)'` | Find task branches missing on GitHub | 5 missing: this session's `task/T-063-T-064-docs` and 4 from earlier sessions |
| 2026-12-29 | `git push -u origin task/T-063-T-064-docs` | Publish this session's docs branch | Exit 0, new branch |
| 2026-12-29 | `git rev-parse main`; `git ls-remote origin refs/heads/main` | Check GitHub `main` equals local `main` | Match at `a620dd5` |
| 2026-12-29 | `git checkout -b task/R-05-judge-instructions` | Branch for the R-05 draft | Exit 0 |
| 2026-12-29 | `git branch --show-current` | Confirm the branch | `task/R-05-judge-instructions` |
| 2026-12-29 | `git add -A` | Stage the draft, status rows and log rows | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "R-05: judge instructions draft with placeholders only (T-070 part)"` | Commit the draft | Exit 0, commit `f0871c2` |
| 2026-12-29 | `git log --oneline -1` | Confirm the commit | Showed `f0871c2` |
| 2026-12-29 | `git checkout main` | Return to `main` | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> merge --no-ff task/R-05-judge-instructions -m "Merge task/R-05-judge-instructions into main"` | Merge R-05 (gate 14/14) | Exit 0, merge `29e614f` |
| 2026-12-29 | `git log --oneline -1` | Confirm the merge | Showed `29e614f` |
| 2026-12-29 | `git push origin main` | Publish `main` | Exit 0, `a620dd5..29e614f` |
| 2026-12-29 | `git push -u origin task/R-05-judge-instructions` | Publish the branch | Exit 0, new branch |
| 2026-12-29 | `git rev-parse main`; `git ls-remote origin refs/heads/main` | Check GitHub `main` equals local | Match at `29e614f` |
| 2026-12-29 | `git check-ignore -v .env.spike` | Confirm the spike's secrets file would be ignored | Ignored by `.gitignore:3` (`.env.*`) |
| 2026-12-29 | `git checkout -b task/T-004a-vercel-spike` | Move the uncommitted spike work off `main` onto its own branch | Exit 0 |
| 2026-12-29 | `git status --short` | List the spike changes | 3 modified, 1 new |
| 2026-12-29 | `git mv scripts/dev/vercel-spike.ts scripts/dev/host-spike.ts` | Rename the spike script | Failed: file not under version control yet; renamed with a plain file move instead |
| 2026-12-29 | `git check-ignore -q build/aws-local/.env.production`; `git check-ignore -q .env.spike` | Confirm the synthetic env files would be ignored | Both ignored |
| 2026-12-29 | `git check-ignore -v infra/hosting/.terraform`; `git check-ignore -v infra/hosting/terraform.tfvars` | Confirm Terraform working files would be ignored | Ignored by `.gitignore` lines 19 and 22 |
| 2026-12-29 | `git status --short` | List the hosting changes before committing | 11 modified, 7 new |
| 2026-12-29 | `git add -A` | Stage the hosting work | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "Hosting on AWS Lightsail (decision 0023): ..." -m "<body>"` | Commit on `task/T-004a-vercel-spike` | Exit 0, commit `65a35d1` |
| 2026-12-29 | `git checkout main`; `git -c ... merge --no-ff task/T-004a-vercel-spike -m "..."` | Merge the hosting work (gate 14/14) | Exit 0, merge `33492fe` |
| 2026-12-29 | `git push origin main`; `git push -u origin task/T-004a-vercel-spike` | Publish | Exit 0, `29e614f..33492fe`; new branch |
| 2026-12-29 | `git ls-files -s deploy/aws/deploy.sh deploy/aws/bootstrap.sh infra/hosting/.terraform.lock.hcl`; `git ls-files infra/hosting` | Check script modes and that `.terraform/` was not committed | Scripts 100644 (not executable); lock file tracked; no `.terraform/` |
| 2026-12-29 | `git checkout -b task/deploy-exec-bit` | Branch for the mode fix | Exit 0 |
| 2026-12-29 | `git update-index --chmod=+x deploy/aws/deploy.sh deploy/aws/bootstrap.sh` | Make both scripts executable on Linux | Exit 0; both 100755 |
| 2026-12-29 | `git -c ... commit -m "deploy/aws: mark bootstrap.sh and deploy.sh executable"` | Commit the mode change | Exit 0, commit `bf2cfae` |
| 2026-12-29 | `git checkout main`; `git -c ... merge --no-ff task/deploy-exec-bit -m "..."` | Merge the mode fix | Exit 0, merge `d8ef1e9` |
| 2026-12-29 | `git push origin main`; `git push -u origin task/deploy-exec-bit` | Publish | Exit 0, `33492fe..d8ef1e9`; new branch |
| 2026-12-29 | `git rev-parse main`; `git ls-remote origin refs/heads/main` | Check GitHub `main` equals local | Match at `d8ef1e9` |
| 2026-12-29 | `git checkout -b task/hosting-iam-policy` | Branch for the IAM policy file | Exit 0 |
| 2026-12-29 | `git status --short` | List changes before and after the edits | 4 modified, 1 new (`infra/hosting/iam-policy.json`) |
| 2026-12-29 | `git add -A` | Stage the policy, guide link, README line and tests | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "infra/hosting: IAM policy for the Terraform user, linked from deploy-aws.md, with policy tests"` | Commit (gate 14/14) | Exit 0, commit `b751446` |
| 2026-12-29 | `git checkout main`; `git -c ... merge --no-ff task/hosting-iam-policy -m "Merge task/hosting-iam-policy into main"` | Merge | Exit 0, merge `f82c4ce` |
| 2026-12-29 | `git push origin main`; `git push -u origin task/hosting-iam-policy` | Publish | Exit 0, `d8ef1e9..f82c4ce`; new branch |
| 2026-12-29 | `git rev-parse main`; `git ls-remote origin refs/heads/main` | Check GitHub `main` equals local | Match at `f82c4ce` |
| 2026-12-29 | `git rev-parse main` | Get the full commit SHA for `git_commit` in `terraform.tfvars` | `f82c4cefb7e44d64a0e387bf99675515fe370bf2` |
| 2026-12-29 | `git check-ignore -v infra/hosting/terraform.tfvars` | Confirm the tfvars file stays out of git | Ignored by `.gitignore:22` (`*.tfvars`) |
| 2026-12-29 | `git checkout -b task/ci-deploy-gated` | Branch for the gated GitHub deploy | Exit 0 |
| 2026-12-29 | `git status --short` | List changes before committing | 13 modified, 5 new |
| 2026-12-29 | `git add -A` | Stage the workflows, bootstrap, hosting changes, tests and docs | Exit 0 |
| 2026-12-29 | `git -c user.name=vamegah -c user.email=<author-email> commit -m "Gated deploy and destroy in GitHub Actions (decision 0024)" -m "<body>"` | Commit on the branch (not merged: environments must exist first) | Exit 0, commit `6e4b439` |
| 2026-12-29 | `git push -u origin task/ci-deploy-gated` | Publish the branch so CI runs terraform fmt and validate | Exit 0, new branch; local and remote at `6e4b439` |
| 2026-12-29 | `git checkout -b task/F-07-on-call-numbers` | Branch for the F-07 fix (made from `task/ci-deploy-gated`, so it includes those unmerged commits) | Exit 0 |
| 2026-12-29 | `git diff --stat -- docs/contest-requirements.md`; `git diff -U0 -- docs/contest-requirements.md` | Check a repaired scripted edit lost nothing | 11 insertions, 2 deletions, as intended |
| 2026-12-29 | `git log --oneline -3`; `git merge-base --is-ancestor task/ci-deploy-gated HEAD` | Confirm what this branch contains | Contains `6e4b439` (gated deploy) |
| 2026-12-29 | `git add -A`; `git -c user.name=vamegah -c user.email=<author-email> commit -m "F-07: on-call numbers limited to +1; contest Get Set Up page and anti-fraud guide recorded"` | Commit the fix (gate 14/14) | Exit 0, commit `dc4a0f4` |
| 2026-12-29 | `git push -u origin task/F-07-on-call-numbers` | Publish the branch only; main waits for the GitHub environments | Exit 0, new branch; local and remote at `dc4a0f4` |
| 2026-12-29 | `git branch --show-current`; `git status --short` | Check the branch and pending changes before merging | `task/F-07-on-call-numbers`; only this log modified |
| 2026-12-29 | `git add git-command.md`; `git -c ... commit -m "git-command.md: log rows"` | Commit pending log rows on the branch | Exit 0, commit `643548f` |
| 2026-12-29 | `git checkout main`; `git -c ... merge --no-ff task/F-07-on-call-numbers -m "Merge task/F-07-on-call-numbers into main (gated deploy, F-07)"` | Merge at the owner's request ("push and merge all changes now"); GitHub environments not created yet | Exit 0, merge `831f208`; `git merge --ff-only origin/main` first: already up to date |
| 2026-12-29 | `git push origin main` | Publish main | Exit 0, `f82c4ce..831f208`; local and remote match. The push started deploy run 52981046262, cancelled with `gh run cancel` before its app job ran |
| 2026-12-29 | `git ls-remote --heads origin`; `git branch --format='%(refname:short)'` | Find local branches missing on GitHub | 4 from earlier sessions |
| 2026-12-29 | `git push -u origin <branch>` (`task/R-02-hosting-proposal`, `task/R-20-vercel-shared-store`, `task/audit-existing-implementation`, `task/set1-no-input-and-e2e`) | Publish all remaining local branches (owner: "push ... all changes") | Exit 0 each; none missing afterwards |
| 2026-12-29 | `git checkout -b task/deploy-review-fixes` | Branch for the deploy readiness fixes | Exit 0 |
| 2026-12-29 | `git add -A`; `git -c ... commit -m "Deploy readiness fixes from the review"`; `git push -u origin task/deploy-review-fixes` | Commit (gate 14/14) and publish the branch for CI | Exit 0, commit `6bd1b00`, new branch; CI 5/5 green |
| 2026-12-31 | `git add git-command.md`; `git -c ... commit -m "git-command.md: log rows"`; `git checkout main`; `git -c ... merge --no-ff task/deploy-review-fixes -m "..."`; `git push origin main` | Merge the fixes (environments now gated) | Commit and local merge `388e390` exit 0; push to main REJECTED by the new repository rule (pull request with 1 approving review required) |
| 2026-12-31 | `git push origin task/deploy-review-fixes` | Publish the log commit on the branch | Exit 0, `6bd1b00..b4c4050` |
| 2026-12-31 | `git checkout task/deploy-review-fixes`; `git branch -f main origin/main` | Leave main as on GitHub; the branch carries the changes | Exit 0; main = origin/main = `831f208` |
| 2026-12-31 | (gh, not git) `gh pr create --base main --head task/deploy-review-fixes` | Open pull request #1, as the new rule on main requires | https://github.com/vamegah/sentinel-voice/pull/1 |
| 2026-12-31 | (gh, not git) merge pull request #1; update local main | Land the deploy readiness fixes through the required pull request | Merged; local main = `b3a1ad2` |
| 2026-12-31 | `git checkout main` | Start F-21 from main | Refused: local change to `git-command.md` would be overwritten; HEAD was already `b3a1ad2` |
| 2026-12-31 | `git checkout -b task/F-21-stale-pending-tickets` | Branch for the F-21 fix (plan B) | Exit 0, from `b3a1ad2` |
| 2026-12-31 | `git stash push -m f21-src -- src`; `git stash pop` | Set the `src/` fix aside to confirm the new tests fail on the old code, then restore it | Exit 0 each; 2 of 9 tests failed without the fix; `src/` diff restored |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "F-21: retry worker claims stale pending tickets"`; `git push -u origin task/F-21-stale-pending-tickets`; (gh) `gh pr create` | Commit (gate 14/14) and open the pull request | Commit `f618981` and push exit 0; `gh pr create` blocked by the IDE for shared repositories; owner opened and merged pull request #2 (`c6ed423`) |
| 2026-12-31 | `git fetch origin`; `git checkout main`; `git merge --ff-only origin/main` | Bring local main up to the merged F-21 pull request | Exit 0; main = `c6ed423` |
| 2026-12-31 | `git checkout -b task/F-04-tenant-hourly-caps` | Branch for the F-04 fix (plan B) | Exit 0, from `c6ed423` |
| 2026-12-31 | `git stash push -m f04-src -- src .env.example`; `git stash pop` | Set the fix aside to confirm the new tests fail on the old code, then restore it | Exit 0 each; 14 tests failed without the fix; diff restored |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "F-04: per-tenant hourly caps on answered calls and failed ID checks"`; `git push -u origin task/F-04-tenant-hourly-caps` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `4b15827` and push exit 0; owner opened and merged pull request #3 (`de12e7b`) |
| 2026-12-31 | `git fetch origin`; `git checkout main`; `git merge --ff-only origin/main` | Bring local main up to the merged F-04 pull request | Exit 0; main = `de12e7b` |
| 2026-12-31 | `git checkout -b task/F-05-rejection-audit-dedupe` | Branch for the F-05 fix (plan B) | Exit 0, from `de12e7b` |
| 2026-12-31 | `git stash push -m f05-src -- src`; `git stash pop` | Set the fix aside to confirm the new tests fail on the old code, then restore it | Exit 0 each; 2 unit tests and 1 PostgreSQL test failed without the fix; diff restored |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "F-05: limit rejection audit records per caller, reason and hour, and per tenant"`; `git push -u origin task/F-05-rejection-audit-dedupe` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `306a99b` and push exit 0; owner opened and merged pull request #4 (`c2d7f3b`) |
| 2026-12-31 | `git fetch origin`; `git checkout main`; `git merge --ff-only origin/main` | Bring local main up to the merged F-05 pull request | Exit 0; main = `c2d7f3b` |
| 2026-12-31 | `git checkout -b task/F-08-ip-guard-negative-cache` | Branch for the F-08 fix (plan B) | Exit 0, from `c2d7f3b` |
| 2026-12-31 | `git stash push -m f08-wiring -- src/ingress/tac-ingress.ts src/ingress/verify.ts`; `git stash pop` | Set the wiring aside to confirm the new ingress tests fail without it, then restore it | Exit 0 each; 5 tests failed without the wiring; diff restored |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "F-08: per-address failure limit and unknown Account SID cache on Twilio routes"`; `git push -u origin task/F-08-ip-guard-negative-cache` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `e457456` and push exit 0; owner opened and merged pull request #5 (`135ded6`) |
| 2026-12-31 | `git fetch origin`; `git merge-base --is-ancestor e457456 origin/main` | Check that F-08 is on main before starting F-09 | Exit 0 (merged as `135ded6`) |
| 2026-12-31 | `git checkout main`; `git merge --ff-only origin/main`; `git checkout -b task/F-09-usage-trigger-confirm` | Branch for the F-09 fix (plan B) | Exit 0, from `135ded6` |
| 2026-12-31 | `git stash push -m f09-route -- src/ingress/usage-trigger.ts`; `git stash pop` | Set the route change aside to confirm the new tests fail on the old route, then restore it | Exit 0 each; 15 of 16 tests failed without it; diff restored |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "F-09: confirm unsigned spend callbacks with Twilio's REST API"`; `git push -u origin task/F-09-usage-trigger-confirm` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `9b39cb7` and push exit 0; owner opened and merged pull request #6 (`306b74a`) |
| 2026-12-31 | `git fetch origin`; `git merge-base --is-ancestor 9b39cb7 origin/main`; `git checkout main`; `git merge --ff-only origin/main` | Confirm F-09 is merged and bring main up to date | Exit 0; main = `306b74a` |
| 2026-12-31 | `git checkout -b task/T-072-073-submission-docs` | Branch for plan A documents (T-072, T-073, contest requirements correction) | Exit 0, from `306b74a` |
| 2026-12-31 | `git log --reverse --format=...`; `git rev-list --count HEAD` | Find the first commit and its date for the "built during the period" section | First commit `ac72948` on 2026-12-23 |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "T-072, T-073: Devpost description draft, architecture diagram, contest requirements correction"`; `git push -u origin task/T-072-073-submission-docs` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `73fdec6`; the first push printed nothing and the branch was missing on GitHub, the second push created it; owner opened and merged pull request #7 (`dcc5ffc`) |
| 2026-12-31 | (gh, not git) `gh repo edit vamegah/sentinel-voice --description "..."`; `gh repo view --json description,licenseInfo,visibility` | Set the GitHub About description (plan A) | Edited; description shown, license apache-2.0, PUBLIC |
| 2026-12-31 | `git checkout main`; `git merge --ff-only origin/main`; `git checkout -b task/R-02-deploy-first-run-fixes` | Branch for the first-run deploy fixes | Exit 0, from `dcc5ffc` |
| 2026-12-31 | `git log --format=... b3a1ad2~1..origin/main`; `git diff b3a1ad2 --unified=0` | Find the 2026-12-31 work dated 2026-12-29 and the lines to correct | 67 lines corrected plus 1 by hand; 5 earlier citations kept |
| 2026-12-31 | `git stash push -m r02-fixes -- infra/bootstrap/main.tf infra/bootstrap/variables.tf .github/workflows/deploy.yml`; `git stash pop` | Confirm the new policy tests fail on the old files | Exit 0 each; 3 tests failed without the fix; diff restored |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "R-02: reuse an existing GitHub OIDC provider, check the env file before deploy, correct dates"`; `git push -u origin task/R-02-deploy-first-run-fixes` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `be37243`, pushed; pull request #8 blocked by the GitGuardian check (generic high-entropy finding on the synthetic tenant UUID in `tests/infra/check-env.test.ts`) |
| 2026-12-31 | `git add tests/infra/check-env.test.ts`; `git -c ... commit -m "check-env test: plain values instead of the tenant UUID ..."` | Replace the flagged test value (not a credential: the public synthetic demo tenant ID) | Commit `6607204` on the old branch, not pushed |
| 2026-12-31 | `git checkout -b task/R-02-deploy-first-run-fixes-v2 origin/main`; `git merge --squash task/R-02-deploy-first-run-fixes` | One clean commit from main, so the flagged value is in no commit of the new pull request (no force push) | Exit 0; 27 files staged |
| 2026-12-31 | `git -c ... commit -m "R-02: ..."`; `git push -u origin task/R-02-deploy-first-run-fixes-v2`; (gh) close pull request #8 | Replace pull request #8 | Commit `c5bb624`, pushed; owner merged it as pull request #9 (`14fb6f5`) |
| 2026-12-31 | `git fetch origin`; `git checkout -b task/R-02-ec2-deploy origin/main`; `git cherry-pick --no-commit c5bb624` | Branch for decision 0026; bring over the date corrections | Branch from `14fb6f5`; the cherry-pick was empty because pull request #9 had already merged it |
| 2026-12-31 | `git rm -r -q infra/hosting infra/bootstrap deploy/aws/deploy.sh deploy/aws/bootstrap.sh deploy/aws/check-env.mjs deploy/aws/check-env.d.mts tests/infra/check-env.test.ts` | Remove the Lightsail and Terraform hosting replaced by decision 0026 | Exit 0; the git-ignored `infra/hosting/terraform.tfvars` and provider cache left for the owner |
| 2026-12-31 | `git check-attr eol text -- deploy/aws/server-deploy.sh deploy/aws/test-rollback.sh` | Confirm the server scripts keep LF endings on every checkout | eol: lf for both |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "R-02: deploy to AWS the same way as CrisisLine (decision 0026)"`; `git push -u origin task/R-02-ec2-deploy` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `28bb4d3`, pushed; owner merged pull request #10; deploy runs 53073691016 and 53075543082 green |
| 2026-12-31 | `git fetch origin`; `git checkout -b task/T-052-dashboard-redesign origin/main` | Branch for the dashboard redesign | Exit 0 |
| 2026-12-31 | `git stash push -m redesign-src -- src/admin/web/render.ts src/admin/web/browser/main.ts src/admin/web/static/styles.css`; `git stash pop` | Confirm the new view tests fail on the old views | Exit 0 each; 6 tests failed without the redesign; diff restored |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "T-052: dashboard redesign"`; `git push -u origin task/T-052-dashboard-redesign` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `f5644a2`, pushed; owner merged pull request #11; deploy run 53080547177 green |
| 2026-12-31 | (gh, not git) `gh workflow run destroy --ref main -f confirm=sentinelvoice -f keep_data_snapshot=false` | Remove the AWS stack after the first deploy (owner: "Let us destroy this") | Run 53081119616, approved by the owner, success: stack and 14 parameters deleted |
| 2026-12-31 | `git fetch origin`; `git checkout -b task/R-02-first-deploy-record origin/main` | Branch to record the first deploy and destroy | Exit 0 |
| 2026-12-31 | `git add -A`; `git -c ... commit -m "R-02: record the first AWS deploy and destroy"`; `git push -u origin task/R-02-first-deploy-record` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `d63dd26`, pushed; owner merged pull request #12 |
| 2026-12-31 | `git fetch origin`; `git checkout -b task/T-052-enterprise-redesign origin/main` | Branch for the enterprise redesign | Branch from `40ea0d1` |
| 2026-12-31 | `git checkout -- src/admin/web/render.ts` | Undo a header rewrite that had changed the file's text encoding (found by a failing test) | Exit 0; the rewrite was redone with UTF-8 reads and `git diff --numstat` showed only the header changed |
| 2027-01-01 | `git check-ignore build/dashboard-preview/phase3/x.png` | Confirm the preview pages and screenshots stay out of the repository | Ignored |
| 2027-01-01 | `git add -A`; `git -c ... commit -m "T-052: enterprise dashboard redesign"`; `git push -u origin task/T-052-enterprise-redesign` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `befbf25`, pushed; the owner opened pull request #13; CI green, but GitGuardian flagged a synthetic test token in `tests/admin/web-ui.test.ts` as a Generic High Entropy Secret (not a credential) |
| 2027-01-01 | `git checkout -b task/T-052-enterprise-redesign-v2`; `git reset --soft origin/main`; `git -c ... commit -m "T-052: enterprise dashboard redesign"`; `git push -u origin task/T-052-enterprise-redesign-v2` | One clean commit without the flagged literal (replaced by `tok_SYNTHUSER0000000000042`), as for pull request #9; the old branch stays unchanged | Commit `36d9765`, pushed; owner closed #13 and merged pull request #14 (GitGuardian passed); the deploy run 53243964058 that the merge started ran no steps and was cancelled at the approval step |
| 2027-01-01 | `git checkout -b task/F-13-rbac-wording origin/main` | Branch for threat-model finding F-13 (wording) | Branch from `efc9c63` |
| 2027-01-01 | `git add -A`; `git -c ... commit -m "F-13: record the responder ticket rule"`; `git push -u origin task/F-13-rbac-wording` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | Commit `ed7da83`, pushed; owner merged pull request #15 |
| 2027-01-01 | `git checkout -b task/F-06-anchored-verification origin/main` | Branch for threat-model finding F-06 | Branch from `2a1da8f` |
| 2027-01-01 | `git stash push -q -m f06-src -- src contracts`; `git stash pop -q` | Confirm the new F-06 tests fail without the fix | 9 tests failed in 4 files with the old code; changes restored, stash empty |
| 2027-01-01 | `git add -A`; `git -c ... commit -m "F-06: check the audit chain against the sealed segments"`; `git push -u origin task/F-06-anchored-verification` | Commit (gate 14/14) and publish the branch; the owner opens the pull request | See the next update |
