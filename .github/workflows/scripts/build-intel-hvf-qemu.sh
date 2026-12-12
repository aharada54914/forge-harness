#!/usr/bin/env bash
# Build the x86 HVF executable on a disposable Intel MacPorts runner.
set -euo pipefail
[[ $(uname -sm) == 'Darwin x86_64' && $(sysctl -n machdep.cpu.vendor) == GenuineIntel ]]
[[ $(sysctl -n kern.hv_support) == 1 && $(sysctl -n hw.pagesize) == 4096 ]]
: "${RUNNER_TEMP:?}" "${GITHUB_PATH:?}"
export PATH="/opt/local/bin:$PATH"
script_dir=$(cd "$(dirname "$0")" && pwd)
output=$(mktemp -d "$RUNNER_TEMP/forge-qemu-hvf.XXXXXX")
scratch=$(mktemp -d /tmp/forge-qemu-build.XXXXXX)
recipe="$scratch/qemu"
port=/opt/local/bin/port
tpm_pid=
cleanup() {
  if [[ -n $tpm_pid ]]; then kill "$tpm_pid" 2>/dev/null || true; wait "$tpm_pid" 2>/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Pin the MacPorts release recipe and its patches as well as the upstream
# source tarball. MacPorts verifies the source digest before patching.
revision=e773b69b61681a2f3aa62b6585cefe52912f4c43
mkdir "$recipe"
cd "$scratch"
curl --fail --location --retry 3 --max-time 180 -o recipe.tar.gz \
  "https://codeload.github.com/macports/macports-ports/tar.gz/$revision"
echo 'db18b1e018e6684cc345b7d8d793c123e87bcfd489bd86005464ac26888951e9  recipe.tar.gz' | shasum -a 256 --check
tar -xz -f recipe.tar.gz -C "$recipe" --strip-components 3 "macports-ports-$revision/emulators/qemu"
grep -Fq '2ec793f6eb71425797906837e05f7539df2ba580810d5bcfcbb06f2dc9b07458' "$recipe/Portfile"
cp "$script_dir/intel-hvf-tpm-ppi.patch" "$script_dir/intel-hvf-cpu.patch" "$recipe/files/"
cat >> "$recipe/Portfile" <<'PORT'
# CI-local revision. Leave the registered MacPorts installation intact.
revision 1001
patchfiles-append intel-hvf-tpm-ppi.patch intel-hvf-cpu.patch
depends_build-delete port:texinfo port:py314-sphinx port:py314-sphinx_rtd_theme
configure.args-append --disable-docs --disable-guest-agent --disable-tcg --disable-modules
build.target qemu-system-x86_64
PORT
# MacPorts performs build phases as its own unprivileged account.
chmod 755 "$scratch"
chmod -R a+rX "$recipe"

sudo /usr/bin/python3 - "$port" "$recipe" <<'PY'
import os
import signal
import subprocess
import sys

port, recipe = sys.argv[1:]
command = [port, "-N", "-D", recipe, "build", "current", "+target_x86_64",
           "-target_i386", "-target_arm", "-usb", "-spice", "-vnc", "-curses", "-cocoa"]
process = subprocess.Popen(command, start_new_session=True)
try:
    status = process.wait(timeout=55 * 60)
    if status:
        log = subprocess.check_output([port, "-q", "-D", recipe, "logfile", "current"], text=True).strip()
        if os.path.isfile(log):
            subprocess.run(["tail", "-n", "45", log])
    sys.exit(status)
except subprocess.TimeoutExpired:
    os.killpg(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=20)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()
    sys.exit("Timed out building Intel HVF QEMU")
PY
work=$(sudo "$port" -q -D "$recipe" work current)
echo "7470ebfb66e8b21cd0b2754defb9fc0c850a8c14c2ddd5acf43692045f0e3b65  $work/qemu-11.1.4/hw/tpm/tpm_ppi.c" | shasum -a 256 --check
grep -Fq "case MSR_MTRRcap:" "$work/qemu-11.1.4/target/i386/hvf/hvf.c"
grep -Fq "HVF lacks explicit CR8 exits" "$work/qemu-11.1.4/target/i386/hvf/hvf.c"
mkdir -p "$output/bin" "$output/share"
ln -s /opt/local/share/qemu "$output/share/qemu"
binary="$output/bin/qemu-system-x86_64"
# Copy only Mach-O bytes. Finder metadata from the MacPorts build tree
# invalidates strict code signing when copied alongside the executable.
cat "$work/build/qemu-system-x86_64" > "$binary"
chmod 755 "$binary"
codesign --force --sign - --timestamp=none --entitlements "$work/qemu-11.1.4/accel/hvf/entitlements.plist" "$binary"
codesign --verify --strict -R '=entitlement["com.apple.security.hypervisor"] exists' "$binary"
"$binary" --version

# Ask the running HVF machine for the actual mapped guest physical range.
mkdir tpm
swtpm socket --tpm2 --tpmstate dir=tpm --ctrl type=unixio,path="$scratch/tpm.sock" &
tpm_pid=$!
for _ in {1..50}; do [[ -S tpm.sock ]] && break; sleep 0.1; done
[[ -S tpm.sock ]]
/usr/bin/python3 - "$binary" "$scratch/tpm.sock" <<'PY'
import re
import subprocess
import sys

command = [sys.argv[1], "-machine", "q35", "-accel", "hvf", "-cpu", "host", "-S",
           "-nodefaults", "-display", "none", "-monitor", "stdio",
           "-chardev", f"socket,id=t,path={sys.argv[2]}", "-tpmdev", "emulator,id=tpm0,chardev=t",
           "-device", "tpm-tis,tpmdev=tpm0"]
probe = subprocess.run(command, input="info mtree -f\nquit\n", text=True, check=True,
                       stdout=subprocess.PIPE, timeout=25)
line = re.search(r"(?im)^.*0*fed45000-0*fed45fff[^\n]*tpm-ppi[^\n]*", probe.stdout)
if not line:
    raise SystemExit("HVF did not expose a full TPM PPI page at 0xfed45000")
print(line.group().strip())
PY
printf '%s/bin\n' "$output" >> "$GITHUB_PATH"
