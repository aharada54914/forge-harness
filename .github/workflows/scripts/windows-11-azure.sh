#!/usr/bin/env bash
# Target a disposable VM without a managed identity. No inbound ports or GitHub runner token.
set -euo pipefail
: "${AZURE_RESOURCE_GROUP:?}" "${AZURE_VM_NAME:?}" "${GITHUB_REPOSITORY:?}" "${FORGE_TEST_SHA:?}"
[[ $FORGE_TEST_SHA =~ ^[0-9a-f]{40}$ && $GITHUB_REPOSITORY =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$ ]] || exit 2
scripts=$(cd "$(dirname "$0")" && pwd)
vm=(--resource-group "$AZURE_RESOURCE_GROUP" --name "$AZURE_VM_NAME")
machine=$(az vm show "${vm[@]}" -o json)
location=$(jq -er '
  select(.storageProfile.imageReference | .publisher=="MicrosoftWindowsDesktop" and
         .offer=="windows-11" and .sku=="win11-26h2-ent") |
  select(.tags["forge-intel-ci"]!=null and .identity==null) | .location' <<<"$machine") ||
  { echo 'Use a dedicated Windows 11 26H2 test VM tagged forge-intel-ci without a managed identity.' >&2; exit 1; }
tag=$(openssl rand -hex 12)
file=$(mktemp)
trap 'rm -- "$file"' EXIT
guest=$(base64 < "$scripts/windows-11-guest.ps1" | tr -d '\r\n')
sed -e "s|__FORGE_SHA__|$FORGE_TEST_SHA|" -e "s|__FORGE_REPO__|$GITHUB_REPOSITORY|" \
    -e "s|__FORGE_RUN__|$tag|" -e "s|__FORGE_GUEST__|$guest|" "$scripts/windows-11-azure.ps1" > "$file"
args=(--resource-group "$AZURE_RESOURCE_GROUP" --vm-name "$AZURE_VM_NAME" --run-command-name "verify-$tag")
az vm run-command create "${args[@]}" --location "$location" --timeout-in-seconds 3000 \
  --script "@$file" --only-show-errors -o none
view=$(az vm run-command show "${args[@]}" --instance-view --query instanceView -o json)
guard=$(openssl rand -hex 24)
printf '::stop-commands::%s\n' "$guard"
jq -r '.output // "", .error // ""' <<<"$view"
printf '::%s::\n' "$guard"
jq -er --arg marker "FORGE_WINDOWS_11_INTEL_PASS $FORGE_TEST_SHA" '
  select(.executionState=="Succeeded" and .exitCode==0) |
  (.output // "" | gsub("\r"; "") | sub("\\n+$"; "") | split("\n") | last) |
  select(. == $marker)
' <<<"$view"
