#!/usr/bin/env bash
# Run Windows Setup and the native CI suite on an Intel Apple hypervisor host.
set -euo pipefail

if [[ $# != 3 || ! $3 =~ ^[0-9a-f]{40}$ ]]; then
  echo "Usage: $0 windows-noprompt.iso forge-seed.img 40-character-lowercase-commit-sha" >&2
  exit 2
fi
if [[ $(uname -sm) != 'Darwin x86_64' || $(sysctl -n machdep.cpu.vendor) != GenuineIntel || $(sysctl -n kern.hv_support) != 1 ]]; then
  echo 'An Intel Mac with Hypervisor.framework support is required.' >&2
  exit 1
fi
for tool in qemu-system-x86_64 qemu-img swtpm python3 mdir mtype; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done
for media in "$1" "$2"; do
  [[ -f "$media" && -s "$media" ]] || { echo "Missing installation media: $media" >&2; exit 1; }
done
absolute() { (cd "$(dirname "$1")" && printf '%s/%s\n' "$PWD" "$(basename "$1")"); }
iso=$(absolute "$1")
answer=$(absolute "$2")
sha=$3
expected_build=${EXPECTED_BUILD:-}
if [[ ! "$expected_build" =~ ^(26100|26300)$ ]]; then
  echo 'Set EXPECTED_BUILD to the Windows build selected by the workflow.' >&2
  exit 2
fi
script_start=$SECONDS
logdir=${RUNNER_TEMP:-/tmp}/forge-windows-11-hvf-logs
mkdir -p "$logdir"
scratch=$(mktemp -d /tmp/forge-hvf.XXXXXXXX)
qemu_pid=
tpm_pid=
events_pid=
stop_process() {
  local pid=$1
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
}
cleanup() {
  stop_process "$qemu_pid"
  stop_process "$events_pid"
  stop_process "$tpm_pid"
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

cd "$scratch"
ln -s "$iso" install.iso
# Host writes are restricted to the interval between QEMU processes. Read
# the guest's final output again after the device has closed.
cp "$answer" answer.img
chmod u+w answer.img
export MTOOLSRC="$scratch/mtools.conf"
printf 'drive z: file="%s/answer.img" nolock\n' "$scratch" > "$MTOOLSRC"
seed_sha=$(mtype z:/SHA.TXT | tr -d '\r')
if [[ "$seed_sha" != "$sha" ]]; then
  echo 'The FAT seed does not identify the requested commit.' >&2
  exit 1
fi
mdir -b z:/ > seed-files
for marker in STAGE.TXT FORGE.LOG; do
  if grep -Fxiq "z:/$marker" seed-files; then
    mtype "z:/$marker" > marker.before
    if [[ -s marker.before ]]; then
      echo "The FAT seed contains an earlier $marker." >&2
      exit 1
    fi
  fi
done
for tool in mcopy mdel openssl; do command -v "$tool" >/dev/null || exit 1; done
if grep -Fxiq 'z:/NONCE.TXT' seed-files; then
  echo 'The preparation image must not contain NONCE.TXT.' >&2
  exit 1
fi
printf 'prepare\r\n' > phase.txt
mcopy -o phase.txt z:/PHASE.TXT
# The SMM-based OVMF build shipped with QEMU cannot run under x86 HVF.
# Fedora's x64 QEMU-variable-service build protects Secure Boot variables on
# the host and includes a separate template with enrolled Microsoft keys.
rpm_url=https://dl.fedoraproject.org/pub/fedora/linux/releases/44/Everything/x86_64/os/Packages/e/edk2-ovmf-20260213-4.fc44.noarch.rpm
curl --fail --location --retry 3 --max-time 120 --output firmware.rpm "$rpm_url"
echo 'c80210cf5519d0eb2e71c17d2f9bb1c371449c9cd645420ded8efe858be307eb  firmware.rpm' | shasum -a 256 --check
archive_tool=$(command -v bsdtar || command -v tar)
"$archive_tool" -xOf firmware.rpm ./usr/share/edk2/ovmf/OVMF.qemuvars.fd > firmware.fd
"$archive_tool" -xOf firmware.rpm ./usr/share/edk2/ovmf/vars.secboot.json > vars.json
test -s firmware.fd && test -s vars.json || { echo 'Incomplete Secure Boot firmware package' >&2; exit 1; }
{
  sw_vers
  sysctl machdep.cpu.brand_string machdep.cpu.vendor kern.hv_support hw.memsize hw.ncpu
  qemu-system-x86_64 --version
  swtpm --version
  df -h .
} | tee "$logdir/host.log"
mkdir tpm
qemu-img create -q -f qcow2 system.qcow2 80G
vm_uuid=$(uuidgen)
vm_mac=52:54:00:46:4f:52

# QEMU waits for this monitor before releasing the vCPUs. Positive guest
# shutdown events distinguish ACPI power-off from host termination.
observe_lifecycle() {
  exec python3 -u - <<'PY'
import json
import socket
import time

with socket.socket(socket.AF_UNIX) as sock:
    for attempt in range(150):
        try:
            sock.connect("events.sock")
            break
        except (FileNotFoundError, ConnectionRefusedError):
            if attempt == 149:
                raise
            time.sleep(0.2)
    with sock.makefile("rb") as stream:
        if "QMP" not in json.loads(stream.readline()):
            raise RuntimeError("Missing lifecycle monitor greeting")
        sock.sendall(b'{"execute":"qmp_capabilities"}\n')
        for line in stream:
            message = json.loads(line)
            if "error" in message:
                raise RuntimeError(message["error"])
            if "event" in message:
                print(json.dumps(message))
            if message.get("event") == "SHUTDOWN":
                data = message.get("data", {})
                if data.get("guest") is True and data.get("reason") == "guest-shutdown":
                    print("GUEST_POWERED_OFF")
PY
}

start_vm() {
  local accel=hvf cpu=host,pcid=off,invpcid=off
  local -a disks
  disks=(-drive if=none,id=osdisk,file=system.qcow2,format=qcow2
         -device ide-hd,bus=ide.0,drive=osdisk,bootindex=1)
  # Prepare a serviced installation in software, then cold boot that same
  # disk with hardware virtualization as the only verification accelerator.
  if [[ "$phase" == prepare ]]; then
    accel=tcg
    cpu=Cascadelake-Server-v3,pcid=off,invpcid=off
    disks+=(-drive if=none,id=installer,file=install.iso,media=cdrom,readonly=on,format=raw
           -device ide-cd,bus=ide.1,drive=installer,bootindex=2)
  fi
  rm -f qmp.sock tpm.sock events.sock
  : > logs/ovmf.log
  : > logs/serial.log
  : > logs/stage.log
  : > logs/guest.log
  swtpm socket --tpm2 --tpmstate dir=tpm --ctrl type=unixio,path="$scratch/tpm.sock" > logs/swtpm.log 2>&1 &
  tpm_pid=$!
  for _ in {1..50}; do
    [[ -S tpm.sock ]] && break
    kill -0 "$tpm_pid" 2>/dev/null || break
    sleep 0.2
  done
  if [[ ! -S tpm.sock ]]; then cat logs/swtpm.log >&2; exit 1; fi
  echo "Starting $phase with accelerator $accel, CPU $cpu, UUID $vm_uuid, MAC $vm_mac." | tee logs/launch.log
  qemu-system-x86_64 \
    -machine q35,smm=off,hpet=off -accel "$accel" -cpu "$cpu" -smp 2,sockets=1,cores=2,threads=1 -m 6G -uuid "$vm_uuid" \
    -device intel-iommu,intremap=on,eim=on,dma-translation=off \
    -drive if=pflash,unit=0,format=raw,readonly=on,file=firmware.fd -device uefi-vars-x64,jsonfile=vars.json \
    -debugcon file:logs/ovmf.log -global isa-debugcon.iobase=0x402 \
    -d cpu_reset -D logs/cpu-reset.log \
    "${disks[@]}" \
    -device qemu-xhci,id=xhci \
    -drive if=none,id=answer,file=answer.img,format=raw,cache=writethrough \
    -device usb-storage,bus=xhci.0,drive=answer,removable=on \
    -chardev socket,id=chrtpm,path="$scratch/tpm.sock" \
    -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-tis,tpmdev=tpm0 \
    -nic "user,model=e1000e,mac=$vm_mac" -vga std -display none -monitor none \
    -serial file:logs/serial.log -qmp unix:qmp.sock,server=on,wait=off \
    -qmp unix:events.sock,server=on,wait=on \
    > logs/qemu.log 2>&1 &
  qemu_pid=$!
  observe_lifecycle > logs/lifecycle.log 2>&1 &
  events_pid=$!
}

diagnose() {
  echo "Guest uptime ${1}s"
  ps -p "$qemu_pid" -o pid,%cpu,rss,etime | tee -a logs/host.log
  python3 - "$@" <<'PY'
import json
import re
import socket
import sys
import struct
import zlib
from pathlib import Path

elapsed, label = sys.argv[1:]
with socket.socket(socket.AF_UNIX) as sock:
    sock.settimeout(8)
    sock.connect("qmp.sock")
    with sock.makefile("rb") as commands:
        def execute(name, args):
            sock.sendall(json.dumps({"execute": name, "arguments": args}).encode() + b"\n")
            while True:
                reply = json.loads(commands.readline())
                if "error" in reply:
                    raise RuntimeError(reply["error"])
                if "return" in reply:
                    return reply["return"]

        def winpe_stop(cpu, registers):
            # PE header offsets, timestamps and exported KiBugCheckData RVAs
            # from index 2 of the two SHA-verified boot.wim files.
            kernels = {
                "26100.1742": (0x128, 0xd98db6a6, 0xf21620),
                "26100.9457": (0x118, 0xfda9ed74, 0xf46be0),
            }
            match = re.search(r"RIP=(ffff[0-9a-f]{12})", registers)
            if not match:
                return

            def read_words(address, count):
                data = execute("human-monitor-command", {
                    "command-line": f"x/{count}gx 0x{address:x}", "cpu-index": cpu
                })
                return [int(v, 16) for v in re.findall(r"0x[0-9a-fA-F]+", data)]

            # Windows x64 loads ntoskrnl on a 2 MiB boundary. Only report
            # the five public stop values after verifying the kernel header.
            start = int(match[1], 16) & ~0x1fffff
            for offset in range(0, 0x1600000, 0x200000):
                base = start - offset
                for build, (pe, stamp, rva) in kernels.items():
                    if read_words(base + pe, 2) != [0x0024866400004550, stamp]:
                        continue
                    stop = read_words(base + rva, 5)
                    if len(stop) == 5 and stop[0]:
                        print(f"WinPE {build} bug check:", *(hex(v) for v in stop))
                    return

        if "QMP" not in json.loads(commands.readline()):
            raise RuntimeError("QMP greeting missing")
        execute("qmp_capabilities", {})
        state = execute("query-status", {})["status"]
        stats = execute("query-blockstats", {})
        drives = {d["device"]: {"read": d["stats"]["rd_bytes"], "written": d["stats"]["wr_bytes"]}
                  for d in stats if d.get("device") in ("osdisk", "installer", "answer")}
        print(f"guest {elapsed}s, {state}, device bytes {drives}", flush=True)
        if drives.get("installer", {}).get("read", 0):
            Path("installer-read").touch()
        execute("screendump", {"filename": "screen.ppm"})
        with open("logs/monitor.log", "a", encoding="utf-8") as log:
            print(f"{elapsed}s {state} {drives}", file=log)
            # Reading registers synchronizes HVF vCPUs. Leave normal startup
            # and the test run undisturbed, sampling only stalled Setup.
            stalled = int(elapsed) >= 180 and not Path("logs/guest.log").stat().st_size
            for cpu in execute("query-cpus-fast", {}) if stalled else ():
                for cmd in ("info registers", "info lapic"):
                    data = execute("human-monitor-command", {
                        "command-line": cmd, "cpu-index": cpu["cpu-index"]
                    })
                    print(data, file=log)
                    if cmd == "info registers":
                        winpe_stop(cpu["cpu-index"], data)
            for cmd in ("info cpus", "info irq"):
                print(execute("human-monitor-command", {"command-line": cmd}), file=log)

# Some MacPorts QEMU variants omit PNG. QMP's portable P6 screenshot is
# always available, so losslessly compress it for the diagnostics artifact.
with open("screen.ppm", "rb") as src:
    if src.readline().strip() != b"P6":
        raise ValueError("Unexpected QEMU screenshot format")
    width, height = map(int, src.readline().split())
    if src.readline().strip() != b"255":
        raise ValueError("Expected 8-bit RGB")
    pixels = src.read()
if len(pixels) != width * height * 3:
    raise ValueError("Incomplete screenshot")
def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
stride = width * 3
rows = b"".join(b"\0" + pixels[i:i + stride] for i in range(0, len(pixels), stride))
png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">2I5B", width, height, 8, 2, 0, 0, 0))
       + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
Path(f"logs/{label}.png").write_bytes(png)
PY
}
read_guest_output() {
  # A directory entry can be missing or partially updated during Setup.
  # Preserve complete snapshots on these transient failures.
  if mtype z:/STAGE.TXT > stage.raw 2>/dev/null; then
    tr -d '\r' < stage.raw > stage.lines
    if grep -Ex 'FORGE_WINDOWS_SETUP_STARTED|FORGE_WINDOWS_SPECIALIZE' stage.lines > stage.valid; then
      if ! cmp -s stage.valid logs/stage.log; then
        cp stage.valid logs/stage.log
        sed 's/^/stage> /' stage.valid
      fi
    fi
  fi
  if mtype z:/FORGE.LOG > guest.raw 2>/dev/null && [[ -s guest.raw ]]; then
    tr -d '\r' < guest.raw > logs/guest.tmp
    mv logs/guest.tmp logs/guest.log
    return 0
  fi
  return 1
}

guest_failed() { grep -Eq '^FORGE_WINDOWS_11_INTEL_FAIL( |$)' logs/guest.log; }
checkpoint_present() {
  case $phase in
    prepare)
      awk -v prefix="PREPARED $sha $expected_build." '
        index($0, prefix) == 1 {
          revision = substr($0, length(prefix) + 1)
          if (revision ~ /^[1-9][0-9]*$/ && revision + 0 >= 9550 && revision + 0 <= 4294967295) ok = 1
        }
        END { exit !ok }
      ' logs/guest.log ;;
    verify) grep -Fxq "PASS $sha $nonce" logs/guest.log ;;
  esac
}

