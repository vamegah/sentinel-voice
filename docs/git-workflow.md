# Git workflow

Applies to everyone and every agent working in this repository. Enforced in part by `.kiro/hooks/shell-scope.json` and `.kiro/policies/release-policy.json`.

Remote: `origin` = https://github.com/vamegah/sentinel-voice.git (public).

Owner decision 2026-12-23: push often and merge into `main` often. Pull requests are not required while the team is one person.

1. Work on a branch named `task/<task-id>-<short-name>` (for example `task/T-001-toolchain`). Other allowed prefixes: `feature/`, `fix/`, `chore/`, `spec/`, `docs/`.
2. Push the task branch after each meaningful commit.
3. When the task's checks pass, merge it into `main` with `git merge --no-ff`, then push `main`. Delete the merged branch only with the lower-case `-d` option.
4. Before every merge into `main`, run `.kiro/hooks/scripts/validate-release.ps1`. It checks scope, dependency pins, the contract-first rule, secret-looking files and content, whitespace, and the configured quality checks. Do not merge on a failure.
5. Never force-push, never reset the working tree destructively, never clean untracked files forcibly, never delete branches with the capital-D option, never skip git hooks, never change git configuration, never recursively force-delete. The shell hook blocks these; run them by hand only with an explicit reason.
6. Commits are small and reference the task ID. Automatic commit and push (`.kiro/hooks/auto-commit.json`) stays disabled unless the owner enables it in `release-policy.json`.
7. No secrets, judge credentials, Twilio identifiers or real personal data in any commit, branch or push (rules 00, 40, 50). The repository is public, and commit author names and emails are public too.
