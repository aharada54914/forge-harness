#!/usr/bin/env bash
set -euo pipefail

: "${AZURE_RESOURCE_GROUP:?Set AZURE_RESOURCE_GROUP to a dedicated, existing Azure resource group}"
: "${GITHUB_REPOSITORY:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}"
owner="$GITHUB_REPOSITORY/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT"
[[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]]
digest=$(printf '%s' "$owner" | sha256sum)
prefix="fwi${digest:0:12}"
stack_args=(--resource-group "$AZURE_RESOURCE_GROUP" --name "$prefix")
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
stack_owner() {
  az stack group list --resource-group "$AZURE_RESOURCE_GROUP" \
    --query "[?name=='$prefix'].{owner:tags.\"forge-intel-ci\"}" -o json |
    jq -r 'if length == 0 then "absent" else (.[0].owner // "unowned") end'
}

case "${1:-}" in
  cleanup)
    current=$(stack_owner)
    if [[ "$current" == absent ]]; then exit 0; fi
    if [[ "$current" != "$owner" ]]; then
      echo "Refusing to delete stack $prefix with a different owner" >&2
      exit 1
    fi
    az stack group delete "${stack_args[@]}" --action-on-unmanage deleteResources --yes -o none
    exit 0
    ;;
  run) ;;
  *) echo "Usage: $0 run|cleanup" >&2; exit 2 ;;
esac

: "${FORGE_TEST_SHA:?Set FORGE_TEST_SHA to the commit to test}"
[[ "$FORGE_TEST_SHA" =~ ^[0-9a-f]{40}$ ]]
if [[ "$(stack_owner)" != absent ]]; then
  echo "Stack $prefix already exists; refusing to adopt or update it" >&2
  exit 1
fi
existing=$(az resource list -g "$AZURE_RESOURCE_GROUP" \
  --query "[?name=='$prefix' || name=='$prefix-os' || name=='shutdown-computevm-$prefix'].id" -o tsv)
if [[ -n "$existing" ]]; then
  echo "Resources already exist for $prefix; refusing to adopt them" >&2
  exit 1
fi

location=$(az group show -n "$AZURE_RESOURCE_GROUP" --query location -o tsv)
umask 077
params=$(mktemp)
trap 'rm -f -- "$params"' EXIT
# Generate the administrator password without putting it in arguments or logs.
openssl rand -hex 32 | jq -R '{adminPassword:{value:("Ci1!" + .)}}' > "$params"
shutdown_utc=$(date --utc --date='2 hours' +%H%M)
echo "Provisioning Windows 11 Intel x64 in $location (deployment stack $prefix)"
az stack group create "${stack_args[@]}" --template-file "$scripts/azure-windows-11-intel.bicep" \
  --parameters "@$params" "prefix=$prefix" "owner=$owner" "shutdownUtc=$shutdown_utc" \
  --tags "forge-intel-ci=$owner" --action-on-unmanage deleteResources --deny-settings-mode none --yes -o none

guest_args=(--resource-group "$AZURE_RESOURCE_GROUP" --vm-name "$prefix" --run-command-name verify)
az vm run-command create "${guest_args[@]}" --location "$location" --timeout-in-seconds 2400 \
  --script "@$scripts/windows-11-azure-guest.ps1" --parameters "Repository=$GITHUB_REPOSITORY" "Sha=$FORGE_TEST_SHA" -o none
view=$(az vm run-command show "${guest_args[@]}" --expand instanceView --query instanceView -o json)
# Keep guest output as text: GitHub workflow command syntax is not a guest interface.
guard=$(openssl rand -hex 24)
printf '::stop-commands::%s\n' "$guard"
jq -r '.output // "", .error // ""' <<< "$view"
printf '::%s::\n' "$guard"
jq -e --arg marker "FORGE_WINDOWS_11_INTEL_PASS $FORGE_TEST_SHA" '
  .executionState == "Succeeded" and .exitCode == 0 and
  ((.output // "" | gsub("\r"; "") | rtrimstr("\n") | split("\n") | last) == $marker)
' <<< "$view" >/dev/null
