#!/usr/bin/env bash
# Run Windows Setup and the native CI suite on an Intel Apple hypervisor host.
set -euo pipefail

if [[ $# != 3 || ! $3 =~ ^[0-9a-f]{40}$ ]]; then
  echo "Usage: $0 windows.iso answer.img 40-character-lowercase-commit-sha" >&2
  exit 2
fi
if [[ $(uname -sm) != 'Darwin x86_64' || $(sysctl -n machdep.cpu.vendor) != GenuineIntel || $(sysctl -n kern.hv_support) != 1 ]]; then
  echo 'An Intel Mac with Hypervisor.framework support is required.' >&2
  exit 1
fi
for tool in qemu-system-x86_64 qemu-img swtpm python3; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done
for media in "$1" "$2"; do
  [[ -f "$media" && -s "$media" ]] || { echo "Missing installation media: $media" >&2; exit 1; }
done
absolute() { (cd "$(dirname "$1")" && printf '%s/%s\n' "$PWD" "$(basename "$1")"); }
iso=$(absolute "$1")
answer=$(absolute "$2")
sha=$3
prefix=$(cd "$(dirname "$(command -v qemu-system-x86_64)")/.." && pwd)
firmware=${QEMU_FIRMWARE_DIR:-$prefix/share/qemu}
for image in edk2-x86_64-code.fd edk2-i386-vars.fd; do
  [[ -r "$firmware/$image" ]] || { echo "QEMU firmware missing: $firmware/$image" >&2; exit 1; }
done
logdir=${RUNNER_TEMP:-/tmp}/forge-windows-11-hvf-logs
mkdir -p "$logdir"
scratch=$(mktemp -d /tmp/forge-hvf.XXXXXXXX)
qemu_pid=
tpm_pid=
cleanup() {
  for pid in "$qemu_pid" "$tpm_pid"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

cd "$scratch"
ln -s "$iso" install.iso
ln -s "$answer" answer.img
ln -s "$logdir" logs
ln -s "$firmware/edk2-x86_64-code.fd" firmware.fd
cp "$firmware/edk2-i386-vars.fd" nvram.fd
chmod u+w nvram.fd
mkdir tpm
: > logs/serial.log
qemu-img create -q -f qcow2 system.qcow2 80G
swtpm socket --tpm2 --tpmstate dir=tpm --ctrl type=unixio,path="$scratch/tpm.sock" > logs/swtpm.log 2>&1 &
tpm_pid=$!
for _ in {1..50}; do
  [[ -S tpm.sock ]] && break
  kill -0 "$tpm_pid" 2>/dev/null || break
  sleep 0.2
done
if [[ ! -S tpm.sock ]]; then cat logs/swtpm.log >&2; exit 1; fi
echo "Starting Windows 11 on $(sysctl -n machdep.cpu.brand_string) with HVF. Diagnostics: $logdir"
qemu-system-x86_64 \
  -machine q35 -accel hvf -cpu host -smp 3,sockets=1,cores=3,threads=1 -m 6G \
  -drive if=pflash,format=raw,unit=0,readonly=on,file=firmware.fd \
  -drive if=pflash,format=raw,unit=1,file=nvram.fd \
  -drive if=none,id=osdisk,file=system.qcow2,format=qcow2 \
  -device ide-hd,bus=ide.0,drive=osdisk,bootindex=1 \
  -drive if=none,id=installer,file=install.iso,media=cdrom,readonly=on,format=raw \
  -device ide-cd,bus=ide.1,drive=installer,bootindex=2 \
  -device qemu-xhci,id=xhci -device usb-kbd,bus=xhci.0 \
  -drive if=none,id=answer,file=answer.img,format=raw,readonly=on \
  -device usb-storage,bus=xhci.0,drive=answer,removable=on \
  -chardev socket,id=chrtpm,path="$scratch/tpm.sock" \
  -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-tis,tpmdev=tpm0 \
  -nic user,model=e1000e -vga std -display none -monitor none \
  -serial file:logs/serial.log -qmp unix:qmp.sock,server=on,wait=off \
  > logs/qemu.log 2>&1 &
qemu_pid=$!

# OVMF tries the blank system disk, then the installer. Touch the keyboard only
# on first boot so Setup can reboot into the newly installed OS unattended.
qmp() {
  python3 - "$@" <<'PY'
import json
import socket
import sys

with socket.socket(socket.AF_UNIX) as sock:
    sock.settimeout(3)
    sock.connect("qmp.sock")
    with sock.makefile("rb") as commands:
        def execute(name, args):
            sock.sendall(json.dumps({"execute": name, "arguments": args}).encode() + b"\n")
            while True:
                reply = json.loads(commands.readline())
                if "error" in reply:
                    raise RuntimeError(reply["error"])
                if "return" in reply:
                    return
        if "QMP" not in json.loads(commands.readline()):
            raise RuntimeError("QMP greeting missing")
        execute("qmp_capabilities", {})
        if sys.argv[1] == "key":
            execute("send-key", {"keys": [{"type": "qcode", "data": "spc"}]})
        else:
            execute("screendump", {"filename": "logs/screen.ppm"})
PY
}
start=$SECONDS
next_report=0
pass_seen=0
reason='QEMU exited before the guest reported a result.'
while kill -0 "$qemu_pid" 2>/dev/null; do
  elapsed=$((SECONDS - start))
  tr -d '\r' < logs/serial.log > guest-lines
  if grep -E "^FORGE_WINDOWS_11_INTEL_FAIL $sha( |$)" guest-lines >/dev/null; then
    reason='The guest reported a test failure.'
    break
  fi
  if [[ $pass_seen == 0 ]] && grep -Fx "FORGE_WINDOWS_11_INTEL_PASS $sha" guest-lines >/dev/null; then
    pass_seen=$SECONDS
    echo 'Guest suite passed. Waiting for Windows to power off.'
  fi
  if (( pass_seen && SECONDS - pass_seen > 120 )); then reason='Guest passed but Windows did not power off.'; break; fi
  if (( elapsed >= 12 * 60 )) && ! grep -Eq 'FORGE_WINDOWS_SETUP_STARTED|FORGE guest:' guest-lines; then
    reason='Windows Setup did not report starting within 12 minutes.'
    break
  fi
  if (( elapsed >= 90 * 60 )); then reason='Windows installation or guest tests exceeded 90 minutes.'; break; fi
  if [[ -S qmp.sock ]]; then
    if (( elapsed < 35 )); then qmp key 2>>logs/qmp.log || true; fi
    if (( elapsed >= next_report )); then
      qmp snapshot 2>>logs/qmp.log || true
      echo "Windows VM uptime $((elapsed / 60)) min"
      tail -n 4 guest-lines | sed 's/^/guest> /'
      next_report=$((elapsed + 120))
    fi
  fi
  if (( elapsed < 35 )); then sleep 1; else sleep 5; fi
done
if ! kill -0 "$qemu_pid" 2>/dev/null; then
  status=0
  wait "$qemu_pid" || status=$?
  qemu_pid=
  tr -d '\r' < logs/serial.log > guest-lines
  if [[ $status == 0 ]] && grep -Fx "FORGE_WINDOWS_11_INTEL_PASS $sha" guest-lines >/dev/null &&
      ! grep -E "^FORGE_WINDOWS_11_INTEL_FAIL $sha( |$)" guest-lines >/dev/null; then
    tail -n 20 guest-lines | sed 's/^/guest> /'
    exit 0
  fi
  reason="$reason Exit code $status."
else
  qmp snapshot 2>>logs/qmp.log || true
fi
echo "$reason" >&2
tail -n 40 logs/qemu.log | sed 's/^/qemu> /' >&2
tail -n 60 logs/serial.log | tr -d '\r' | sed 's/^/guest> /' >&2
exit 1
