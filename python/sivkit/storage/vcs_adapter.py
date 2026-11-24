from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any, Literal

from sivkit.libs.model import DEFAULT_SCHEMA_VERSION
from sivkit.storage.commit import Commit, CommitMetadata
from sivkit.storage.commit_graph import BranchMetadata, CommitGraph

SCHEMA_VERSION_META_KEY = "schema_version"
SchemaMismatchPolicy = Literal["reject", "buffer"]


class SchemaVersionMismatchError(Exception):
    """Raised when two peers or a client and store have different schema versions."""

    def __init__(
        self,
        local_version: int,
        remote_version: int,
        message: str | None = None,
    ) -> None:
        self.local_version = local_version
        self.remote_version = remote_version
        super().__init__(
            message
            or f"Schema version mismatch: local={local_version}, remote={remote_version}"
        )


@dataclass
class InternalRepoUpdate:
    added_commits: list[Commit]
    removed_commits: list[CommitMetadata]
    updated_commits: list[Commit]
    added_branches: list[BranchMetadata]
    updated_branches: list[BranchMetadata]
    removed_branches: list[BranchMetadata]


class VcsAdapter(ABC):
    @abstractmethod
    def get_commit_graph(self) -> CommitGraph: ...

    @abstractmethod
    def get_commits(self, ids: list[str] | None = None) -> list[Commit]:
        """Return commits by IDs, or all commits if ids is None."""
        ...

    @abstractmethod
    def apply_update(self, update: InternalRepoUpdate) -> None: ...

    @abstractmethod
    def close(self) -> None: ...

    @abstractmethod
    def erase_storage(self) -> None: ...

    def get_stored_schema_version(self) -> int:
        return DEFAULT_SCHEMA_VERSION

    def set_stored_schema_version(self, version: int) -> None:
        raise NotImplementedError
