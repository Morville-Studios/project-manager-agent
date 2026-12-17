# AI-BOX credential verification

Reference run: 2026-12-17. SEC-003 / issue #20. Owner-supplied terminal evidence; cleanup owner-confirmed. Dummy credentials only.

## Environment and persistent initialization
Ubuntu 26.04.1 LTS, systemd 259.9. Verify with lsb_release -a, systemctl --version, systemd-creds --version, systemd-analyze has-tpm2, ls -l /dev/tpm*, systemd-creds --help. TPM2 detection yes; both devices present. Older systemd-creds has-tpm2 redirects to systemd-analyze. Explicit host and host+tpm2 modes supported.

sudo systemd-creds setup generated a 4096-byte host key. sudo ls -l /var/lib/systemd/credential.secret showed root:root, mode 0400, size 4112 bytes. Retain this persistent key; never print contents. Warning: host key not on encrypted media. Offline theft of both key and ciphertext undermines host-only protection; combined TPM2 preferred. Disk encryption remains a separate consideration.

## Reproduction
Use same shell session; dummy values only.
```bash
TEST_DIR=$(mktemp -d /tmp/ai-box-creds-test.XXXXXX)
printf '%s' 'AI-BOX-TEST' | sudo systemd-creds encrypt --with-key=host --name=test-secret - "$TEST_DIR/host.cred"
sudo systemd-creds decrypt --refuse-null --name=test-secret "$TEST_DIR/host.cred"
printf '%s' 'AI-BOX-TEST' | sudo systemd-creds encrypt --with-key=host+tpm2 --name=test-secret - "$TEST_DIR/tpm2.cred"
sudo systemd-creds decrypt --refuse-null --name=test-secret "$TEST_DIR/tpm2.cred"
```
Both returned AI-BOX-TEST; both encryptions repeated the unencrypted-media warning. Explicit modes avoid automatic fallback.

```bash
sudo systemd-run --unit=ai-box-credential-test --wait --pipe --collect \
 -p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes \
 -p "LoadCredentialEncrypted=test-secret:$TEST_DIR/tpm2.cred" \
 /bin/sh -c 'cat "$CREDENTIALS_DIRECTORY/test-secret"; echo; test ! -r /var/lib/systemd/credential.secret && echo "Host key access: DENIED"'
```
Observed AI-BOX-TEST, Host key access: DENIED, 0/SUCCESS.

```bash
sudo systemd-run --unit=ai-box-credential-holder \
 -p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes \
 -p "LoadCredentialEncrypted=test-secret:$TEST_DIR/tpm2.cred" /bin/sleep 300
sudo systemd-run --unit=ai-box-unauthorized-worker --wait --pipe --collect \
 -p DynamicUser=yes -p NoNewPrivileges=yes \
 /bin/sh -c 'if cat /run/credentials/ai-box-credential-holder.service/test-secret; then echo "FAIL: Unauthorized access"; exit 1; else echo "PASS: Credential access denied"; fi'
sudo systemctl stop ai-box-credential-holder.service
```
Observed explicit Permission denied, PASS, 0/SUCCESS. Future reruns should confirm holder active before negative test; missing file alone is not evidence of isolation.

```bash
printf '%s' 'INVALID-CREDENTIAL' > "$TEST_DIR/invalid.cred"
sudo systemd-run --unit=ai-box-fail-closed-test --wait --pipe --collect \
 -p DynamicUser=yes -p NoNewPrivileges=yes \
 -p "LoadCredentialEncrypted=test-secret:$TEST_DIR/invalid.cred" \
 /bin/echo "FAIL: Service executed without a valid credential"
```
Observed exit-code, 243/CREDENTIALS, no executable output. Expected failure.

## Cleanup
Confirm directory begins with /tmp/ai-box-creds-test. before deletion.
```bash
printf 'Test directory: %s\n' "$TEST_DIR"
sudo rm -- "$TEST_DIR/host.cred" "$TEST_DIR/tpm2.cred" "$TEST_DIR/invalid.cred"
rmdir -- "$TEST_DIR"
unset TEST_DIR
```
Owner confirmed cleanup; persistent host key retained.

## Remaining gates
Both encryption profiles, service delivery, host-key access denial, cross-service denial and invalid credential startup failure passed in tested environment. Not production isolation guarantees. Root compromise remains outside protection boundary. Broker allowlists, real worker isolation, secure provisioning, rotation/revocation and recovery remain unverified. No real keys or autonomous activation authorized. Preserve this record when superseded.
