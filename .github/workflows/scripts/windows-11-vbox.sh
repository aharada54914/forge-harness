#!/usr/bin/env bash
# Run from the Intel macOS runner with a Windows installer and a FORGECI seed DVD.
set -euo pipefail

if [[ $# != 3 || ! $3 =~ ^[0-9a-f]{40}$ ]]; then
  echo "Usage: $0 windows.iso forge-seed.iso 40-character-lowercase-commit-sha" >&2
  exit 2
fi
if [[ $(uname -sm) != 'Darwin x86_64' || $(sysctl -n machdep.cpu.vendor) != GenuineIntel || $(sysctl -n kern.hv_support) != 1 ]]; then
  echo 'Expected Intel macOS with hardware virtualization.' >&2
  exit 1
fi
for iso in "$1" "$2"; do
  [[ -f "$iso" && -s "$iso" ]] || { echo "Missing DVD: $iso" >&2; exit 1; }
done
sha=$3
vm=forge-windows-11-intel
logs=${RUNNER_TEMP:-/tmp}/forge-windows-11-logs
mkdir -p "$logs"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/forge-vbox.XXXXXXXX")
export VBOX_USER_HOME="$scratch/registry"
mkdir -p "$VBOX_USER_HOME"
serial="$logs/serial.log"
: > "$serial"

finish() {
  local result=$?
  trap - EXIT INT TERM
  set +e
  if [[ $result != 0 ]]; then
    VBoxManage controlvm "$vm" screenshotpng "$logs/failure.png" 2>/dev/null
    VBoxManage showvminfo "$vm" --machinereadable > "$logs/state.txt" 2>&1
    VBoxManage debugvm "$vm" getregisters --cpu 0 rip cs rflags > "$logs/cpu.txt" 2>&1
    VBoxManage showvminfo "$vm" --log 0 > "$logs/VBox.log" 2>&1
    tail -n 30 "$logs/VBox.log" >&2
    tail -n 15 "$serial" >&2
  fi
  VBoxManage controlvm "$vm" poweroff >/dev/null 2>&1
  VBoxManage unregistervm "$vm" --delete >/dev/null 2>&1
  rm -rf "$scratch"
  exit "$result"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

VBoxManage --version
VBoxManage createvm --name "$vm" --ostype Windows11_64 --basefolder "$scratch" --register
VBoxManage modifyvm "$vm" --memory 6144 --cpus 2 --cpu-profile host --ioapic on \
  --firmware efi64 --tpm-type 2.0 --graphicscontroller vboxsvga --vram 128 \
  --boot1 disk --boot2 dvd --boot3 none --boot4 none --nic1 nat --nic-type1 82540EM \
  --uart1 0x3f8 4 --uart-mode1 file "$serial"
VBoxManage modifynvram "$vm" inituefivarstore
VBoxManage modifynvram "$vm" enrollmssignatures
VBoxManage modifynvram "$vm" enrollorclpk
VBoxManage modifynvram "$vm" secureboot --enable
VBoxManage createmedium disk --filename "$scratch/system.vdi" --size 81920 --format VDI
VBoxManage storagectl "$vm" --name SATA --add sata --controller IntelAhci --portcount 3 --bootable on
VBoxManage storageattach "$vm" --storagectl SATA --port 0 --device 0 --type hdd --medium "$scratch/system.vdi"
VBoxManage storageattach "$vm" --storagectl SATA --port 1 --device 0 --type dvddrive --medium "$1"
VBoxManage storageattach "$vm" --storagectl SATA --port 2 --device 0 --type dvddrive --medium "$2"
VBoxManage startvm "$vm" --type headless

start=$SECONDS
next_report=0
boot_capture=30
pass_at=-1
while :; do
  state=$(VBoxManage showvminfo "$vm" --machinereadable | sed -n 's/^VMState="\([^"]*\)"$/\1/p')
  elapsed=$((SECONDS - start))
  tr -d '\r' < "$serial" > "$scratch/guest-lines"
  if grep -Eq "^FORGE_WINDOWS_11_INTEL_FAIL $sha( |$)" "$scratch/guest-lines"; then
    echo 'The Windows guest reported a test failure.' >&2
    exit 1
  fi
  if (( pass_at < 0 )) && grep -Fxq "FORGE_WINDOWS_11_INTEL_PASS $sha" "$scratch/guest-lines"; then
    pass_at=$elapsed
    echo 'Guest tests passed. Waiting for shutdown.'
  fi
  if [[ $state == poweroff ]] && (( pass_at >= 0 )); then
    tail -n 30 "$scratch/guest-lines"
    exit 0
  fi
  if [[ -z $state || $state == poweroff || $state == saved || $state == aborted || $state == stuck ]]; then
    echo "Unexpected VM state: $state" >&2
    exit 1
  fi
  if (( elapsed >= 720 )) && ! grep -Eq 'FORGE_WINDOWS_SETUP_STARTED|FORGE guest:' "$scratch/guest-lines"; then
    echo 'Windows Setup did not report starting within 12 minutes.' >&2
    exit 1
  fi
  if (( boot_capture && elapsed >= boot_capture )); then
    VBoxManage controlvm "$vm" screenshotpng "$logs/boot-${boot_capture}s.png" || true
    if (( boot_capture == 30 )); then boot_capture=120; else boot_capture=0; fi
  fi
  if (( elapsed >= 5400 || (pass_at >= 0 && elapsed - pass_at >= 120) )); then
    echo "Timed out after $elapsed seconds." >&2
    exit 1
  fi
  if (( elapsed >= next_report )); then
    VBoxManage controlvm "$vm" screenshotpng "$logs/latest.png" || true
    echo "Windows VM uptime: $((elapsed / 60)) min"
    tail -n 5 "$scratch/guest-lines"
    next_report=$((elapsed + 120))
  fi
  if (( elapsed < 40 )); then
    VBoxManage controlvm "$vm" keyboardputscancode 39 b9 >/dev/null || true
    sleep 1
  else
    sleep 5
  fi
done
