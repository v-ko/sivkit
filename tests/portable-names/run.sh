#!/usr/bin/env bash
# Run the portable name parity check: Python vs TypeScript vs Kotlin/Android.
# All sides check every code point and the generated inputs; outputs must match.
#
# Usage:
#   PYTHON=../dev_venv/bin/python bash run.sh

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PYTHON="${PYTHON:-python}"

OUT="$HERE/out"
mkdir -p "$OUT"
$PYTHON "$HERE/generate-inputs.py" > "$OUT/inputs.json"
$PYTHON "$HERE/parity-py.py" "$OUT/inputs.json" > "$OUT/py.txt"
node "$HERE/parity-ts.mts" "$OUT/inputs.json" > "$OUT/ts.txt"
GRADLE_JAVA_ENV=""
if [ -z "${JAVA_HOME:-}" ]; then
    for cand in /usr/lib/jvm/java-21-openjdk /usr/lib/jvm/java-17-openjdk; do
        if [ -d "$cand" ]; then GRADLE_JAVA_ENV="$cand"; break; fi
    done
fi
(cd "$ROOT/android" && if [ -n "$GRADLE_JAVA_ENV" ]; then export JAVA_HOME="$GRADLE_JAVA_ENV"; fi && ./gradlew -q --no-daemon :sivkit-core:runPortableNamesParity "-Pfixture=$OUT/inputs.json") > "$OUT/kt.txt"
$PYTHON "$HERE/compare.py" "$OUT/inputs.json" "$OUT/py.txt" "$OUT/ts.txt" "$OUT/kt.txt"
