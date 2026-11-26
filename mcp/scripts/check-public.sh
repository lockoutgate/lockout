#!/usr/bin/env bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
patterns=("au""dit" "do""cs/" "_INSTR""UCTION.md" "_DELIV""ERY.md" "Amend""ment" "ST""OP" "de""bate" "COPY""-GATE" "SELF""-TEST")
pattern="$(IFS='|'; printf '%s' "${patterns[*]}")"
pattern="${pattern//./\\.}|(^|[^[:alnum:]])A""GY([^[:alnum:]]|$)"

scan() {
    local base="$1" file relative failed=0
    while IFS= read -r -d '' file; do
        relative="${file#"$base/"}"
        if printf '%s' "$relative" | LC_ALL=C grep -aEiq -- "$pattern" ||
           LC_ALL=C grep -aEiq -- "$pattern" "$file"; then
            printf 'Restricted text or filename in %s\n' "$relative" >&2
            failed=1
        fi
    done < <(find "$base" -path "$base/node_modules" -prune -o -path "$base/dist" -prune -o -type f -print0)
    return "$failed"
}

scan "$root"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/src/contracts"
probe="$scratch/src/contracts/probe.txt"
printf '%s\n' 'clean fixture' > "$probe"
scan "$scratch"
for word in "${patterns[@]}"; do
    printf '%s\n' "$word" > "$probe"
    if scan "$scratch" 2>/dev/null; then exit 1; fi
done
printf '%s\n' 'clean fixture' > "$probe"
mv "$probe" "$scratch/src/contracts/${patterns[0]}.txt"
if scan "$scratch" 2>/dev/null; then exit 1; fi
printf '%s\n' 'Public paths and scanner checks passed'
