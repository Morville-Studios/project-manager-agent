# AI-BOX GitHub App key rotation and recovery

Status: **proposed owner-operated procedure (untested)** for issue `#31` and `SEC-003`.
The initial read-only bootstrap (`npm run setup:broker-live`) is verified on AI-BOX; the rotation and recovery procedures below have **not** yet been implemented as automated tooling or tested end-to-end.

## Scope and design rationale

- **Related decisions and threats**: `SEC-003` (encrypted systemd credentials, no silent downgrade), `SEC-002` (future independent passkey approval), `GOV-006`, threats `T04`, `T05`, `T08`, `T12`.
- **Current safeguard**: `scripts/broker-deploy.sh` refuses to overwrite an existing encrypted credential at `/etc/credstore.encrypted/project-manager-agent/developer-app-tpm2.cred` (or `developer-app-host.cred`). This prevents accidental destruction of a working credential. Do **not** bypass this safeguard or run unreviewed manual overwrite commands as a substitute for a tested rotation tool.
- **Core rule**:
  - **Routine rotation**: Preserve the existing working encrypted credential and old GitHub App key until the replacement credential passes live verification.
  - **Suspected compromise**: Revoke the compromised GitHub App key **immediately** and suspend affected operations before provisioning a replacement.

## 1. Routine planned rotation

GitHub Apps support multiple active private keys simultaneously (`Credentials > Key pairs`), enabling zero-downtime key rotation once staged replacement tooling is implemented.

1. **Pre-check**: Confirm the current credential works (`npm run setup:broker-live` returns `PASS` with `tokenRevoked: true`) and AI-BOX is on a clean, reviewed `main` checkout.
2. **Generate replacement key**: In authenticated GitHub organization settings (`Registered GitHub Apps > Edit` > **morville-agent-developer** (`6264319`) > `Credentials > Key pairs`), generate a new private key. **Do not** delete or revoke the existing key yet.
3. **Stage and encrypt replacement (implementation pending)**:
   - Transfer the `.pem` file to AI-BOX over a trusted owner-controlled channel with mode `0600`.
   - Encrypt the replacement key with the same explicit profile (`host+tpm2` preferred; never silently downgrade to `host`) to a **staged** candidate path (not overwriting the active `.cred` file).
4. **Verify replacement credential**:
   - Run the read-only broker verification (`--verify-read-only` in the isolated `DynamicUser=yes` sandbox) against the **staged** credential and confirm the sanitized receipt (`appId: 6264319`, `installationId`, `repoId: 1499961954`, `issue: 24`, `tokenRevoked: true`, exit `0`).
5. **Activate replacement and retire old key**:
   - Atomically replace the active `.cred` file with the verified staged `.cred` file (mode `0600`, owner `0:0`), then re-verify with `npm run setup:broker-live`.
   - Only after the active path is verified, revoke/delete the **old** key pair in GitHub App settings (`Credentials > Key pairs`), matching by key fingerprint/creation timestamp.
6. **Clean up plaintext**: Remove the downloaded `.pem` file from AI-BOX and any browser download, sync, or transfer directories.

## 2. Emergency rotation following suspected compromise

Use this procedure if a `.pem` file, host key (`/var/lib/systemd/credential.secret`), encrypted credential, or AI-BOX root/service boundary is suspected exposed.

1. **Immediate revocation**: In GitHub organization settings (`Registered GitHub Apps > Edit` > `Credentials > Key pairs`), **revoke the compromised private key immediately**. If active installation tokens may have been exposed or host compromise is suspected, also suspend or uninstall the App installation (`Install App`) until containment is complete.
2. **Suspend operations**: Halt any broker-dependent workflows and do not issue new tokens or run untrusted code on AI-BOX.
3. **Preserve evidence**: Retain sanitized logs, timestamps, and system audit records without copying or exposing secret material.
4. **Assess host integrity**: Determine whether `/var/lib/systemd/credential.secret`, TPM2, or root-owned `/opt/project-manager-agent-broker` was compromised. If host integrity is uncertain, rebuild/re-verify AI-BOX before generating any new key.
5. **Re-provision**: After containment and host verification, remove the invalidated `.cred` file under explicit owner `sudo` control and provision a new key pair using `npm run setup:broker-live` (with `TPM2` profile).
6. **Verify and clean up**: Confirm the new sanitized receipt and remove the plaintext `.pem`.

