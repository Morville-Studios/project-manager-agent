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

Status: **verified** for one-time owner-operated read-only bootstrap on AI-BOX (`#31`, `SEC-003`, `GOV-006`). This exception is not the autonomous passkey approval mechanism described by `SEC-002`. Work execution, writes/merges, and the other four App identities remain disabled.

For key rotation, revocation, and recovery procedures, see [credential-rotation.md](security/credential-rotation.md).

### 1. Fresh AI-BOX setup and verification procedure

Run all commands from a clean, reviewed checkout of merged `main` as the non-root owner in an interactive terminal:

```sh
git checkout main
git pull --ff-only
```

1. **Trusted system Node.js installation and validation**
   - `scripts/broker-deploy.sh` requires a root-owned Node.js `>=22.18` executable whose entire parent path is root-owned and not group/world-writable (`ProtectHome=yes` blocks home-directory `nvm` or user-managed binaries).
   - On AI-BOX, the interactive Node runtime (`v26.13.1`) coexists with the Ubuntu system package `/usr/bin/node` (`v22.22.1`, `22.22.1+dfsg+~cs22.19.15-1ubuntu1`).
   - If no trusted runtime is found, `broker-deploy.sh` inspects `apt-cache policy nodejs`, displays the simulated `apt-get -s` plan, and prompts for `INSTALL-NODE` plus `sudo` authentication before installing the exact candidate via existing authenticated APT sources (no repository additions, cache updates, removals, or forced yes).
   - Before privileged deployment, `broker-deploy.sh` runs a non-privileged preflight import check of `scripts/broker-service.mjs` using `/usr/bin/node` with `preflight` as `process.argv[1]` so `main()` is not invoked.

2. **TPM2 and systemd credential prerequisites**
   - Verify TPM2 availability: `systemd-analyze has-tpm2` should report `yes` (firmware, driver, system, subsystem, and `libtss2` libraries).
   - Verify the persistent systemd host key exists at `/var/lib/systemd/credential.secret` with owner/mode `0:400` (created once via `sudo systemd-creds setup` during initial host provisioning; never print or copy this key).
   - Run the dummy isolation gate before any real key is provisioned:
     ```sh
     npm run setup:broker-check
     ```
     Type `VERIFY` to test both `host` and `host+tpm2` profiles (`VERIFY-HOST` tests `host` only), then authenticate with `sudo`. Confirm dummy credential delivery, host-key denial, cross-service `Permission denied` while the holder is active, and `243/CREDENTIALS` startup failure on invalid ciphertext.

3. **Broker deployment commands and expected confirmation prompts**
   - To run only the root-owned deployment and dummy network-denial smoke test (stops before key provisioning and GitHub requests):
     ```sh
     npm run setup:broker-deploy
     ```
   - To run deployment, dummy smoke test, and the one-time read-only GitHub App verification:
     ```sh
     npm run setup:broker-live
     ```
   - Expected interactive prompts (in order):
     1. `INSTALL-NODE` (only if no trusted root-owned Node.js `>=22.18` is present), followed by `sudo` password.
     2. `DEPLOY` to approve installing `scripts/credential-broker.mjs` and `scripts/broker-service.mjs` into root-owned `/opt/project-manager-agent-broker` (removing any stale `.ts` broker files) and running the transient `DynamicUser=yes` dummy smoke test.
     3. Encryption profile: `TPM2` (preferred, uses `host+tpm2`) or `HOST` (explicitly selected standard profile; weaker against offline theft). No silent fallback.
     4. `sudo` authentication for root-owned installation, `systemd-creds`, and `systemd-run`.
     5. For `--verify` (`setup:broker-live`) only: `READONLY` to confirm owner-operated read-only bootstrap.

