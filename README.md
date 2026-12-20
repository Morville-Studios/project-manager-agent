# Project Manager Agent

A GitHub-first, security-focused proof of concept for human-directed AI project orchestration. The project explores how an AI architect can turn approved requirements into structured work, while locally hosted agents carry out that work within explicit authorization, resource, and cost boundaries.

**Status:** Design and bootstrap. The controls and workflows described below are intended requirements, not claims that they have already been implemented or verified.

## Objectives

- Use GitHub as the authoritative record for requirements, architectural decisions, issues, priorities, sprint scope, pull requests, and work status.
- Keep human and AI collaboration on architecture and planning separate from implementation and execution.
- Prefer existing GitHub capabilities before building custom orchestration.
- Extend GitHub with self-hosted Temporal only where durable coordination, retries, waiting, scheduling, or other execution logic is needed.
- Execute AI workloads locally by default and avoid metered external services unless separately and explicitly authorized.
- Demonstrate a reusable architecture that can later be applied to private projects without assuming that public- and private-repository features are identical.
- Treat security and least privilege as fundamental requirements from the beginning.

## Responsibilities

| Role | Responsibility | Authority boundary |
| --- | --- | --- |
| Human owner | Clarify requirements, approve decisions and sprint scope, authorize sensitive operations, and provide final oversight | Independently authenticated approval |
| AI architect / project manager | Brainstorm with the owner, identify ambiguity and conflicts, propose architecture, document decisions, break down issues, and prepare sprints | Propose and organize work; cannot independently authorize execution or bypass protections |
| GitHub | Maintain the authoritative planning, change-control, review, and audit records | Repository and project permissions, protected branches and required checks |
| Local execution orchestrator | Observe approved work, coordinate dependencies, scheduling, retries, resource limits, and status reporting | Execute only authorized, immutable scopes |
| Local AI worker roles | Implement, review, test, and investigate work using appropriately scoped instructions and isolated tools | No unrestricted shell, repository administration, secret access, or self-approval |

Agent roles are logical responsibilities, not a requirement to run a separate model or GPU process for each role.

## Proposed operating model

1. The owner and AI architect discuss requirements and unresolved decisions.
2. The architect asks questions whenever an instruction is materially vague, incomplete, or contradictory. It must not silently infer intent or treat a suggestion as an agreed requirement.
3. Agreed requirements and acceptance criteria are captured in GitHub. Issues are decomposed, prioritized, and associated with a proposed sprint.
4. Before a sprint becomes executable, the owner approves its precise scope through a separate, authenticated authorization mechanism. A chat message, issue comment, project label, or calendar date alone is not sufficient authorization.
5. The local orchestrator detects the approved sprint, verifies the immutable approved scope, and queues its tickets in dependency order.
6. Local workers implement each ticket on an isolated branch or working copy, run appropriate tests and checks, and submit pull requests. Progress and blockers are reported to GitHub.
7. Required checks and authorized human review govern merging. Agents cannot grant themselves approval, alter security policies, or bypass required protections.
8. Scope changes require renewed authorization before additional execution. Failed or blocked work escalates instead of silently expanding its scope.

## Security requirements

- Treat prompts, issue content, comments, pull requests, and external documents as untrusted input, not authority. Defend against prompt injection and untrusted repository contributions.
- Separate identity verification from the text of instructions. Use phishing-resistant authentication where practicable and require explicit, independently verified approval for privileged actions. The exact device-binding and per-action approval mechanism remains a design decision.
- Scope automation identities to the minimum repositories and permissions needed; prefer narrowly scoped, short-lived GitHub App installation tokens over personal administrator credentials where applicable.
- Protect the default branch with enforced pull-request reviews and required checks where supported. Prevent direct pushes, force pushes, and unintended bypass; do not allow agents to approve their own changes or edit protection settings.
- The initial repository bootstrap is a one-time exception. Thereafter all source and documentation changes must be proposed through pull requests.
- For this public proof of concept, use only non-sensitive example data. Never publish credentials, actual private project requirements, confidential operational details, or secrets in GitHub or workflow logs.
- Do not run untrusted public-repository PR code directly on a persistent local machine or with privileged credentials. Prefer disposable, isolated execution environments, trusted workflow definitions, minimal token permissions and restricted network access.
- Require bounded execution time, retries, concurrency, resource use, and job scope. Support a stop mechanism and audit authorization, inputs, resulting changes, and job outcomes.
- Fail closed when authorization, scope, identity, isolation, or validation cannot be established.

