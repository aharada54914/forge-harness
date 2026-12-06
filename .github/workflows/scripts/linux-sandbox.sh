set -euo pipefail
sudo apt-get update
sudo apt-get install -y --no-install-recommends bubblewrap gcc libc6-dev
if [[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
fi
bwrap --unshare-all --ro-bind / / --dev /dev --proc /proc -- /usr/bin/true