4. **GitHub App registration, permissions, and repository selection**
   - Navigate in authenticated GitHub organization settings using the current GitHub UI path:
     `Registered GitHub Apps` > `Edit` (**morville-agent-developer**, App ID `6264319`) > `Install App`
   - Install the App on **only** `Morville-Studios/project-manager-agent` (repository ID `1499961954`); do not select all repositories.
   - Verify the registered App permissions match the approved developer App profile:
     - Read-only: `Actions`, `Checks`, `Issues`, `Metadata`
     - Read and write: `Contents` (`Code`), `Pull requests`
   - Note: Although the App registration holds approved development permissions, `setup:broker-live` requests an installation token scoped **only** to `repository_ids: [1499961954]` and `permissions: { issues: 'read' }` (with implicit `metadata: 'read'`). No write-capable token is minted.

5. **Private key generation, local file provisioning, and encrypted storage**
   - In the App settings page, open `Credentials` > `Key pairs` (not `Client secrets`) and generate a private key.
   - Save the downloaded `.pem` file on AI-BOX via a trusted owner-controlled channel. Never paste the PEM into chat, prompts, logs, or repository files.
   - When `setup:broker-live` finds no existing encrypted credential at `/etc/credstore.encrypted/project-manager-agent/developer-app-tpm2.cred` (or `developer-app-host.cred`), it prompts for the local file path:
     - Verifies the path is an owner-owned regular file (not a symlink) between 1 and 16384 bytes, and sets mode `0600`.
     - Encrypts the key via `stdin` using `systemd-creds encrypt --with-key=<profile> --name=developer-app-key` into a temporary root-only directory under `/etc/credstore.encrypted/project-manager-agent` and hard-links it to the target `.cred` path (`0:600`, no overwrite of an existing credential).