## 3. Rollback after failed routine rotation

Because routine rotation preserves both the active `.cred` file and the old GitHub App key until the replacement is verified:
1. Leave the existing active `.cred` file untouched and confirm `npm run setup:broker-live` still passes with the old key.
2. Delete the unverified staged `.cred` file (if created) and revoke the unused replacement key pair in GitHub (`Credentials > Key pairs`).
3. Remove the unused plaintext `.pem` file and diagnose the failure using [ai-box-setup.md](../ai-box-setup.md#2-troubleshooting-guide) before retrying.

## 4. Recovery following OS reinstallation or TPM replacement

`host+tpm2` credentials bind decryption to **both** `/var/lib/systemd/credential.secret` and the physical TPM2 state. Following an OS reinstallation, `/var/lib/systemd/credential.secret` loss, or motherboard/TPM2 replacement/reset:
1. Existing `.cred` files on disk cannot be decrypted; do **not** attempt to fall back to `HOST` or store plaintext keys on disk.
2. Revoke the unreachable old key pair in GitHub (`Registered GitHub Apps > Edit` > `Credentials > Key pairs`).
3. On the rebuilt/recovered AI-BOX:
   - Initialize the systemd host key (`sudo systemd-creds setup`) and verify `0:400` ownership/mode.
   - Verify `systemd-analyze has-tpm2` reports `yes`.
   - Clone/verify the reviewed `main` checkout and run `npm run setup:broker-check` (`VERIFY`).
   - Run `npm run setup:broker-live` to generate and provision a fresh private key into `/etc/credstore.encrypted/project-manager-agent/developer-app-tpm2.cred`.

## 5. Secure backup considerations and plaintext cleanup

- **Backup tradeoff**: GitHub App private keys can be re-issued by the organization owner at any time, so keeping long-lived plaintext `.pem` backups on AI-BOX or cloud-synced devices increases exposure risk more than it helps availability. If an offline recovery copy is ever required by owner policy, store it encrypted offline (never on AI-BOX's unencrypted OS disk or in git/chat).
- **Plaintext cleanup**:
  - After `npm run setup:broker-live` reports `PASS` and `tokenRevoked: true`, remove the downloaded `.pem` from AI-BOX and check browser `Downloads`, clipboard, and any transfer staging paths.
  - Ordinary `rm` unlinks directory entries but does not guarantee physical block erasure on SSDs due to wear-leveling; full-disk encryption on AI-BOX remains a separate recommended host hardening control (`SEC-003`).

## 6. Limitations and required implementation for safe automated rotation

The current bootstrap (`scripts/broker-deploy.sh`) is intentionally limited to initial provisioning and read-only verification. Safe automated rotation requires a future reviewed increment implementing:
1. A dedicated owner-operated rotation command (or `--rotate` mode) that encrypts a new key to a temporary staged path inside `/etc/credstore.encrypted/project-manager-agent` without disturbing the active `.cred` file.
2. Automated pre-swap verification running `broker-service.mjs --verify-read-only` against the staged credential inside the `DynamicUser=yes` sandbox.
3. Atomic replacement (`ln -f` / `mv -T`) only after `--verify-read-only` exits `0`, followed by post-swap verification.
4. Explicit operator prompt/check to revoke the retired GitHub App key pair (and optional GitHub API key-list verification if permitted).
5. Durable, secret-free audit logging of rotation timestamps and key fingerprints, gated by `SEC-002` independent passkey approval before any autonomous use.
