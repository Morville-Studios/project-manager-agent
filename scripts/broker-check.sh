#!/usr/bin/env bash
# Run from a reviewed checkout as the owner, never as root or an agent.
set -euo pipefail
export LC_ALL=C
umask 077

fail() { printf 'Broker check stopped: %s\n' "$*" >&2; exit 1; }
[[ "$(id -u)" != 0 ]] || fail 'Run as the ordinary owner account.'
[[ -t 0 && -t 1 ]] || fail 'Interactive owner terminal required.'
for tool in sudo systemd-run systemctl systemd-creds systemd-analyze mktemp; do
  command -v "$tool" >/dev/null || fail 'Required local tool missing.'
done
printf '%s\n' 'Dummy credentials only. No App keys, installation, service activation or host-key creation.' \
  'Type VERIFY to test both host and host+TPM2 profiles, or VERIFY-HOST for the standard profile only.'
read -r -p 'Approval: ' approval
case "$approval" in
  VERIFY) profiles=(host host+tpm2);;
  VERIFY-HOST) profiles=(host);;
  *) fail 'Explicit verification approval not provided.';;
esac
if [[ "$approval" == VERIFY ]]; then
  tpm="$(systemd-analyze has-tpm2 2>/dev/null)" || fail 'TPM verification unavailable; no downgrade.'
  [[ "${tpm%%$'\n'*}" == yes ]] || fail 'TPM2 not detected; no downgrade.'
fi
sudo -v || fail 'Owner privilege authentication failed.'
# Do not initialize or read the actual host key. Only its ownership and mode are checked.
[[ "$(sudo -n stat -c '%u:%a' /var/lib/systemd/credential.secret)" == '0:400' ]] ||
  fail 'Existing host credential key is absent or has unexpected ownership/mode.'
tmp="$(mktemp -d /tmp/ai-box-broker-check.XXXXXXXX)"
suffix="${tmp##*.}"
[[ "$tmp" == /tmp/ai-box-broker-check.* && "$suffix" =~ ^[[:alnum:]]{8}$ ]] || fail 'Unexpected temporary path.'
prefix="ai-box-broker-$suffix"
holder="$prefix-holder.service"
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  sudo -n systemctl stop "$holder" >/dev/null 2>&1 || true
  if ! sudo -n rm -f -- "$tmp/host.cred" "$tmp/tpm2.cred" "$tmp/invalid.cred" ||
     ! rmdir -- "$tmp"; then
    printf 'Cleanup incomplete; inspect only this test directory: %s\n' "$tmp" >&2
    exit 1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# Dummy-only, no network, no access to home, no persistent write permissions.
sandbox=(-p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes
  -p PrivateTmp=yes -p PrivateDevices=yes -p PrivateNetwork=yes -p ProtectKernelTunables=yes
  -p ProtectKernelModules=yes -p ProtectControlGroups=yes -p RestrictAddressFamilies=AF_UNIX
  -p CapabilityBoundingSet= -p UMask=0077 -p RuntimeMaxSec=90s -p TimeoutStartSec=30s)
run() { sudo -n systemd-run --wait --pipe --collect "${sandbox[@]}" "$@"; }
selected=''
for profile in "${profiles[@]}"; do
  file="$tmp/host.cred"
  [[ "$profile" == host+tpm2 ]] && file="$tmp/tpm2.cred"
  printf '%s' 'AI-BOX-DUMMY-BROKER' | sudo -n systemd-creds encrypt --with-key="$profile" --name=broker-test - "$file"
  # Compare dummy value, never print credential bytes.
  [[ "$(sudo -n systemd-creds decrypt --refuse-null --name=broker-test "$file")" == 'AI-BOX-DUMMY-BROKER' ]] ||
    fail "Credential roundtrip failed: $profile"
  run --unit="$prefix-$([[ "$profile" == host ]] && printf host || printf hardware)" \
    -p "LoadCredentialEncrypted=broker-test:$file" /bin/sh -eu -c '
      test "$(cat "$CREDENTIALS_DIRECTORY/broker-test")" = AI-BOX-DUMMY-BROKER
      test "$(id -u)" != 0
      test ! -r /var/lib/systemd/credential.secret
      printf "PASS: Service credential delivery and host-key denial\\n"
    '
  printf 'PASS: %s profile\n' "$profile"
  selected="$file"
done

# Keep a separate authorized service alive to demonstrate affirmative cross-service denial.
sudo -n systemd-run --unit="$holder" "${sandbox[@]}" -p "LoadCredentialEncrypted=broker-test:$selected" \
  /bin/sh -eu -c 'test "$(cat "$CREDENTIALS_DIRECTORY/broker-test")" = AI-BOX-DUMMY-BROKER; exec /bin/sleep 75'
sudo -n systemctl is-active --quiet "$holder" || fail 'Credential holder is not active.'
run --unit="$prefix-worker" /bin/sh -eu -c '
  # Require an actual permissions error, not merely a missing path.
  if denial=$(cat "$1" 2>&1); then exit 1; fi
  case "$denial" in *"Permission denied"*) ;; *) exit 1;; esac
  test ! -r /var/lib/systemd/credential.secret
  printf "PASS: Separate service credential access denied\\n"
' worker "/run/credentials/$holder/broker-test"
sudo -n systemctl is-active --quiet "$holder" || fail 'Holder no longer active; denial evidence is inconclusive.'
sudo -n systemctl stop "$holder"

printf '%s' 'INVALID-DUMMY-CREDENTIAL' > "$tmp/invalid.cred"
set +e
invalid_output="$(run --unit="$prefix-invalid" -p "LoadCredentialEncrypted=broker-test:$tmp/invalid.cred" /bin/echo 'UNEXPECTED_EXECUTION' 2>&1)"
invalid_rc=$?
set -e
[[ "$invalid_rc" != 0 && "$invalid_output" != *UNEXPECTED_EXECUTION* ]] || fail 'Invalid credential permitted execution.'
[[ "$invalid_rc" == 243 || "$invalid_output" == *243/CREDENTIALS* ]] || fail 'Invalid credential test did not prove CREDENTIALS failure.'
printf '%s\n' 'PASS: Invalid credential blocked startup (243/CREDENTIALS).' \
  'PASS: Dummy credential gate completed. No real signing key or GitHub token used. Production deployment remains gated.'
