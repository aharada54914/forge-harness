set -euo pipefail
sudo apt-get update
sudo apt-get install -y --no-install-recommends bubblewrap gcc libc6-dev
if [[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
fi
# Descriptor binds arrived upstream in 0.10.0. Ubuntu 24.04 backports them to 0.9.0, so test the options.
bwrap --version
exec 3</tmp 4</usr
bwrap --unshare-all --ro-bind / / --bind-fd 3 /tmp --ro-bind-fd 4 /usr --dev /dev --proc /proc -- /usr/bin/true
exec 3<&- 4<&-
