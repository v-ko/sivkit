"""Compare the Python, TypeScript, and Kotlin parity outputs.

Code points that any runtime's Unicode data doesn't assign are skipped.
Any other difference fails.

Usage:
    python compare.py inputs.json py.txt ts.txt [kt.txt ...]
"""

import json
import sys
from pathlib import Path

MAX_SHOWN = 20


def main():
    inputs = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    tracks = []
    for path_arg in sys.argv[2:]:
        p = Path(path_arg)
        tracks.append((p.stem, p.read_text(encoding="utf-8").splitlines()))

    if len(tracks) < 2:
        print("FAIL: need at least two parity output files")
        sys.exit(1)

    expected_total = 0x110000 + len(inputs)
    counts = {name: len(lines) for name, lines in tracks}
    if any(n != expected_total for n in counts.values()):
        summary = ", ".join(f"{name}={n}" for name, n in counts.items())
        print(f"FAIL: line count mismatch (expected {expected_total}; got {summary})")
        sys.exit(1)

    skipped = 0
    failures = []
    for i in range(expected_total):
        expected_label = f"U+{i:04X}" if i < 0x110000 else str(i - 0x110000)
        vals = [lines[i] for _, lines in tracks]
        labels = [v.split("\t", 1)[0] for v in vals]
        if any(lbl != expected_label for lbl in labels):
            failures.append(
                (expected_label, [(name, lines[i]) for name, lines in tracks])
            )
            continue
        if len(set(vals)) == 1:
            continue
        if i < 0x110000:
            assigned_vals = [v for v in vals if not v.endswith("\tunassigned")]
            if len(assigned_vals) < len(vals):
                skipped += 1
                # Still compare all tracks that DO assign this code point!
                if len(set(assigned_vals)) <= 1:
                    continue
        label = expected_label if i < 0x110000 else repr(inputs[i - 0x110000])
        failures.append((label, [(name, lines[i]) for name, lines in tracks]))

    names = ", ".join(name for name, _ in tracks)
    print(f"{expected_total} lines compared across [{names}]")
    print(f"{skipped} code points skipped: unassigned in at least one runtime")
    for label, entries in failures[:MAX_SHOWN]:
        print(label)
        for name, line in entries:
            print(f"  {name}: {line}")
    if failures:
        print(f"FAIL: {len(failures)} differences")
        sys.exit(1)
    print("PASS")


if __name__ == "__main__":
    main()
