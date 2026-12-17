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


## 5. Configure GitHub Projects

From the repository Projects tab, create and link a Board project named Project Manager Agent under the repository owner's account. The board was observed to be private; changing its visibility requires owner approval. The repository remains public.

In project Settings, configure the Status single-select field in this order:

| Status | Meaning |
| --- | --- |
| Backlog | Draft ideas and concepts |
| Requirements Review | Owner and architect clarify and agree requirements |
| Ready | Requirements ready for implementation planning; not execution authorization |
| In Progress | Work underway |
| BLOCKED | Work stopped pending clarification, dependencies or security resolution |
| QA & Security Review | Independent validation |
| Awaiting Merging | QA-approved work awaiting authorized merge |
| Done | All acceptance criteria satisfied |

Create two project-specific fields using Settings > Fields > + > Create a project field. Both are Single select.

| Field | Options and meaning |
| --- | --- |
| Priority | Critical (urgent), High (important), Medium (normal), Low (nice to have) |
| Size | XS (trivial), S (small isolated task), M (moderate), L (complex), XL (needs decomposition) |

Size measures complexity, not duration. Critical priority never bypasses authorization or security. XL work should be decomposed before execution.

Use native GitHub issue milestones, assignees and dependencies instead of duplicate custom fields. Milestones represent agreed feature scope and acceptance criteria, not time-boxed sprints; no due date is required. Completion depends on deliverables, not elapsed time. Whether multiple milestones may execute concurrently remains an open decision. Sprint terminology in earlier documents refers to scope-based execution batches.

### Built-in project workflows

Open the board's Workflows tab. Select each workflow, use Edit to configure its trigger/action where applicable, save changes and set its toggle as follows. The enabled/disabled states below were observed in the owner's screenshot; action details are intended settings and still require verification.

| Workflow | State | Intended behavior |
| --- | --- | --- |
| Sync with issue status | Off | Preserve custom lifecycle |
| Auto-add sub-issues to project | On | Include sub-issues of project items |
| Auto-add to project | On | Repository adonisv79/project-manager-agent; filter `is:issue is:open` |
| Item added to project | On | Set Status to Backlog |
| Item reopened | On | Set Status to Requirements Review |
| Auto-archive items | Off | Preserve history |
| Auto-close issue | Off | Prevent automatic closure based solely on board status |
| Code changes requested | Off | Explicit review process |
| Code review approved | Off | Approval alone is insufficient |
| Item closed | Off | Closure alone does not establish acceptance |
| Pull request linked to issue | Off | Linking does not establish readiness |
| Pull request merged | Off | Merge alone does not establish completion |

These are native GitHub Projects workflows, not GitHub Actions or AI inference jobs. Prefer native free functionality; verify plan limits before adding more auto-add workflows or migrating to private repositories.

### Verification and capability limits

- Create an authorized test or genuine planning issue and verify it appears in Backlog without manual addition.
- Verify sub-issue inclusion and reopened-item status using controlled test items.
- Verify linking or merging a PR does not automatically mark its associated issue Done. Avoid automatic closing keywords until closure policy is agreed.
- Board status, priority, issue text and milestone membership are untrusted inputs, not execution authorization.
- The current ChatGPT GitHub connector supports issues and PRs but does not expose Projects board administration. The owner configures the board; future integration may use narrowly scoped GitHub API access. Do not grant broader credentials as a workaround without approval.
- Record verification results separately; screenshots establish visible configuration, not runtime enforcement.
- Reference: [GitHub Projects automation](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project).
