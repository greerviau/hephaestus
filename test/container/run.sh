#!/bin/sh
# Runs the install, login and uninstall scenario in a fresh systemd container.
set -eu

dir=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$dir/../.." && pwd)
# The newest main commit whose dashboard served plain HTTP; the scenario updates an install of it.
pre_https=65770f4c267b97f906e5c5ff4a2c8eb9cf46d5a6
git -C "$root" cat-file -e "$pre_https^{commit}" 2>/dev/null \
  || git -C "$root" fetch --quiet --depth 1 origin "$pre_https"

name=$("$dir/up.sh")
trap '"$dir/down.sh" "$name"' EXIT

git -C "$root" archive "$pre_https" package.json package-lock.json tsconfig.json tsconfig.build.json \
  src templates assets \
  | docker exec --interactive "$name" sh -c 'mkdir -p /opt/pre-https && tar -x -C /opt/pre-https'

"$dir/as-owner.sh" "$name" sh /usr/local/bin/scenario.sh
