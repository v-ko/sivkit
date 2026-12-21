"""Build provenance detection (frozen _build_info.json or direct .git reads)."""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_PYPROJECT_VERSION_RE = re.compile(r'^\s*version\s*=\s*"([^"]+)"', re.MULTILINE)


@dataclass(frozen=True)
class BuildInfo:
    """Immutable build provenance captured once at process startup."""

    version: str = ""
    commit: str = ""
    short_commit: str = ""
    branch: str = ""
    source: str = "unknown"  # "build-info" | "git" | "unknown"
    built_at: str = ""
    update_url: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def read_pyproject_version(pyproject_path: Path) -> str:
    """Extract [project] version from a pyproject.toml without external deps."""
    if not pyproject_path.is_file():
        return ""
    try:
        text = pyproject_path.read_text(encoding="utf-8")
    except OSError:
        return ""
    # Prefer version inside [project] section when present
    in_project = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("["):
            in_project = stripped == "[project]"
            continue
        if in_project:
            m = _PYPROJECT_VERSION_RE.match(line)
            if m:
                return m.group(1).strip()
    m = _PYPROJECT_VERSION_RE.search(text)
    return m.group(1).strip() if m else ""


def _resolve_git_dir(start_dir: Path) -> tuple[Path, Path] | None:
    """Walk up from start_dir and return (git_dir, common_dir) if inside a repo."""
    cur = start_dir.resolve()
    for candidate in (cur, *cur.parents):
        dot_git = candidate / ".git"
        if dot_git.is_dir():
            return dot_git, dot_git
        if dot_git.is_file():
            try:
                raw = dot_git.read_text(encoding="utf-8").strip()
            except OSError:
                return None
            if raw.startswith("gitdir:"):
                rel = raw.split(":", 1)[1].strip()
                git_dir = Path(rel)
                if not git_dir.is_absolute():
                    git_dir = (candidate / git_dir).resolve()
                common_dir = git_dir
                commondir_file = git_dir / "commondir"
                if commondir_file.is_file():
                    try:
                        common_rel = commondir_file.read_text(encoding="utf-8").strip()
                        common_dir = (git_dir / common_rel).resolve()
                    except OSError:
                        pass
                return git_dir, common_dir
    return None


def _lookup_ref(git_dir: Path, common_dir: Path, ref_name: str) -> str:
    for base in (git_dir, common_dir):
        ref_file = base / ref_name
        if ref_file.is_file():
            try:
                return ref_file.read_text(encoding="utf-8").strip()
            except OSError:
                pass
    packed = common_dir / "packed-refs"
    if packed.is_file():
        try:
            for line in packed.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or line.startswith("^"):
                    continue
                parts = line.split(" ", 1)
                if len(parts) == 2 and parts[1].strip() == ref_name:
                    return parts[0].strip()
        except OSError:
            pass
    return ""


def read_git_head(repo_dir: Path) -> tuple[str, str]:
    """Read (commit_sha, branch_name) directly from .git files without spawning git."""
    resolved = _resolve_git_dir(repo_dir)
    if resolved is None:
        return "", ""
    git_dir, common_dir = resolved
    head_file = git_dir / "HEAD"
    if not head_file.is_file():
        return "", ""
    try:
        head_raw = head_file.read_text(encoding="utf-8").strip()
    except OSError:
        return "", ""
    if head_raw.startswith("ref:"):
        ref_name = head_raw.split(":", 1)[1].strip()
        branch = (
            ref_name[len("refs/heads/") :]
            if ref_name.startswith("refs/heads/")
            else ref_name
        )
        sha = _lookup_ref(git_dir, common_dir, ref_name)
        return sha, branch
    return head_raw, ""


def detect_running_build(
    repo_dir: Path | None = None,
    build_info_path: Path | None = None,
    version: str = "",
) -> BuildInfo:
    """Detect current build provenance once at startup.

    Prefers ``build_info_path`` (for frozen/packaged builds), falling back to a
    direct ``.git/HEAD`` filesystem read from ``repo_dir``.
    """
    if build_info_path is not None and build_info_path.is_file():
        try:
            data = json.loads(build_info_path.read_text(encoding="utf-8"))
            commit = str(data.get("commit") or "").strip()
            ver = str(data.get("version") or version or "").strip()
            branch = str(data.get("branch") or "").strip()
            built_at = str(data.get("built_at") or "").strip()
            update_url = str(data.get("update_url") or "").strip()
            return BuildInfo(
                version=ver,
                commit=commit,
                short_commit=commit[:7] if commit else "",
                branch=branch,
                source="build-info",
                built_at=built_at,
                update_url=update_url,
            )
        except (OSError, ValueError, TypeError):
            pass

    if repo_dir is not None:
        commit, branch = read_git_head(repo_dir)
        if commit:
            return BuildInfo(
                version=version,
                commit=commit,
                short_commit=commit[:7],
                branch=branch,
                source="git",
            )

    return BuildInfo(version=version, source="unknown")


def write_build_info(
    output_path: Path,
    *,
    version: str,
    commit: str,
    branch: str = "",
    built_at: str = "",
    update_url: str = "",
) -> BuildInfo:
    """Write a _build_info.json file during packaging/build."""
    ts = built_at or datetime.now(timezone.utc).isoformat()
    info = BuildInfo(
        version=version,
        commit=commit,
        short_commit=commit[:7] if commit else "",
        branch=branch,
        source="build-info",
        built_at=ts,
        update_url=update_url,
    )
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(info.to_dict(), indent=2) + "\n", encoding="utf-8"
    )
    return info
