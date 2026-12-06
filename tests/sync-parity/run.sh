#!/usr/bin/env bash
# Run the sync/OT + framing parity check: Python vs TypeScript vs Kotlin/Android.
#
# Usage:
#   PYTHON=/path/to/python bash run.sh [fixtures/sync-cases.json]

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PYTHON="${PYTHON:-python}"
FIXTURE="$(realpath "${1:-$HERE/fixtures/sync-cases.json}")"

echo "=== Sync Parity Test ==="
echo "Fixture: $FIXTURE"
echo

echo "--- Python ---"
PY_OUTPUT=$($PYTHON "$HERE/parity-py.py" "$FIXTURE")
echo "$PY_OUTPUT"
echo

echo "--- TypeScript ---"
TS_OUTPUT=$(cd "$ROOT" && npx --yes tsx --tsconfig "$ROOT/typescript/tsconfig.json" "$HERE/parity-ts.ts" "$FIXTURE")
echo "$TS_OUTPUT"
echo

echo "--- Kotlin (sivkit-core) ---"
GRADLE_JAVA_ENV=""
if [ -z "${JAVA_HOME:-}" ]; then
    for cand in /usr/lib/jvm/java-21-openjdk /usr/lib/jvm/java-17-openjdk; do
        if [ -d "$cand" ]; then GRADLE_JAVA_ENV="$cand"; break; fi
    done
fi
KT_OUTPUT=$(cd "$ROOT/android" && if [ -n "$GRADLE_JAVA_ENV" ]; then export JAVA_HOME="$GRADLE_JAVA_ENV"; fi && ./gradlew -q --no-daemon :sivkit-core:runSyncParity "-Pfixture=$FIXTURE")
echo "$KT_OUTPUT"
echo

PY_SYNC=$(echo "$PY_OUTPUT" | grep -E '^(Transform:|Session:)')
TS_SYNC=$(echo "$TS_OUTPUT" | grep -E '^(Transform:|Session:)')
KT_SYNC=$(echo "$KT_OUTPUT" | grep -E '^(Transform:|Session:)')

if [ "$PY_SYNC" != "$TS_SYNC" ] || [ "$PY_SYNC" != "$KT_SYNC" ]; then
    echo "FAIL: Transform/Session parity mismatch across PY / TS / Kotlin!"
    exit 1
fi

TS_FRAMING=$(echo "$TS_OUTPUT" | grep -E '^Framing:')
KT_FRAMING=$(echo "$KT_OUTPUT" | grep -E '^Framing:')
if [ "$TS_FRAMING" != "$KT_FRAMING" ]; then
    echo "FAIL: DataChannel text framing parity mismatch between TS and Kotlin!"
    echo "TS:"
    echo "$TS_FRAMING"
    echo "Kotlin:"
    echo "$KT_FRAMING"
    exit 1
fi

echo "PASS: PY, TS, and Kotlin sync/OT + framing parity match"
