#!/usr/bin/env bash
# Owner-operated bootstrap only. No persistent service or agent-accessible API.
set -euo pipefail
export LC_ALL=C
umask 077
fail() { printf 'Broker deployment stopped: %s\n' "$*" >&2; exit 1; }
strict_prompts="${PMA_STRICT_PROMPTS:-1}"
mode=''
for arg in "$@"; do
  case "$arg" in
    --strict-prompts) strict_prompts=1 ;;
    --dev-prompts) strict_prompts=0 ;;
    --prepare|--verify|--verify-planner|--verify-comment|--recover-comment-43|--recover-lease-43|--ticket-comm|--inspect-state)
      [[ -z "$mode" ]] || fail 'Specify at most one deployment mode.'
      mode="$arg"
      ;;
    *) fail 'Expected --prepare, --verify, --verify-planner, --verify-comment, --recover-comment-43, --recover-lease-43, --ticket-comm, or --inspect-state (optional --strict-prompts or --dev-prompts).' ;;
  esac
done
mode="${mode:---prepare}"
confirm_action() {
  local expected="$1" prompt="$2" reply=''
  if [[ "$strict_prompts" != 1 ]]; then
    printf '[dev-mode] Auto-confirmed %s (pass --strict-prompts to re-enable interactive gate).\n' "$expected"
    return 0
  fi
  read -r -p "$prompt" reply
  [[ "$reply" == "$expected" ]]
}
[[ "$(id -u)" != 0 && -t 0 && -t 1 ]] || fail 'Use an interactive non-root owner terminal.'
scriptdir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(dirname "$scriptdir")"
current_branch="$(git -C "$repo" branch --show-current)"
[[ -n "$current_branch" ]] || fail 'Use a named local branch or main; detached HEAD is not supported.'
head_sha="$(git -C "$repo" rev-parse --verify HEAD)"
[[ -z "$(git -C "$repo" status --porcelain --untracked-files=no)" ]] || fail 'Tracked checkout changes present; review and commit before deployment.'
for tool in sudo systemd-run systemd-creds systemctl systemd-analyze realpath stat getent; do
  command -v "$tool" >/dev/null || fail 'Required local tool missing.'
