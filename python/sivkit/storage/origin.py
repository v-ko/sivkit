from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, eq=False)
class Origin:
    """Identity-compared runtime token identifying the source of a store change.

    Two instances with the same diagnostic ``name`` are distinct sources
    (compared with ``is``). Never serialized into deltas, commits, snapshots,
    or wire messages.
    """

    name: str
