# Repository setup guide

This guide records the intended bootstrap configuration for the public proof of concept. It is not evidence that settings have been saved or tested. See issue #1 for verification. Prefer free GitHub features and do not enable paid services without explicit owner approval.

## 1. Create and connect the repository

Create a public GitHub repository with default branch `main`. Bootstrap README.md once before enforcing PR-only changes. Enable Issues and use GitHub Projects for planning when configured. Public repositories must contain no secrets or private project data. A public repository is not automatically licensed for reuse; licensing remains an open decision.

Connect ChatGPT's GitHub integration using GitHub authorization, limiting installation access to this repository. Never paste credentials into chat or commit them. The current connector acts under the connected user and reports admin-level repository access; this is not a least-privilege end state. Verify installation scope separately. Use passkeys or MFA for owner authentication. Chat prompts are not independently authenticated approval.

### ChatGPT GitHub plugin installation

1. In ChatGPT, open Settings > Plugins (or the plugin directory) and select GitHub.
2. Connect the plugin and follow the GitHub authorization screen. Sign in to the intended GitHub account using MFA or a passkey.
3. Where GitHub offers repository selection, choose Only select repositories and select the intended repository. Review requested permissions before approving. Do not authorize unrelated repositories.
4. Return to ChatGPT and enable the GitHub plugin in the project conversation if needed.
5. Ask ChatGPT to retrieve repository metadata and README.md. Verify the repository name and reported permissions.
6. Test issue creation, working-branch creation and PR submission with owner authorization. Do not test by pushing directly to main.
7. Review the installed integration and repository scope in GitHub account Settings > Applications. Revoke or restrict access there and disconnect the plugin in ChatGPT when no longer needed.

UI labels may vary. The connector does not create separate PM, QA or security identities; actions may be attributed to the connected account. Repository admin permissions reported by the API are not proof of the integration's exact effective permission scope. Do not treat chat instructions as independently authenticated approval.

## 2. Create a branch ruleset

As repository owner, open Settings > Rules > Rulesets > New branch ruleset. Suggested name: Protect main. Set enforcement to Active, target the default branch (main), and leave the bypass list empty. Do not target all working branches.

### Bootstrap settings

| Rule | Setting |
| --- | --- |
| Restrict creations | Off |
| Restrict updates | Off |
| Restrict deletions | On |
| Require linear history | Off |
| Block force pushes | On |
| Require a pull request before merging | On |
| Required approvals | 0 (temporary) |
| Dismiss stale pull request approvals when new commits are pushed | On |
| Require review from specific teams | Off |
| Require review from Code Owners | Off |
| Require approval of the most recent reviewable push | Off |
| Require conversation resolution before merging | On |
| Require an additional approval for unattributed Copilot pull requests | On (effective when nonzero approvals required) |
| Allowed merge methods | Squash only |
| Automatically request Copilot code review | Off |
| Require deployments to succeed | Off |
| Require status checks to pass | Off |
| Require code scanning results | Off |
| Require code quality results | Off |
| Require minimum code coverage | Off |
| Require signed commits | Off |

Save the ruleset. Reopen it and verify Enforcement status is Active; a successful creation banner alone does not establish enforcement. If Disabled, select Active and save again. Confirm the repository permits squash merges. Record any UI or plan differences in issue #1 rather than silently substituting settings.

## 3. Verify before declaring bootstrap complete

- Confirm the saved ruleset is active, targets main and has no bypass entries.
- Confirm direct pushes, force pushes and deletion of main are prohibited. Use a disposable test repository or non-destructive verification for destructive cases; never attempt to delete or force-push production main.
- Verify a working branch can be created and a PR opened.
- Confirm unresolved review conversations prevent merging.
- Record evidence and limitations in issue #1. Do not close the issue until the owner accepts the results.

Zero required approvals and absent required checks mean a write-capable actor may still merge a PR. No autonomous merges or sprint execution are authorized in this phase. A written policy alone cannot enforce this restriction.

## 4. Harden before enabling agents

- Establish independent reviewer and restricted automation identities, then require independent approval and approval of the latest reviewable push. Prevent self-approval and stale approval reuse.
- Add trusted CI workflows and require their status checks; bind checks to the expected source where supported. Protect workflow and security policy changes.
- Evaluate free public-repository CodeQL, secret scanning and dependency scanning; configure merge-blocking results after successful test runs. Evaluate code quality and coverage tools separately; do not assume a native paid feature is necessary.
- Establish signed-commit compatibility for human and automation identities before requiring signatures. Signatures do not prove who dictated a chat prompt.
- Keep untrusted PR execution off persistent local hosts. Use isolated disposable environments, restricted credentials and network access.
- Keep paid AI review and metered inference disabled unless explicitly approved.
- Establish independently authenticated sprint authorization, immutable approved scope and resource limits before local execution.
- Reassess feature availability and costs before applying this guide to private repositories.

## References

- [GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets)
- [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitHub passkeys](https://docs.github.com/en/authentication/authenticating-with-a-passkey/about-passkeys)

Maintain this guide through pull requests whenever repository settings or security policy change.