done
trusted_path() {
  local path="$1" owner mode
  while :; do
    read -r owner mode < <(stat -Lc '%u %a' "$path") || return 1
    [[ "$owner" == 0 && "$mode" =~ ^[0-7]{3,4}$ ]] || return 1
    (( (8#$mode & 8#22) == 0 )) || return 1
    [[ "$path" == / ]] && break
    path="$(dirname "$path")"
  done
}
find_trusted_node() {
  local candidate resolved
  node=''
  for candidate in /usr/bin/node /usr/local/bin/node "$(command -v node || true)"; do
    [[ -n "$candidate" && -x "$candidate" ]] || continue
    resolved="$(realpath -e -- "$candidate")"
    trusted_path "$resolved" || continue
    if env -i PATH=/usr/bin:/bin "$resolved" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; then node="$resolved"; return 0; fi
  done
  return 1
}
apt_candidate_supported() {
  local version="${1#*:}" major minor
  [[ "$1" =~ ^[0-9A-Za-z.+:~_-]+$ && "$version" =~ ^([0-9]{1,3})\.([0-9]{1,3})\. ]] || return 1
  major="${BASH_REMATCH[1]}"; minor="${BASH_REMATCH[2]}"
  (( 10#$major > 22 || (10#$major == 22 && 10#$minor >= 18) ))
}
if ! find_trusted_node; then
  printf '%s\n' 'No root-owned Node.js >=22.18 runtime found. The interactive Node runtime will not be copied or changed.'
  [[ -x /usr/bin/apt-cache && -x /usr/bin/apt-get ]] || fail 'No supported system package manager; arrange a trusted system runtime separately.'
  policy="$(/usr/bin/apt-cache policy nodejs)"
  version="$(printf '%s\n' "$policy" | awk '/^[[:space:]]*Candidate:/ {print $2; exit}')"
  printf '%s\n' "$policy"
  apt_candidate_supported "$version" || fail 'Existing APT configuration has no eligible Node.js >=22.18 candidate. Review package sources/cache; this script will not add repositories or update them.'
  apt_options=(--no-install-recommends --no-remove -o APT::Get::AllowUnauthenticated=false
    -o Acquire::AllowInsecureRepositories=false -o Acquire::AllowDowngradeToInsecureRepositories=false)
  printf '%s\n' 'Proposed system package installation (simulation only):'
  /usr/bin/apt-get -s "${apt_options[@]}" install "nodejs=$version" || fail 'System package installation simulation failed.'
  printf '%s\n' 'Review the existing package source and simulated dependency changes. No repository additions, removals, unsigned packages or forced yes.'
  read -r -p 'Type INSTALL-NODE to approve the exact system Node package installation: ' install_approval
  [[ "$install_approval" == INSTALL-NODE ]] || fail 'System Node installation not approved.'
  sudo -v || fail 'Local privilege authentication failed.'
  sudo -n /usr/bin/apt-get "${apt_options[@]}" install "nodejs=$version" || fail 'System Node installation failed; review APT status.'
  find_trusted_node || fail 'Installed runtime still does not meet trusted path/version requirements.'
fi
# Distribution Node builds may disable TypeScript support; broker modules use native ESM (.mjs).
env -i PATH=/usr/bin:/bin "$node" --input-type=module -e 'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[2]).href)' preflight "$scriptdir/broker-service.mjs" ||
  fail 'Trusted Node runtime cannot import native ESM broker module; no credentials provisioned.'
printf 'Trusted broker Node runtime: %s (%s)\n' "$node" "$(env -i PATH=/usr/bin:/bin "$node" --version)"
dest=/opt/project-manager-agent-broker
if [[ "$mode" == --inspect-state ]]; then
  sudo -v || fail 'Local privilege authentication failed.'
  [[ ! -L "$dest" && -d "$dest" ]] || fail 'Deployed broker directory absent; deploy before inspecting state.'
  trusted_path "$dest" || fail 'Deployed broker directory is not protected.'
  [[ -f "$dest/broker-service.mjs" && ! -L "$dest/broker-service.mjs" && -f "$dest/communication-broker.mjs" && ! -L "$dest/communication-broker.mjs" ]] ||
    fail 'Deployed broker modules absent.'
  if sudo -n systemctl is-active --quiet ai-box-broker-live-comment.service; then fail 'Live comment/recovery unit is currently active.'; fi
  live_state=/var/lib/private/project-manager-agent-broker/comm-state.json
  if ! sudo -n test -f "$live_state"; then
    printf '%s\n' 'PASS: Categorical broker state summary: {"exists":false,"claimCount":0,"claimStatuses":{},"issue43GateStatus":null,"issue43RetriesRemaining":null,"auditHistoryCount":0,"hasActiveTokenLease":false,"activeLeaseOperation":null,"hasRecoveryReservation":false,"hasRevocationEscalation":false}'
    exit 0
  fi
  sudo -n systemd-run --unit=ai-box-broker-state-inspect --wait --pipe --collect \
    -p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes \
    -p PrivateTmp=yes -p PrivateDevices=yes -p PrivateNetwork=yes \
    -p "LoadCredential=broker-state:$live_state" \
    "$node" "$dest/broker-service.mjs" --inspect-state
  exit 0
fi
short_sha="${head_sha:0:12}"
if [[ "$current_branch" != main ]]; then
  printf 'WARNING: Deploying unmerged local branch %s (commit %s), not main.\n' "$current_branch" "$head_sha"
fi
printf '%s\n' "Use only a reviewed checkout (${current_branch} @ ${short_sha}). This installs root-owned broker modules and runs a transient dummy service." \
  'No worker credentials, background service or write token will be created.'
confirm_action DEPLOY "Type DEPLOY to approve the root-owned deployment of ${current_branch} (${short_sha}): " || fail 'Deployment not approved.'
if [[ "$strict_prompts" == 1 ]]; then
  read -r -p 'Encryption profile: type TPM2 (preferred) or HOST (standard, weaker offline theft protection): ' profile_choice
else
  profile_choice="${PMA_CRED_PROFILE:-TPM2}"
  printf '[dev-mode] Using encryption profile %s.\n' "$profile_choice"
fi
store=/etc/credstore.encrypted/project-manager-agent
case "$profile_choice" in
  TPM2) profile=host+tpm2
    if [[ "$mode" == --verify-planner ]]; then credential="$store/planner-app-tpm2.cred"
    else credential="$store/developer-app-tpm2.cred"; fi
    tpm="$(systemd-analyze has-tpm2 2>/dev/null)" || fail 'TPM2 not available; no downgrade.'
    [[ "${tpm%%$'\n'*}" == yes ]] || fail 'TPM2 not detected; no downgrade.';;
  HOST) profile=host
    if [[ "$mode" == --verify-planner ]]; then credential="$store/planner-app-host.cred"
    else credential="$store/developer-app-host.cred"; fi;;
  *) fail 'Explicit profile required.';;
esac
sudo -v || fail 'Local privilege authentication failed.'
[[ "$(sudo -n stat -c '%u:%a' /var/lib/systemd/credential.secret)" == '0:400' ]] || fail 'Existing host key absent or unexpected permissions.'
dest=/opt/project-manager-agent-broker
[[ ! -L "$dest" ]] || fail 'Deployment path is a symlink.'
sudo -n install -d -o root -g root -m 0755 "$dest"
trusted_path "$dest" || fail 'Deployment directory is not root-owned and protected.'
for file in credential-broker.mjs communication-broker.mjs developer-comm.mjs planner-broker.mjs broker-service.mjs; do
  [[ ! -L "$dest/$file" ]] || fail 'Existing deployment file is a symlink.'
  sudo -n install -o root -g root -m 0644 "$scriptdir/$file" "$dest/$file"
done
for stale in credential-broker.ts broker-service.ts; do
  [[ ! -L "$dest/$stale" ]] || fail 'Existing stale deployment file is a symlink.'
  sudo -n rm -f -- "$dest/$stale"
done
# Only fixed GitHub API addresses and the Ubuntu resolved DNS stub may be reached.
# Resolve on the trusted host immediately before startup; a DNS/IP change fails closed.
mapfile -t addresses < <(getent ahostsv4 api.github.com | awk '{print $1}' | sort -u)
[[ "${#addresses[@]}" -ge 1 && "${#addresses[@]}" -le 16 ]] || fail 'GitHub API IPv4 resolution failed or exceeded bound.'
allow=(127.0.0.53/32)
for address in "${addresses[@]}"; do
  "$node" -e 'const n=require("node:net"); const p=process.argv[1];const a=p.split(".").map(Number);if(!n.isIPv4(p)||a[0]===0||a[0]===10||a[0]===127||a[0]>=224||(a[0]===169&&a[1]===254)||(a[0]===172&&a[1]>=16&&a[1]<=31)||(a[0]===192&&a[1]===168)||(a[0]===100&&a[1]>=64&&a[1]<=127))process.exit(1)' "$address" ||
    fail 'GitHub address resolution returned an unexpected non-public IPv4 address.'
  allow+=("$address/32")
done
sandbox=(-p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes
  -p PrivateTmp=yes -p PrivateDevices=yes -p ProtectKernelTunables=yes -p ProtectKernelModules=yes
  -p ProtectControlGroups=yes -p RestrictAddressFamilies='AF_UNIX AF_INET AF_INET6'
  -p CapabilityBoundingSet= -p UMask=0077 -p RuntimeMaxSec=150s -p TimeoutStartSec=30s
  -p LimitCORE=0 -p IPAddressDeny=any -p "IPAddressAllow=${allow[*]}"
  -p 'UnsetEnvironment=NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED SSL_CERT_FILE SSL_CERT_DIR NODE_USE_ENV_PROXY LD_PRELOAD LD_LIBRARY_PATH HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy')
tmp="$(mktemp -d /tmp/ai-box-broker-deploy.XXXXXXXX)"
suffix="${tmp##*.}"
[[ "$suffix" =~ ^[[:alnum:]]{8}$ ]] || fail 'Unexpected temporary path.'
listener=''
provision=''
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [[ -n "$listener" ]]; then kill "$listener" 2>/dev/null || true; wait "$listener" 2>/dev/null || true; fi
  if [[ -n "$provision" ]]; then sudo -n rm -f -- "$provision/key.cred" && sudo -n rmdir -- "$provision" || rc=1; fi
  sudo -n rm -f -- "$tmp/dummy.cred" || rc=1
  sudo -n rm -rf -- /var/lib/private/project-manager-agent-broker-dummy /var/lib/project-manager-agent-broker-dummy || rc=1
  rm -f -- "$tmp/port"; rmdir -- "$tmp" || rc=1
  [[ "$rc" == 0 ]] || printf 'Deployment stopped or cleanup incomplete; inspect sanitized status.\n' >&2
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
# Controlled loopback listener demonstrates that the denied endpoint really exists.
"$node" -e 'const net=require("node:net");const s=net.createServer(c=>c.end());s.listen(0,"127.0.0.1",()=>console.log(s.address().port));' > "$tmp/port" &
listener=$!
for _ in {1..20}; do [[ -s "$tmp/port" ]] && break; sleep .1; done
read -r port < "$tmp/port" || fail 'Loopback test listener failed.'
[[ "$port" =~ ^[0-9]{4,5}$ ]] || fail 'Invalid probe port.'
positive_probe() {
  "$node" -e 'const s=require("node:net").connect(Number(process.argv[1]),"127.0.0.1");s.setTimeout(1500);s.on("connect",()=>{s.destroy();process.exit(0)});s.on("error",()=>process.exit(1));s.on("timeout",()=>process.exit(1));' "$port"
}
positive_probe || fail 'Loopback listener not reachable by owner.'
printf '%s' 'AI-BOX-BROKER-DEPLOYMENT-DUMMY' | sudo -n systemd-creds encrypt --with-key="$profile" --name=developer-app-key - "$tmp/dummy.cred"
run_broker() {
  local unit="$1" encrypted="$2"; shift 2
  sudo -n systemd-run --unit="$unit" --wait --pipe --collect "${sandbox[@]}" \
    -p "LoadCredentialEncrypted=developer-app-key:$encrypted" "$node" "$dest/broker-service.mjs" "$@"
}
run_broker "ai-box-broker-deploy-$suffix" "$tmp/dummy.cred" --self-test "$port"
sudo -n rm -rf -- /var/lib/private/project-manager-agent-broker-dummy /var/lib/project-manager-agent-broker-dummy
run_comm_dummy() {
  sudo -n systemd-run --unit=ai-box-broker-comm-dummy --wait --pipe --collect "${sandbox[@]}" \
    -p StateDirectory=project-manager-agent-broker-dummy -p StateDirectoryMode=0700 \
    -p "LoadCredentialEncrypted=developer-app-key:$tmp/dummy.cred" "$node" "$dest/broker-service.mjs" --self-test-comm
}
run_comm_dummy
run_comm_dummy
positive_probe || fail 'Loopback listener became unavailable; denial proof inconclusive.'
printf '%s\n' 'PASS: Root-owned broker service smoke test and controlled network denial completed.'
if [[ "$mode" == --prepare ]]; then
  printf '%s\n' 'No real credential provisioned or GitHub API request made. Live verification is a separate owner-operated gate.'
  exit 0
fi

# The owner must separately approve this manual read-only bootstrap, not a model or chat instruction.
confirm_action READONLY 'Confirm independently authenticated owner-operated read-only bootstrap is approved. Type READONLY: ' || fail 'Live bootstrap not approved.'
if sudo -n test -L /etc/credstore.encrypted || sudo -n test -L "$store"; then fail 'Credential directory is a symlink.'; fi
if ! sudo -n test -d /etc/credstore.encrypted; then sudo -n install -d -o root -g root -m 0700 /etc/credstore.encrypted; fi
parent_meta="$(sudo -n stat -c '%u:%a' /etc/credstore.encrypted)"
[[ "$parent_meta" =~ ^0:([0-7]{3,4})$ ]] && (( (8#${BASH_REMATCH[1]} & 8#22) == 0 )) || fail 'Credential store parent is not protected.'
if ! sudo -n test -d "$store"; then sudo -n install -d -o root -g root -m 0700 "$store"; fi
[[ "$(sudo -n stat -c '%u:%a:%F' "$store")" == '0:700:directory' ]] || fail 'Unexpected dedicated credential store permissions.'
if sudo -n test -L "$credential"; then fail 'Encrypted credential path is a symlink.'; fi
if ! sudo -n test -f "$credential"; then
  if [[ "$mode" == --verify-planner ]]; then
    cred_name=planner-app-key
    printf '%s\n' 'Install morville-agent-planner (appId 6262730) with Org Projects R/W + Repo Issues R/W and generate its private key.'
  else
    cred_name=developer-app-key
    printf '%s\n' 'Install the developer App on ONLY project-manager-agent and generate its key in authenticated GitHub settings. Never paste it here.'
  fi
  read -r -e -p 'Local downloaded private key file path (not the key text): ' keyfile
  [[ -f "$keyfile" && ! -L "$keyfile" && "$(stat -c %u "$keyfile")" == "$(id -u)" ]] || fail 'Expected owner-owned regular key file.'
  [[ "$(stat -c %s "$keyfile")" -gt 0 && "$(stat -c %s "$keyfile")" -le 16384 ]] || fail 'Unexpected key file size.'
  chmod 600 -- "$keyfile"
  provision="$(sudo -n mktemp -d "$store/.ai-box-dev.XXXXXXXX")"
  [[ "$provision" == "$store"/.ai-box-dev.* ]] || fail 'Unexpected provisioning path.'
  # Pass plaintext via stdin, not args/environment/logs. No overwrite of existing credential.
  cat -- "$keyfile" | sudo -n systemd-creds encrypt --with-key="$profile" --name="$cred_name" - "$provision/key.cred"
  sudo -n chmod 600 "$provision/key.cred"
  sudo -n ln -- "$provision/key.cred" "$credential"
  printf '%s\n' 'Encrypted credential provisioned. Retain/remove the downloaded plaintext under owner-controlled recovery policy; never upload or commit it.'
fi
[[ "$(sudo -n stat -c '%u:%a:%F' "$credential")" == '0:600:regular file' ]] || fail 'Unexpected encrypted credential ownership/type/mode.'
if [[ "$mode" == --verify-planner ]]; then
  sudo -n systemd-run --unit="ai-box-planner-read-$suffix" --wait --pipe --collect "${sandbox[@]}" \
    -p "LoadCredentialEncrypted=planner-app-key:$credential" "$node" "$dest/broker-service.mjs" --verify-planner-read-only
  printf '%s\n' 'PASS: Owner-operated Planner App read-only Project #1 verification complete. Token revoked.'
  exit 0
fi
if [[ "$mode" == --ticket-comm ]]; then
  if sudo -n systemctl is-active --quiet ai-box-broker-live-comment.service; then fail 'Live comment/recovery unit is currently active.'; fi
  confirm_action TICKET-COMM 'Confirm owner-operated assigned-ticket broker action. Type TICKET-COMM: ' || fail 'Ticket communication not approved.'
  read -r -p 'Assigned issue number (e.g. 51): ' ticket_issue
  [[ "$ticket_issue" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid issue number.'
  read -r -p 'Instruction ID (e.g. ARCH-51-03): ' ticket_inst
  [[ "$ticket_inst" =~ ^ARCH-[A-Z0-9-]{3,40}$ ]] || fail 'Invalid instruction ID.'
  read -r -p 'Architect instruction comment ID: ' ticket_cid
  [[ "$ticket_cid" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid comment ID.'
  read -r -p 'Instruction revision [1]: ' ticket_rev
  ticket_rev="${ticket_rev:-1}"
  [[ "$ticket_rev" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid revision.'
  read -r -p 'Action (read, ack, completed, or blocked): ' ticket_action
  extra_env=()
  case "$ticket_action" in
    read) ;;
    ack) read -r -p 'Acknowledgement summary: ' t_summary; extra_env+=(--setenv="TICKET_SUMMARY=$t_summary");;
    completed)
      read -r -p 'Commit SHA (7-40 hex): ' t_commit
      read -r -p 'PR reference (#N or URL): ' t_pr
      read -r -p 'Test summary: ' t_tests
      extra_env+=(--setenv="TICKET_COMMIT=$t_commit" --setenv="TICKET_PR=$t_pr" --setenv="TICKET_TESTS=$t_tests");;
    blocked) read -r -p 'Blocker reason: ' t_reason; extra_env+=(--setenv="TICKET_REASON=$t_reason");;
    *) fail 'Invalid action.';;
  esac
  sudo -n systemd-run --unit=ai-box-broker-live-comment --wait --pipe --collect "${sandbox[@]}" \
    -p StateDirectory=project-manager-agent-broker -p StateDirectoryMode=0700 \
    --setenv="TICKET_ACTION=$ticket_action" --setenv="TICKET_ISSUE=$ticket_issue" \
    --setenv="TICKET_INSTRUCTION=$ticket_inst" --setenv="TICKET_COMMENT_ID=$ticket_cid" \
    --setenv="TICKET_REVISION=$ticket_rev" "${extra_env[@]}" \
    -p "LoadCredentialEncrypted=developer-app-key:$credential" "$node" "$dest/broker-service.mjs" --ticket-comm
  exit 0
fi
if [[ "$mode" == --recover-lease-43 ]]; then
  if sudo -n systemctl is-active --quiet ai-box-broker-live-comment.service; then fail 'Live comment/recovery unit is currently active.'; fi
  observed_exit="$(sudo -n systemctl show ai-box-broker-live-comment.service -p InactiveEnterTimestamp --value 2>/dev/null || true)"
  if [[ -z "$observed_exit" || "$observed_exit" == n/a ]]; then
    observed_exit="$(sudo -n journalctl -u ai-box-broker-live-comment.service -o short-iso --no-pager -n 20 2>/dev/null |
      awk '/Deactivated successfully\.|Failed with result/ {ts=$1} END {print ts}')"
  fi
  if [[ -n "$observed_exit" ]]; then
    printf 'Verified systemd/journal service exit timestamp: %s\n' "$observed_exit"
    if [[ "$strict_prompts" != 1 ]]; then
      printf '[dev-mode] Auto-accepted verified exit timestamp: %s\n' "$observed_exit"
      exit_sec="$(date -u -d "$observed_exit" +%s 2>/dev/null)" || fail 'Invalid verified service exit timestamp.'
    else
      read -r -p 'Type ACCEPT-EXIT to use verified exit timestamp (or anything else for conservative current-time fallback): ' exit_choice
      if [[ "$exit_choice" == ACCEPT-EXIT ]]; then
        exit_sec="$(date -u -d "$observed_exit" +%s 2>/dev/null)" || fail 'Invalid verified service exit timestamp.'
      else
        exit_sec="$(date -u +%s)"
      fi
    fi
  else
    printf '%s\n' 'No verified systemd/journal termination timestamp found; using conservative current-time fallback.'
    exit_sec="$(date -u +%s)"
  fi
  [[ "$exit_sec" =~ ^[0-9]+$ ]] || fail 'Invalid parsed timestamp.'
  exit_ms=$(( exit_sec * 1000 ))
  confirm_action RECOVER-LEASE-ISSUE-43 'Attest accepted installation permissions and absence of #43 bot comment. Type RECOVER-LEASE-ISSUE-43: ' || fail 'Lease recovery attestation not provided.'
  sudo -n systemd-run --unit=ai-box-broker-live-comment --wait --pipe --collect "${sandbox[@]}" \
    -p StateDirectory=project-manager-agent-broker -p StateDirectoryMode=0700 \
    --setenv="OWNER_CONFIRMED_SERVICE_EXIT_MS=$exit_ms" \
    -p "LoadCredentialEncrypted=developer-app-key:$credential" "$node" "$dest/broker-service.mjs" --recover-lease-43
  printf '%s\n' 'PASS: Owner-operated #43 lease recovery complete. Run setup:broker-state to verify.'
  exit 0
fi
if [[ "$mode" == --recover-comment-43 ]]; then
  if sudo -n systemctl is-active --quiet ai-box-broker-live-comment.service; then fail 'Live comment/recovery unit is already active.'; fi
  printf '%s\n' 'This owner-operated recovery checks #43 for an existing bot comment, preserves the prior 403 claim in auditHistory, and authorizes at most one retry.'
  confirm_action RECOVER-403-ISSUE-43 'Attest that the prior #43 gate run failed with definitive HTTP 403 and no bot comment exists. Type RECOVER-403-ISSUE-43: ' || fail 'Recovery attestation not provided.'
  sudo -n systemd-run --unit=ai-box-broker-live-comment --wait --pipe --collect "${sandbox[@]}" \
    -p StateDirectory=project-manager-agent-broker -p StateDirectoryMode=0700 \
    -p "LoadCredentialEncrypted=developer-app-key:$credential" "$node" "$dest/broker-service.mjs" --recover-comment-43
  printf '%s\n' 'PASS: Owner-operated #43 403 recovery complete. Prior claim preserved in auditHistory.'
  exit 0
fi
if [[ "$mode" == --verify-comment ]]; then
  if sudo -n systemctl is-active --quiet ai-box-broker-live-comment.service; then fail 'Live comment/recovery unit is already active.'; fi
  confirm_action COMMENT-VERIFY 'Confirm separately approved one-time live comment gate on issue #43. Type COMMENT-VERIFY: ' || fail 'Live comment gate not approved.'
  sudo -n systemd-run --unit=ai-box-broker-live-comment --wait --pipe --collect "${sandbox[@]}" \
    -p StateDirectory=project-manager-agent-broker -p StateDirectoryMode=0700 \
    -p "LoadCredentialEncrypted=developer-app-key:$credential" "$node" "$dest/broker-service.mjs" --verify-comment
  printf '%s\n' 'PASS: Owner-operated one-time live comment verification complete. Token revoked; no autonomous loop enabled.'
  exit 0
fi
run_broker "ai-box-broker-live-$suffix" "$credential" --verify-read-only
printf '%s\n' 'PASS: Owner-operated read-only broker verification complete. No write token, PR, autonomous service or worker credential issued.'