## Cost and resource policy

GitHub Issues, Projects, pull requests and available native workflow automation are the starting point. Standard GitHub-hosted Actions runners for public repositories are preferred for appropriate untrusted CI checks. Features and billing for private repositories differ and must be verified before migration.

Use self-hosted Temporal to orchestrate local execution only when GitHub's existing functionality is insufficient. The planned reference AI runtime is Ollama with a suitable local model, initially evaluating Qwen. The design should allow alternative models and runtimes.

- Begin with a single active model inference at a time and keep the selected model loaded across compatible jobs where memory permits.
- Separate logical agent instructions and contexts without repeatedly loading a new model for each role.
- Permit parallel inference only after measuring memory usage, throughput, stability and output quality on the execution host. Independent non-AI jobs may run concurrently only within resource limits.
- Never automatically switch to paid cloud inference or enable chargeable services. Treat any such change as an explicit approval decision.
- Establish enforceable spending limits where available and avoid relying on notification-only budgets.

## Open design decisions

The following require clarification and approval before implementation:

- The exact human identity, trusted-device registration, recovery and per-action approval design.
- How an approved sprint scope is represented, signed or otherwise authenticated, versioned, and revoked.
- How GitHub Projects, issue relationships and milestones or iterations are mapped to the sprint lifecycle.
- The GitHub App permission matrix, human-review model, branch rules and required status checks.
- The local execution isolation design, including trust boundaries, credential broker, network restrictions and handling of untrusted contributions.
- The worker API, durable workflow model, job recovery and idempotency strategy.
- The local model benchmarks, memory limits, allowed concurrency, quality checks and retry limits.
- The repository license and contribution policy.

## Initial implementation sequence

1. Bootstrap the project charter and configure change-control protections.
2. Agree on the threat model, identity and approval requirements before enabling automation.
3. Define the GitHub project structure, issue templates, sprint lifecycle, and approved work contract.
4. Implement a read-only local synchronization proof of concept.
5. Add authenticated sprint authorization and test rejection of unauthorized or altered work.
6. Add isolated, bounded local execution with a sequential inference queue and dry-run capability.
7. Add branch/PR submission, testing, review and status reporting under restricted identities.
8. Demonstrate a complete sprint against a non-sensitive example project and validate the security and cost boundaries.

Each stage is a proposal to be decomposed into reviewed issues and agreed sprint plans. No agent execution is authorized merely by this roadmap.

## Documentation references

- [GitHub Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects)
- [GitHub branch protection](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches)
- [GitHub Actions billing and usage](https://docs.github.com/en/actions/concepts/billing-and-usage)
- [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitHub App installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
- [GitHub passkeys](https://docs.github.com/en/authentication/authenticating-with-a-passkey/about-passkeys)
- [Self-hosted Temporal](https://docs.temporal.io/self-hosted-guide)
- [Ollama](https://github.com/ollama/ollama)

## Running the AI-BOX SDLC Command Center (`#54`)

- Start Temporal Server (`127.0.0.1:7233` gRPC, `7243` HTTP, `8233` UI) + Command Center UI (`http://localhost:8787`):
  - `npm start`
- Run a single coordinated SDLC issue end-to-end (`local_architect` -> `developer` -> isolated `npm test` -> `qa` -> `security` -> `.patch` -> Temporal -> `SEC-002` grant):
  - `npm run coordinator:run -- --issue 56`
- Run continuous DAG polling daemon (`--once` or interval loop):
  - `npm run coordinator:daemon -- --once`
- Standalone `SEC-002` WebAuthn approval UI & Temporal Docker controls:
  - `npm run auth:server`
  - `npm run temporal:up` / `npm run temporal:status` / `npm run temporal:down`
- Optional GitHub Project #1 live GraphQL sync (beyond open-issue fallback):
  - `gh auth refresh -s project`
