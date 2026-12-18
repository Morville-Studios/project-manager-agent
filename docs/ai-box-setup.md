# AI-BOX setup and local Qwen pilot

Status: bootstrap implementation for #23; pilot assignment #24. Review this change before running it on a trusted checkout of merged main. No autonomous execution, real signing-key provisioning or merge is authorized by this guide.

## Quick start

Requirements: existing Node.js 22.18 or newer and npm, Ubuntu/systemd for credential-related probes, a trusted Ollama server on 127.0.0.1:11434 and an installed local Qwen model. OpenCode is detected as an existing tool; no installation, downloads, npm dependencies or cloud providers are introduced. Use a non-root local operator. Confirm the server's cloud features are disabled (Ollama supports OLLAMA_NO_CLOUD=1 or disable_ollama_cloud in its server configuration; see [Ollama FAQ](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)). Configure that separately using the existing service configuration and verify after restart; this script does not change services. The local-only confirmation is an operator attestation, not independently enforced network isolation.

From the trusted, merged repository checkout:

```sh
git pull --ff-only
npm run setup
```

The setup prints categorical checks, discovers installed local Qwen tags, and asks whether to prepare the assigned pilot. If multiple matching tags exist, press Enter for the recommended installed 32K reference variant, or enter the exact desired tag. For complex future development tasks, the recommended reference variant is 64K, subject to resource verification. Confirm RUN and LOCAL. Inference is bounded to one request plus at most one formatting retry after a rejected response. No downloads, network/API retries, or other providers. Validation failures identify the field and reason without logging raw model output. It reads the public issue #24 and main revision before inference. A changed assignment stops the run. Model output is constrained to a documentation summary and three to five checklist items. The generated proposal is printed and saved in ignored local state at `.ai-box/pilot-24.json`. The file is not a credential or proof of inference provenance; review before sharing. Re-running reuses the preview rather than spending more compute. If the base or issue changes, retain the old preview for audit if needed and deliberately remove it before generating a new one. A lock prevents overlap within the same checkout; reconcile stale locks manually after confirming no run is active.

Other commands:

| Command | Behavior |
| --- | --- |
| `npm run setup:check` | Read-only probes; no inference or GitHub writes. Missing optional tools are printed, not installed. |
| `npm run setup:diagnose` | One local Qwen request, plus at most one formatting retry, using categorical preflight observations only. Advice is printed locally; never executed or transmitted to GitHub. |
| `npm run setup:pilot` | Preflight and explicit confirmation for the pinned pilot. |
| `npm run setup:broker-check` | Explicit owner-approved dummy credential isolation gate; no real App keys. |
| `npm run setup:broker-deploy` | Root-owned transient broker service and dummy network denial smoke test. |
| `npm run setup:broker-live` | Separately approved, owner-operated read-only App bootstrap; no write token. |
| `npm test` | Dependency-free validation and mocked publication tests. |
| `npm run setup:publish` | Future owner-authorized draft PR and issue response using a separate broker-provided runtime token. See gate below. |

Preflight checks executable presence, TPM detection, host-key presence, privileged group membership, Ollama systemd unit configuration and local model inventory. A configured non-root service user is not proof of effective isolation. Command presence is not evidence of container or Temporal health. This increment does not run privileged credential tests, alter services, provision credentials, run generated code or launch Temporal. Prior dummy credential evidence remains in [credential-verification.md](security/credential-verification.md). Automate those dummy tests in a separately reviewed increment.

## First live pilot before the credential broker is ready

Run setup once on the AI-BOX. After reviewing the output, provide only the public-safe preview JSON (not logs or private data) to the architect. The architect may submit the exact generated documentation on a working branch, link a draft PR and comment on #24 through the existing GitHub connector. In that case the artifact is model-generated, publication is architect-mediated, and the PR is not attributed to the local GitHub App. The architect independently reviews the content and scope and records the outcome. No automatic issue closure or merge.

The runtime assignment is explicitly pinned to issue #24, not an ordinary GitHub user assignment; native project auto-add is expected but board membership is not independently verified. Assignment is planning metadata, not execution authorization.

## Direct publication gate (not activated)

