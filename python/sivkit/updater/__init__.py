"""Shared build provenance and update client/server utilities for SivKit apps."""

from sivkit.updater.client import UpdateClient, UpdateStatus
from sivkit.updater.provenance import (
    BuildInfo,
    detect_running_build,
    read_git_head,
    read_pyproject_version,
    write_build_info,
)

__all__ = [
    "BuildInfo",
    "UpdateClient",
    "UpdateStatus",
    "detect_running_build",
    "read_git_head",
    "read_pyproject_version",
    "write_build_info",
]
