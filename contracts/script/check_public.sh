#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
patterns=("au""dit" "do""cs/" "_INSTR""UCTION.md" "_DELIV""ERY.md")
pattern="$(IFS='|'; printf '%s' "${patterns[*]}")"
pattern="${pattern//./\\.}"

scan() {
    local base="$1"
    local file relative
    local failed=0
    while IFS= read -r -d '' file; do
        relative="${file#"$base"/}"
        if [[ "$relative" =~ $pattern ]] || LC_ALL=C grep -aEiq -- "$pattern" "$file"; then
            printf 'Restricted text or filename in %s\n' "$relative" >&2
            failed=1
        fi
    done < <(find "$base" -path "$base/lib" -prune -o -path "$base/out" -prune -o \
        -path "$base/cache" -prune -o -type f -print0)
    return "$failed"
}

scan "$root"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/src/lib"
printf '%s\n' 'clean fixture' > "$scratch/src/lib/Example.sol"
scan "$scratch"
printf '%s\n' "${patterns[0]}" >> "$scratch/src/lib/Example.sol"
if scan "$scratch" 2>/dev/null; then
    printf '%s\n' 'Nested source text check failed' >&2
    exit 1
fi
printf '%s\n' 'clean fixture' > "$scratch/src/lib/Example.sol"
mv "$scratch/src/lib/Example.sol" "$scratch/src/lib/${patterns[0]}.sol"
if scan "$scratch" 2>/dev/null; then
    printf '%s\n' 'Nested source filename check failed' >&2
    exit 1
fi
printf '%s\n' 'Public paths and scanner self-tests passed'