The code contains a bounded publication path, separate from inference. Do not attempt live publication until the developer App installation, exact permission scope, runtime credential broker, independent authorization and token delivery have been reviewed and verified under SEC-002/SEC-003. Do not supply an owner PAT, app signing key, environment-variable token, or plaintext persistent token file. The publisher expects a short-lived developer App installation token at `$CREDENTIALS_DIRECTORY/developer-installation-token` from a separately trusted service. The broker must verify the developer App identity and mint the token scoped to this one repository with only the required permissions. There is no broker or token-minting implementation in this increment. Token-prefix and repository-inventory checks do not independently establish app identity or permission scope; rely on the reviewed broker for that.

The publisher requires an interactive approval of the exact preview fingerprint, revalidates the issue, requires unchanged main SHA, checks the installation repository inventory, and stops if a prior PR is found. It only creates branch ai-box/pilot-24, adds docs/examples/local-qwen-pilot.md, opens a draft PR and posts the response to issue #24. Model text cannot choose API routes, refs, filenames, command arguments, token, status or merge action. A failed API mutation does not retry; inspect the issue, branch and PR for partial results and reconcile manually. The fingerprint binds the proposed content; the local terminal confirmation is not the future independently authenticated passkey approval. Run only from a trusted reviewed release. Do not use the publisher for untrusted PR-supplied code.

The developer App's PR write permission is documented as an accepted permission for issue commenting; test actual compatibility with the selected installation before enabling it. See [GitHub issue comments](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) and [installation token scoping](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app).

## Design rationale and verification

Related threats: T01, T02, T04, T05, T06, T07, T08, T09 and T12. Related decisions: SEC-002, SEC-003, GOV-005, GOV-007; issue #23. Proposed implementation choices: native TypeScript on Node avoids dependency installation; deterministic checks and a fixed loopback Ollama chat request separate proposal generation from side effects. OpenCode is useful later for isolated implementation work, but launching it now would introduce filesystem, shell, plugin and provider capabilities before the sandbox and broker are verified. A structured local diagnostic can help the operator without granting execution. One local inference at a time per checkout, timeout, output limit, explicit model choice, fixed pilot scope, no redirects, and a single formatting-only retry reduce compute and injection risk. A lock is not a distributed lease; production isolation, egress controls, durable queue, authenticated authorization, protected audit storage, and independent review are still required.

Tests cover valid output, malformed and extra fields, markup/link rejection, duplicate items, local model filtering, changed issue, invalid preview, installation repository scope, stale main, duplicate PR mocked exact four-write publication order, and bounded local formatting retry with sanitized feedback. Schema validation is not proof of factual correctness or absence of prompt injection. Real Ollama output, App credentials and live publishing must be verified on the AI-BOX; mocked responses and simulated PR numbers are not live evidence. Local execution errors and timeouts stop without automatic retries. Only invalid model formatting gets one fresh attempt using sanitized validation feedback. Timeout does not guarantee that a remote model process immediately cancels generation. No paid service is enabled by this code.