run_phase() {
  local phase=$1 limit=$2 output="$logdir/$1"
  local start next_report pass_seen reason elapsed label status
  mkdir -p "$output"
  rm -f logs
  ln -s "$output" logs
  start_vm
  start=$SECONDS
  next_report=5
  pass_seen=0
  reason='QEMU exited before the guest reported a result.'
  while kill -0 "$qemu_pid" 2>/dev/null; do
    elapsed=$((SECONDS - start))
    read_guest_output || true
    if guest_failed; then
      reason='The guest reported a test failure.'
      break
    fi
    if [[ $pass_seen == 0 ]] && checkpoint_present; then
      pass_seen=$SECONDS
      echo "Received the $phase checkpoint. Waiting for Windows to power off."
    fi
    if (( pass_seen && SECONDS - pass_seen > 120 )); then reason='Guest passed but Windows did not power off.'; break; fi
    if [[ $phase == prepare && ! -s logs/stage.log && ! -s logs/guest.log ]] && (( elapsed >= 25 * 60 )); then
      reason='Windows Setup did not write a checkpoint within 25 minutes.'
      break
    fi
    if (( elapsed >= limit || SECONDS - script_start >= 285 * 60 )); then
      reason="Timed out waiting for the $phase checkpoint and shutdown."
      break
    fi
    if ! kill -0 "$events_pid" 2>/dev/null && ! grep -Fxq GUEST_POWERED_OFF logs/lifecycle.log; then
      reason='The lifecycle monitor exited before Windows powered off.'
      break
    fi
    if (( elapsed >= next_report )); then
      label=latest
      if (( elapsed < 180 )); then label="boot-${next_report}s"; fi
      diagnose "$elapsed" "$label" 2>>logs/qmp.log || echo 'QMP snapshot unavailable (see qmp.log).'
      echo "Firmware debug output: $(wc -c < logs/ovmf.log) bytes"
      tail -n 3 logs/ovmf.log | sed 's/^/ovmf> /'
      if [[ ! -s logs/stage.log && ! -s logs/guest.log ]]; then
        echo 'Waiting for Windows to write a Setup or test checkpoint on the FAT seed.'
      fi
      tail -n 4 logs/guest.log | sed 's/^/guest> /'
      case $next_report in
        5) next_report=20 ;;
        20) next_report=60 ;;
        60) next_report=120 ;;
        *) next_report=$((elapsed + 120)) ;;
      esac
    fi
    sleep 5
  done
  if ! kill -0 "$qemu_pid" 2>/dev/null; then
    status=0
    wait "$qemu_pid" || status=$?
    qemu_pid=
    wait "$events_pid" || true
    events_pid=
    if read_guest_output && [[ $status == 0 ]] && grep -Fxq GUEST_POWERED_OFF logs/lifecycle.log &&
        checkpoint_present && ! guest_failed; then
      tail -n 20 logs/guest.log | sed 's/^/guest> /'
      stop_process "$tpm_pid"
      tpm_pid=
      return 0
    fi
    reason="$reason Exit code $status."
  else
    diagnose "$((SECONDS - start))" failure 2>>logs/qmp.log || true
  fi
  echo "$reason" >&2
  df -h . | tee -a logs/host.log
  tail -n 12 logs/ovmf.log | sed 's/^/ovmf> /' >&2
  tail -n 40 logs/qemu.log | sed 's/^/qemu> /' >&2
  tail -n 60 logs/guest.log | sed 's/^/guest> /' >&2
  return 1
}

run_phase prepare $((225 * 60))

# Windows and QEMU have both shut down. The prepared guest never had this
# challenge or a chance to leave a matching verification result.
nonce=$(openssl rand -hex 32)
[[ "$nonce" =~ ^[0-9a-f]{64}$ ]] || exit 1
printf '%s\r\n' "$nonce" > nonce.txt
printf 'verify\r\n' > phase.txt
mdel z:/FORGE.LOG
mcopy -o nonce.txt z:/NONCE.TXT
mcopy -o phase.txt z:/PHASE.TXT
run_phase verify $((60 * 60))
