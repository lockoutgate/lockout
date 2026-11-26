#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
mkdir -p -- "$root/lib"

install_dependency() {
  local name=$1 repository=$2 revision=$3 target
  target="$root/lib/$name"
  if [[ -e "$target" ]]; then
    if [[ ! -L "$target" && -d "$target/.git" ]] &&
       [[ $(git -C "$target" rev-parse HEAD) == "$revision" ]] &&
       [[ -z $(git -C "$target" status --porcelain) ]]; then
      return
    fi
    printf 'Existing dependency directory needs attention: %s\n' "$name" >&2
    return 1
  fi

  mkdir -- "$target"
  git -C "$target" init --quiet
  git -C "$target" fetch --quiet --depth 1 "$repository" "$revision"
  [[ $(git -C "$target" rev-parse FETCH_HEAD) == "$revision" ]]
  git -C "$target" checkout --quiet --detach "$revision"
}

install_dependency forge-std https://github.com/foundry-rs/forge-std.git f3dae6e6ee381f25eb6a246f7da9b85c91a68219
install_dependency openzeppelin-contracts https://github.com/OpenZeppelin/openzeppelin-contracts.git c64a1edb67b6e3f4a15cca8909c9482ad33a02b0