Reference APIs: [Ollama model listing](https://docs.ollama.com/api/tags), [chat request](https://docs.ollama.com/api/chat), [GitHub contents API](https://docs.github.com/en/rest/repos/contents).

### Pilot observation — 2026-12-18

Owner-provided AI-BOX output confirmed preflight tool detection, TPM2, host key presence, Ollama active with non-root service configuration, and local Qwen model discovery. The first live Qwen 3.8 27B response failed output validation; the original generic error did not identify the field or exact cause. No preview or PR was published. The correction aligns the schema and instructions with the validator, adds field-level sanitized errors and permits only one formatting retry. Live acceptance remains pending. No credential or permission changes.

## Context and generation policy (owner-approved, issue #23)

Keep context capacity separate from response generation. Larger context retains more repository and conversation data but consumes additional memory. Do not equate context capacity with a guarantee of a complete response.

| Workload | Preferred reference model | Context | Output budget |
| --- | --- | --- | --- |
| Current setup and small documentation pilot | qwen3.8:27b-32k | 32768 | 4096 tokens per attempt; at most two attempts |
| Future ordinary development, planning and issue analysis | qwen3.8:27b-32k | 32768 | Task-specific bounded budget; to be implemented per task contract |
| Future complex development, architectural analysis, QA and security review | qwen3.8:27b-64k | 65536 | Task-specific bounded budget; to be implemented per task contract |

For future development dispatch the selector recommends 64K when available, with 32K as a lower-memory alternative; the orchestrator must still classify work complexity and authorize the actual budget. The current commands do not execute development tasks. A plain installed model can be explicitly selected for simple work. If it has no configured context, the setup CLI requests a conservative 8192 tokens. The CLI does not silently downgrade a configured model, change its Modelfile, download a model or switch providers. Setup accepts only configured/requested contexts from 8192 to 65536 tokens; larger or smaller explicitly configured windows stop, as do named extended variants without matching explicit num_ctx.

The chosen tag is inspected using the loopback Ollama POST /api/show endpoint. The configured num_ctx must match a named context variant, e.g. 32768 for 32K or 65536 for 64K. The reported native context capacity is checked when present. The actual requested context and bounded num_predict are passed into the chat request explicitly. Choosing 64K requires an explicit memory-use acknowledgement. After each inference, Ollama GET /api/ps must report the exact requested running context for that model; missing or mismatched evidence rejects the result. Runtime context, model bytes, bytes reported in VRAM, and token counts are printed locally (when available). These are observational metrics, not proof of resource isolation, hardware stability, or a long-input performance benchmark. Token-limit termination is not accepted as success, even if JSON happens to parse.

### AI-BOX validation

After merging and pulling this change, run `npm run setup:diagnose` to verify a context variant with a real bounded local inference without modifying the existing issue #24 preview or writing to GitHub. Choose the recommended 32K variant by pressing Enter; to evaluate 64K, select qwen3.8:27b-64k and confirm 64K when requested. Run one variant at a time. Compare configured, requested, and observed context, and reported model/VRAM sizes. Do not automatically retry a context mismatch or out-of-memory failure; choose a reviewed smaller model explicitly on a later run. Do not claim full context utilization merely because the observed window is large; longer representative workload benchmarks and resource limits remain separate acceptance work.

Rationale: owner reported previous truncated responses and requested using existing extended-context variants. Related threats T06/T07 (compute exhaustion and paid fallback), and T02/T05 (model output is data; task budgets must be enforced outside the model). Sequential local inference, explicit sizes, bounded output, and fail-closed runtime checks are preferred to unbounded token generation, silent fallback or assuming a tag proves configuration. No OpenCode sandbox, autonomous agent dispatch, credential or permission changes in this increment.

References: [Ollama context length](https://docs.ollama.com/context-length), [Modelfile parameters](https://docs.ollama.com/modelfile), [show model details](https://docs.ollama.com/api-reference/show-model-details), [running models](https://docs.ollama.com/api/ps).

## Credential broker isolation gate (issue #29)

Status: broker core and dummy verification automation, not deployed. Related SEC-002, SEC-003, GOV-007; threats T01, T02, T04, T05, T08, T12. Keep model inference separate from credential handling. The first broker increment has no listener or live CLI and does not expose a token to the model, worker or setup diagnostics. It is intentionally limited to a fixed read-only developer App verification; no generic HTTP proxy or worker-supplied API path.

From the reviewed merged checkout, as the owner:

```sh
npm run setup:broker-check
```

Type VERIFY for both SEC-003 profiles (preferred on the TPM2-capable reference host), or VERIFY-HOST to explicitly test only the standard profile. This is a single interactive dummy-only run. The script asks before calling sudo, then uses bounded transient systemd units and the existing host key. It never generates, prints, replaces or copies the host key. It verifies root ownership/mode, both selected encryption roundtrips, credential delivery to non-root DynamicUser units, host-key denial, explicit cross-service permissions denial while the holder remains active, and invalid credential startup failure (243/CREDENTIALS). No network is available to the dummy service; home and host writes are restricted. Temporary ciphertext and invalid fixtures are removed and the holder is stopped on exit; the persistent host key remains untouched. Cleanup failure is reported. No GitHub App key, API call, model inference, permanent service or new user is created. Share only sanitized PASS/failure lines, not real credentials. Never run a PR-supplied script or use a root shell.

The existing host key is on unencrypted media in the reference deployment. Host-only encryption remains vulnerable to offline theft of both key and ciphertext; prefer host+TPM2, and plan disk protection and owner-controlled revocation/reprovisioning. A failed TPM test must not silently fall back to host-only.

### Broker core and future activation gates

The deterministic core verifies the registered developer App's immutable ID, slug and organization owner, verifies selected-repository installation identity and suspension state, and uses a time-bounded RS256 App JWT to request an installation token with only the pilot repository ID and Issues read permission (Metadata read is implicit). It validates returned expiry and exact permission map, confirms the token's repository inventory, reads only the pinned pilot issue, then revokes the token even when a post-mint validation fails. Only a sanitized verification receipt is returned. Network calls use the fixed GitHub API origin, no redirects, bounded response size and timeout, and no retries. A failed revocation is an explicit failure; token loss after an uncertain mint response may require owner revocation or expiry. The repository inventory verifies *token* scope, not the full App installation inventory. Verify actual saved App permissions and selected repository separately before key provisioning.

At the earlier #29 increment, the read-only operation was not exposed as a live service. The later owner-operated #31 bootstrap below supersedes that deployment gate only for the explicitly approved read-only verification. Before real signing-key generation or use: review the dummy isolation results, agree the root-owned deployment path and trusted system Node runtime, install a dedicated service identity with encrypted systemd credentials and necessary HTTPS-only egress controls, verify separation from Ollama and any Docker/LXD/admin group, confirm installation selection and role permissions, and implement SEC-002 independent authenticated approval. The dummy no-network profile cannot simply become the live GitHub service. Do not pass a private key or token to npm, OpenCode, chat, repository, worker environment, or a general model tool. Rotations/revocations and recovery must be owner-controlled and tested. Root/trusted runtime compromise is out of the credential boundary.

Tests exercise ephemeral RSA JWT signing, exact requested token scope, incorrect App/installation rejection, expiry/permission/repository rejection, revocation on error, and sanitized failure handling. Shell syntax was checked in development; real systemd unit behavior and network/App calls were not executed there. The read-only core is not yet a credential provisioning tool or production permission broker, and does not authorize publication, merges or user administration.

References: [systemd credentials](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html), [GitHub App JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app), [Installation access tokens](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app).

## Owner-operated developer App bootstrap (issue #31)

The owner explicitly approved a narrow, one-time read-only bootstrap using separately authenticated GitHub settings and local sudo authentication. This exception is not the autonomous passkey approval mechanism described by SEC-002. Work execution, writes/merges and the other four App identities remain disabled.

Use a reviewed, merged main checkout. The command below performs deployment and dummy service checks before requesting any real key:

```sh
npm run setup:broker-live
```

If only the deployment/sandbox smoke test is desired, run `npm run setup:broker-deploy` instead. This stops before key provisioning and GitHub requests. Both commands explicitly confirm DEPLOY, encryption profile (TPM2 preferred, HOST explicitly selected for weaker standard profile), and local sudo authentication. They check tracked checkout cleanliness, require a root-owned Node.js >=22.18 executable and protected ancestor paths, and install only the two reviewed broker modules under /opt/project-manager-agent-broker (root-owned). They do not add users or enable a permanent service. System Node package installation is explicitly optional, only when the trust/version check finds no suitable runtime. If no trusted Node runtime is available, the setup first checks the existing APT candidate. It shows the package source and simulated exact-version dependency plan, requires explicit INSTALL-NODE approval and local sudo authentication, and installs only via the existing authenticated package configuration (no new repositories, cache update, removals, unauthenticated packages or forced yes). If no eligible candidate exists, stop and arrange a reviewed system installation; do not use an owner-writable or home-directory Node binary. The interactive development runtime is not copied or changed by the script; the system package may coexist with it.

The transient DynamicUser service reads a systemd encrypted credential, has no privileged group, denies host-key access, restricts filesystem writes, and uses an address allowlist of the fixed GitHub API hostname's resolved public IPv4 addresses and the Ubuntu resolved DNS stub (127.0.0.53). A controlled owner loopback listener must be reachable before and after the service probe while unreachable inside the service; a reachable or inconclusive negative probe stops deployment. Systemd IP filtering is address-based, not port-level or comprehensive network policy; the trusted broker restricts requests to the fixed HTTPS API origin, verifies TLS normally, rejects redirects, strips proxy/TLS override environment variables and exposes no request proxy. IP changes, lack of BPF enforcement, unsupported DNS configuration or network errors fail closed; no fallback to unrestricted networking. This does not validate untrusted-code isolation or all possible egress paths, and cannot protect against a compromised root/trusted runtime.

### Developer App installation and private key

After the dummy gate passes, choose READONLY only if personally authorizing this approved one-time bootstrap. If no encrypted credential already exists, the tool pauses for the path to a local private key file. Use the GitHub organization [App settings](https://github.com/organizations/Morville-Studios/settings/apps), choose **morville-agent-developer** (App ID 6264319), verify ownership and the previously approved role permissions, and use Install App to select ONLY project-manager-agent. Review the repository selection, then generate a private key from the App settings after authenticating as the owner. Do not generate keys for the other Apps. Save the downloaded key to the AI-BOX through a trusted owner-controlled channel if the browser is on another computer. Do not send it to the architect or model, paste the PEM into a prompt, commit it or use an owner PAT.

Enter only the owner-owned local file path at the terminal prompt. The setup restricts the source file to mode 0600, encrypts it via stdin with the selected explicit profile, and stores it in the dedicated root-only /etc/credstore.encrypted/project-manager-agent directory, with no overwrite of an existing profile credential. It never prints the key. The source file remains on disk: after successful encrypted verification, remove the plaintext download if no separately approved protected backup is required, and check browser download locations, sync and backup exposure. Ordinary removal is not guaranteed secure erasure on SSDs. If a key is exposed or lost, revoke it in GitHub App settings and provision a replacement through a reviewed rotation procedure; do not silently fall back to another profile. Root-controlled recovery/rotation still needs a tested procedure.

The broker obtains a read-only installation token scoped to the single repository ID and Issues read (implicit Metadata read); verifies scope, reads issue #24 and revokes the token. It reports only the sanitized receipt (App ID, installation ID, repository ID, issue number, tokenRevoked). Failure stops; reconcile existing encrypted credential and key state before retrying. The App registration itself has broader approved development permissions; the live check does not issue a write-capable token or verify permission broker controls for publication. The owner retains responsibility for installation selection and independent authorization. No autonomous execution is authorized.

Tests: 18 automated tests pass in development, including a positive-reachability negative probe regression fixture; deployment shell syntax checked. Actual service identity, BPF network denial, encryption, GitHub authentication and revocation must be verified on the AI-BOX. Do not report success until the real sanitized receipt is obtained.

### Runtime dependency observation

Owner-provided first live invocation stopped before deployment because no root-owned Node.js >=22.18 runtime was detected. The existing interactive runtime did not satisfy the protected path check. The corrected setup offers an explicitly approved, exact-version APT installation after displaying the package origin and simulation. The reference Ubuntu 26.04 package is available in universe ([Ubuntu package information](https://packages.ubuntu.com/resolute/nodejs)); the actual configured candidate must pass local checks. No arbitrary binary copied or ProtectHome relaxed. This installation is optional, preserves the separate broker runtime trust boundary, and remains owner-authorized.

### TypeScript runtime compatibility observation

The owner-provided deployment output confirmed Ubuntu system Node v22.22.1 at /usr/bin/node, but the transient service failed with ERR_UNKNOWN_FILE_EXTENSION for the TypeScript entrypoint. No real credential was provisioned. Testing PR #34 on AI-BOX showed that `/usr/bin/node` (Ubuntu 26.04 package `22.22.1+dfsg+~cs22.19.15-1ubuntu1`) is compiled with `node_use_amaro: false` (`process.features.typescript: false`), so explicit `--experimental-strip-types` also fails with `ERR_NO_TYPESCRIPT: Node.js is not compiled with TypeScript support`.

Rather than introducing a build step, external compiler dependency, or weakening `ProtectHome` by substituting a user-managed Node binary, the two root-owned broker runtime modules (`scripts/credential-broker.mjs` and `scripts/broker-service.mjs`) now use native ES module JavaScript. `scripts/broker-deploy.sh` still performs a preflight module import check with `/usr/bin/node` before privileged deployment and removes any stale `.ts` broker files from `/opt/project-manager-agent-broker`. Actual privileged deployment, systemd sandbox execution, and live GitHub verification remain owner-operated gates on merged `main`.