6. **Read-only authentication, token revocation, and verified output (issue #31)**
   - The transient `DynamicUser=yes` service resolves `api.github.com` public IPv4 addresses immediately before startup, restricts network egress to those IPv4 addresses plus `127.0.0.53/32`, verifies an unrelated loopback port is denied (`EACCES`/`EPERM`), mints a read-only installation token, verifies token expiry, exact permissions, and single-repository inventory, reads public issue `#24`, and revokes the token (`DELETE /installation/token`).
   - Owner-verified AI-BOX output recorded in issue `#31` (after PR `#35`):
     - Runtime: system Node `v22.22.1` (`/usr/bin/node`), `TPM2` (`host+tpm2`) profile.
     - Dummy smoke test: `PASS` (service identity, dummy credential delivery, host-key denial, unrelated loopback denial).
     - Live read-only receipt: `appId: 6264319`, `installationId: 194305360`, `repoId: 1499961954`, `issue: 24`, `tokenRevoked: true`; service exit `0`.
     - No write token, autonomous service, or worker credential was issued.

7. **Plaintext private key cleanup**
   - After `setup:broker-live` prints `PASS` with `tokenRevoked: true`, remove the downloaded plaintext `.pem` file from AI-BOX (and any browser download, sync, or temporary transfer location) unless a separately approved offline backup policy applies.
   - Note: Plaintext removal was not independently verified in the `#31` run, and `rm` does not guarantee secure erasure on SSDs; see [credential-rotation.md](security/credential-rotation.md).

### 2. Troubleshooting guide

Observed failures from AI-BOX bootstrap (`#31`) are separated below from anticipated scenarios.

#### Observed failures (AI-BOX, issue #31)

1. **Missing trusted system Node runtime (`PR #33`)**
   - **Symptoms**: `broker-deploy.sh` stops before deployment with `No root-owned Node.js >=22.18 runtime found.` even though `node -v` works in the owner's shell.
   - **Root cause**: The interactive Node binary (`nvm` under `$HOME`) fails `trusted_path()` and `ProtectHome=yes` isolation inside the root-owned `systemd-run` sandbox.
   - **Diagnostic steps**: Run `which node` and `ls -l /usr/bin/node`; check `apt-cache policy nodejs`.
   - **Resolution**: Approve `INSTALL-NODE` when prompted by `broker-deploy.sh` (or install the reviewed Ubuntu `nodejs >=22.18` package via APT). Do not copy user-owned binaries or relax `ProtectHome=yes`.
   - **Expected result**: `/usr/bin/node` (`v22.22.1` or newer) passes `trusted_path()` and version checks while coexisting with the interactive Node installation.

2. **`ERR_UNKNOWN_FILE_EXTENSION` on system Node (`PR #32`)**
   - **Symptoms**: Deployment passes preflight version checks with `/usr/bin/node` (`v22.22.1`), but the transient service fails with `ERR_UNKNOWN_FILE_EXTENSION` when executing `broker-service.ts`.
   - **Root cause**: Node v22.22.1 requires explicit flags or native JS for TypeScript execution depending on build configuration; a version number `>=22.18` alone does not guarantee `.ts` execution.
   - **Diagnostic steps**: Check `/usr/bin/node --version` and test module loading directly with `/usr/bin/node`.
   - **Resolution**: Resolved permanently in PR `#35` by converting the two broker runtime modules to native ESM (`.mjs`).
   - **Expected result**: `/usr/bin/node` loads `.mjs` modules natively without TypeScript flags.

3. **`ERR_NO_TYPESCRIPT` on Ubuntu's Node distribution (`PR #34`)**
   - **Symptoms**: Passing `--experimental-strip-types` to `/usr/bin/node` (`v22.22.1`) fails with `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`.
   - **Root cause**: Ubuntu 26.04's packaged `nodejs` (`22.22.1+dfsg+~cs22.19.15-1ubuntu1`) is compiled with `node_use_amaro: false` (`process.features.typescript: false`).
   - **Diagnostic steps**: Run `/usr/bin/node -p 'JSON.stringify({features: process.features, amaro: process.config?.variables?.node_use_amaro})'`.
   - **Resolution**: Ship `scripts/credential-broker.mjs` and `scripts/broker-service.mjs` as native ES module JavaScript with zero build step or external compiler dependencies (`PR #35`).
   - **Expected result**: `env -i PATH=/usr/bin:/bin /usr/bin/node` imports and executes `broker-service.mjs` cleanly.

4. **Preflight entrypoint execution bug (`PR #35`)**
   - **Symptoms**: Running `node --input-type=module -e 'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[1]).href)' scripts/broker-service.mjs` exits `1` with `Broker service stopped: Identity, credential, network or runtime validation failed.`
   - **Root cause**: Passing the module path as `process.argv[1]` to `node -e` satisfies `import.meta.url === pathToFileURL(process.argv[1]).href`, causing `main()` to run during preflight without `CREDENTIALS_DIRECTORY`.
   - **Diagnostic steps**: Inspect `process.argv` inside `node -e '...' <arg>` when testing module imports.
   - **Resolution**: Pass a `preflight` placeholder as `process.argv[1]` and import `process.argv[2]` (`broker-deploy.sh` in `PR #35`).
   - **Expected result**: Preflight import exits `0` with no output, verifying syntax and module resolution without running `main()`.

5. **Unencrypted host-key warning (`SEC-003` / `#20` / `#31`)**
   - **Symptoms**: `systemd-creds encrypt` prints a warning that `/var/lib/systemd/credential.secret` is stored on unencrypted media.
   - **Root cause**: The AI-BOX root/var filesystem storing `/var/lib/systemd/credential.secret` is not full-disk encrypted.
   - **Diagnostic steps**: Inspect storage encryption configuration and confirm `TPM2` (`host+tpm2`) is used rather than `HOST`-only encryption.
   - **Resolution**: Always select `TPM2` (`host+tpm2`) on AI-BOX so ciphertext requires both the host key and the local TPM2 chip; track disk encryption as a separate host-hardening item.
   - **Expected result**: `host+tpm2` credentials remain protected against offline theft of disk files alone; the warning remains an expected host observation until disk encryption is adopted.

#### Anticipated troubleshooting scenarios (not yet observed on AI-BOX)

6. **TPM2 availability and encryption failures**
   - **Symptoms**: `broker-deploy.sh` fails with `TPM2 not available; no downgrade.` or `systemd-run` fails with `243/CREDENTIALS` on an existing `.cred` file.
   - **Root cause**: Missing/disabled TPM2 device (`/dev/tpmrm0`), firmware/PCR policy change, TPM reset/replacement, or corrupted ciphertext.
   - **Diagnostic steps**: Run `systemd-analyze has-tpm2`, `ls -l /dev/tpm*`, and `sudo systemd-creds decrypt --refuse-null --name=developer-app-key /etc/credstore.encrypted/project-manager-agent/developer-app-tpm2.cred >/dev/null` (without printing plaintext).
   - **Resolution**: Do **not** silently fall back to `HOST`. Restore TPM2 availability or follow the recovery procedure in [credential-rotation.md](security/credential-rotation.md) to revoke and re-provision the App key.
   - **Expected result**: Either `systemd-analyze has-tpm2` reports `yes` and `243/CREDENTIALS` clears, or the old key is revoked and replaced cleanly.

7. **Incorrect GitHub App permissions or repository selection**
   - **Symptoms**: `setup:broker-live` fails with `Unexpected, suspended, or unrestricted App installation.`, `Installation token permission scope is not read-only and exact.`, `Installation token repository scope is not exact.`, or `GitHub broker request failed with HTTP 403`/`404`.
   - **Root cause**: App is installed on all repositories (`repository_selection !== 'selected'`), suspended, missing `project-manager-agent`, or missing `Issues: read` permission.
   - **Diagnostic steps**: Review `Registered GitHub Apps > Edit > Install App` for `morville-agent-developer` (`6264319`) on `Morville-Studios`.
   - **Resolution**: Restrict installation to **only** `Morville-Studios/project-manager-agent` and confirm approved permissions, then re-run `npm run setup:broker-live`.
   - **Expected result**: `setup:broker-live` mints an exact read-only token, reads issue `#24`, and revokes the token.

8. **Expired or revoked private keys**
   - **Symptoms**: `setup:broker-live` fails with `GitHub broker request failed with HTTP 401.` or `Developer App signing key could not be loaded.` / `must be RSA with at least 2048 bits.`
   - **Root cause**: The provisioned private key was revoked in GitHub App settings, truncated/corrupted during transfer, or is not an RSA `>=2048`-bit PEM key.
   - **Diagnostic steps**: Check `Registered GitHub Apps > Edit > Credentials > Key pairs` to confirm an active key exists, and check local `.cred` file permissions (`0:600`).
   - **Resolution**: Follow [credential-rotation.md](security/credential-rotation.md) to generate a new key pair and replace the encrypted credential safely.
   - **Expected result**: New key authenticates `/app` and `/installation` with HTTP `200`/`201`.

9. **Network and token revocation failures**
   - **Symptoms**: `GitHub API IPv4 resolution failed`, `Network denial probe inconclusive.`, `Forbidden loopback connection succeeded.`, `GitHub broker request failed`, or `Installation token revocation failed; treat token as live until expiry and escalate.`
   - **Root cause**: `api.github.com` DNS resolution changed or failed, `systemd-resolved` stub `127.0.0.53` unavailable, missing cgroup BPF `IPAddressDeny` enforcement, or transient network drop after minting and before `DELETE /installation/token`.
   - **Diagnostic steps**: Run `getent ahostsv4 api.github.com` and verify `systemd-resolved` and kernel BPF support; if revocation failed, treat the short-lived token (max 1 hour) as live.
   - **Resolution**: Fix DNS/BPF prerequisites before retrying; if revocation failed, wait for token expiry (<=65 minutes) or suspend/revoke the App installation in GitHub settings if unauthorized activity is suspected.
   - **Expected result**: `probeDenied` passes inside the sandbox and `tokenRevoked: true` is reported.

10. **Existing encrypted credential conflicts**
    - **Symptoms**: `setup:broker-live` skips the key-file prompt and immediately runs `--verify-read-only` against the existing `/etc/credstore.encrypted/project-manager-agent/developer-app-tpm2.cred` (or `-host.cred`), failing if that stored credential is stale or revoked.
    - **Root cause**: `broker-deploy.sh` intentionally refuses to overwrite an existing `.cred` file (`if ! sudo -n test -f "$credential"`).
    - **Diagnostic steps**: Check `sudo ls -la /etc/credstore.encrypted/project-manager-agent/`.
    - **Resolution**: Do not bypass the no-overwrite guard arbitrarily. Follow the staged replacement procedure in [credential-rotation.md](security/credential-rotation.md).
    - **Expected result**: Replacement credential is verified before retiring the working credential (routine) or after immediate revocation (emergency).

## Bounded communication-only broker (issue #41, GOV-008)

Status: **dummy-first implementation and automated security gates (`#41`); live write-comment verification remains separately gated**.

`scripts/communication-broker.mjs` implements deterministic, bounded issue/PR discussion reads (`readAssignedDiscussion`, minting `{ issues: 'read' }`) and attributable conversation comments (`postAssignedComment`, minting `{ issues: 'write' }` only, without expanding `Contents` permissions). In the `#43` live test, `Pull requests: Write` alone returned `HTTP 403` on plain issue `#43` (note: an observed `403` on one endpoint/token combination is not universal proof of all GitHub permission behavior), so `morville-agent-developer` uses Repository `Issues: Read & write` (approved under `#43` Option A). Every operation:
- Enforces trusted-service `trustedPolicy` (`callerRole`, `expectedAssignedAgent`, mandatory `pinnedIssues`, protected `0700`/`0600` `stateFile`, `cooldownMs`, `now`) rather than trusting worker-supplied authority.
- Enforces bounded pagination (`maxPages <= 2`, `per_page=50`), payload size/character limits, and outbound secret-pattern rejection (`gh*`, PEM keys, JWTs, dummy/credential markers).
- Serializes durable idempotency claims (`status: 'claimed'` -> `'posted'` / `'uncertain'`, bound by `payloadHash`) and per-issue rate-limit cooldowns **before** minting or calling GitHub; uncertain outcomes fail closed and require `reconcileUncertainComment` (verifying `morville-agent-developer[bot]` authorship and exact `payloadHash`, retaining `uncertain` on inconclusive absence) rather than blind retries.
- Frames read GitHub content as untrusted data (`untrustedData: true`) and revokes every minted token (`DELETE /installation/token`), escalating any revocation failure.

### Dummy gate, immutable bot identity, and recovery

- **Immutable bot identity (GitHub API verified)**: `GET https://api.github.com/users/morville-agent-developer%5Bbot%5D` confirms `id: 370236166`, `login: "morville-agent-developer[bot]"`, `type: "Bot"`, `node_id: "BOT_kgDOFhFbBg"`. Both `postAssignedComment` and `reconcileUncertainComment` require this exact numeric ID, login, and type.
- **Dummy verification**: `scripts/broker-service.mjs --self-test-comm` (invoked twice consecutively by `npm run setup:broker-deploy` using `StateDirectory=project-manager-agent-broker-dummy`, `StateDirectoryMode=0700`) exercises `DynamicUser` persistent state, restart/replay, clean environment assertions, unassigned-caller rejection, positive bounded read, secret-pattern rejection, durable idempotency, and exact mock mint/revoke counts with dummy credentials only.
- **Owner-only recovery and revocation escalation clearance**: Every broker operation persists an `activeTokenLease` **before** minting a token and clears it only after verified `DELETE /installation/token`. If token revocation fails or a service crashes mid-lease, `revocationEscalation` blocks all subsequent operations. To recover, the owner must confirm no `ai-box-broker-*` systemd unit is active (`systemctl list-units 'ai-box-broker*'`), wait at least 65 minutes for token expiry (or suspend the App installation in GitHub settings — note that **key rotation alone does not revoke already-minted installation tokens**), and run an owner-authenticated (`sudo`) recovery (`recoverStateAfterCrash` / `clearRevocationEscalation` with explicit attestation). Boolean flags in code are internal invariants only, not authentication.
- **One-time `#43` `HTTP 403` recovery gate**: Never delete `comm-state.json` or erase audit history. Run `npm run setup:broker-recover-43` (`--recover-comment-43`, serialized on `ai-box-broker-live-comment` with `sudo` + `RECOVER-403-ISSUE-43`) to verify no active lease/escalation, check `#43` for an existing exact bot comment, preserve the prior `403` claim in `auditHistory`, and authorize at most one bounded retry.
- **Registered App permissions vs. accepted installation permissions**: Updating a GitHub App's repository permissions in `Permissions & events` (e.g., expanding `Issues` to `Read & write`) only changes the registered ceiling; the installation may enter a pending *"Accept new permissions"* state until the owner explicitly accepts the update on the installation (`Install App` / installation settings). Pending permission acceptance is a leading hypothesis for `HTTP 422` at `POST /app/installations/{id}/access_tokens` until independently verified in GitHub installation settings and `setup:broker-state`.
- **Categorical state inspection**: Run `npm run setup:broker-state` (`--inspect-state`) to print a genuinely read-only categorical summary of `comm-state.json` (using `LoadCredential` on existing protected state without reinstalling modules, creating/chowning `StateDirectory`, mutating state, or exposing hashes) while serialized against `ai-box-broker-live-comment.service`.
- **Lease & `retry_exhausted` recovery (`ARCH-43-47-02`)**: See [issue-43-recovery-design.md](security/issue-43-recovery-design.md). Run `npm run setup:broker-recover-lease-43` (`--recover-lease-43`, serialized on `ai-box-broker-live-comment`, `sudo` + confirmed `InactiveEnterTimestamp` + `RECOVER-LEASE-ISSUE-43`) to verify `>=65m` expiry, accepted `issues:write` metadata, non-truncated `#43` comment check, and verified revocation before authorizing one bounded retry.
- **Reusable assigned-ticket developer interface (`#51`, `ARCH-51-01`–`ARCH-51-03`)**: `scripts/developer-comm.mjs` provides `readDeveloperTicket` (untrusted-data framing + authenticated architect instruction verification) and `reportDeveloperInstruction` (deduplicated `ack`, `completed`, and `blocked` reports bound to `trustedPolicy.pinnedInstruction`). For owner-operated live ticket communication, run `npm run setup:broker-ticket` (`--ticket-comm`, serialized on `ai-box-broker-live-comment` with `DEPLOY`, `TPM2`/`HOST`, `sudo`, and `TICKET-COMM`, verifying the architect comment before posting). Existing `gh` CLI login is manual-only, never agent authorization.
- **One-time live comment gate (`#43`, requires separate owner approval after PR review)**: `npm run setup:broker-comment` (`bash scripts/broker-deploy.sh --verify-comment`) requires explicit `DEPLOY`, `TPM2`/`HOST`, `sudo`, and `COMMENT-VERIFY` confirmations, runs as a serialized fixed unit (`ai-box-broker-live-comment`) with `StateDirectory=project-manager-agent-broker` (`0700`), and invokes `--verify-comment` pinned exclusively to issue `#43` and exact comment text. Before re-running after the prior `HTTP 403`, ensure `morville-agent-developer` has Repository `Issues: Read & write` both saved in App settings and **accepted on the installation**, and run `npm run setup:broker-recover-43`. No autonomous execution or branch writes are enabled.
