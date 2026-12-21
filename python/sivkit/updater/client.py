"""Client for polling unified update manifests (dev-server or static releases)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from sivkit.updater.provenance import BuildInfo, detect_running_build

log = logging.getLogger(__name__)

DEFAULT_DEV_SERVER_URL = "http://127.0.0.1:4199"
DEFAULT_POLL_INTERVAL_SECONDS = 30.0
_DISABLED_VALUES = {"off", "none", "false", "0", "disabled"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_loopback_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except ValueError:
        return False
    return host in ("127.0.0.1", "localhost", "::1")


def _with_query_param(url: str, key: str, value: str) -> str:
    parts = urllib.parse.urlsplit(url)
    query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    query = [(k, v) for k, v in query if k != key]
    query.append((key, value))
    return urllib.parse.urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(query), parts.fragment)
    )


@dataclass(frozen=True)
class UpdateStatus:
    """Normalized update status exposed to app UIs and REST APIs."""

    app: str
    state: str = "checking"
    # "disabled" | "checking" | "offline" | "up_to_date" | "update_available"
    # | "restart_required" | "dirty" | "updating" | "error"
    channel: str = ""
    running_version: str = ""
    running_commit: str = ""
    running_short_commit: str = ""
    latest_version: str = ""
    latest_commit: str = ""
    latest_short_commit: str = ""
    local_commit: str = ""
    branch: str = ""
    ahead: int = 0
    behind: int = 0
    dirty: bool = False
    commit_summary: str = ""
    apply_url: str = ""
    download_url: str = ""
    can_apply: bool = False
    updating: bool = False
    message: str = ""
    error: str = ""
    checked_at: str = ""
    update_url: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def evaluate_manifest(
    app_name: str,
    running: BuildInfo,
    manifest: dict[str, Any],
    *,
    update_url: str = "",
) -> UpdateStatus:
    """Compare a fetched manifest against the running BuildInfo."""
    channel = str(manifest.get("channel") or "").strip()
    latest_version = str(manifest.get("version") or "").strip()
    latest_commit = str(manifest.get("commit") or "").strip()
    local_commit = str(manifest.get("local_commit") or "").strip()
    branch = str(manifest.get("branch") or running.branch or "").strip()
    ahead = int(manifest.get("ahead") or 0)
    behind = int(manifest.get("behind") or 0)
    dirty = bool(manifest.get("dirty") or False)
    commit_summary = str(manifest.get("commit_summary") or "").strip()
    apply_url = str(manifest.get("apply_url") or "").strip()
    download_url = str(manifest.get("download_url") or "").strip()
    updating = bool(manifest.get("updating") or False)
    last_error = str(manifest.get("last_error") or "").strip()
    checked_at = str(manifest.get("checked_at") or _now_iso()).strip()

    target_commit = latest_commit or local_commit
    short_latest = target_commit[:7] if target_commit else ""
    running_commit = running.commit
    running_short = running.short_commit or (running_commit[:7] if running_commit else "")

    commit_differs = bool(
        running_commit and target_commit and not target_commit.startswith(running_commit)
        and not running_commit.startswith(target_commit)
    )
    local_differs_from_running = bool(
        running_commit and local_commit and not local_commit.startswith(running_commit)
        and not running_commit.startswith(local_commit)
    )
    version_differs = bool(
        not running_commit
        and running.version
        and latest_version
        and latest_version != running.version
    )

    state = "up_to_date"
    can_apply = False
    message = "Up to date"

    if updating:
        state = "updating"
        can_apply = False
        message = "Applying update..."
    elif behind > 0 and dirty:
        state = "dirty"
        can_apply = False
        message = f"{behind} commit{'s' if behind != 1 else ''} behind (working tree dirty)"
    elif behind > 0:
        state = "update_available"
        can_apply = bool(apply_url or download_url)
        message = f"{behind} commit{'s' if behind != 1 else ''} behind on {branch or 'remote'}"
    elif local_differs_from_running or commit_differs:
        state = "restart_required"
        can_apply = bool(apply_url)
        message = (
            f"Newer build on disk ({short_latest}) — restart to apply"
            if short_latest
            else "Newer build on disk — restart to apply"
        )
    elif version_differs:
        state = "update_available"
        can_apply = bool(apply_url or download_url)
        message = f"Update v{latest_version} available"
    else:
        state = "up_to_date"
        can_apply = False
        label = short_latest or latest_version or running.version
        message = f"Up to date ({label})" if label else "Up to date"

    if last_error and state == "up_to_date":
        message = f"{message} (last apply failed)"

    return UpdateStatus(
        app=app_name,
        state=state,
        channel=channel,
        running_version=running.version,
        running_commit=running_commit,
        running_short_commit=running_short,
        latest_version=latest_version,
        latest_commit=target_commit,
        latest_short_commit=short_latest,
        local_commit=local_commit,
        branch=branch,
        ahead=ahead,
        behind=behind,
        dirty=dirty,
        commit_summary=commit_summary,
        apply_url=apply_url,
        download_url=download_url,
        can_apply=can_apply,
        updating=updating,
        message=message,
        error=last_error,
        checked_at=checked_at,
        update_url=update_url,
    )


class UpdateClient:
    """Polls an update manifest URL and triggers out-of-process updates."""

    def __init__(
        self,
        app_name: str,
        running_build: BuildInfo,
        *,
        update_url: str = "",
        poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
        timeout_seconds: float = 5.0,
    ) -> None:
        self.app_name = app_name
        self.running_build = running_build
        self.update_url = update_url.strip()
        self.poll_interval_seconds = max(0.0, float(poll_interval_seconds))
        self.timeout_seconds = max(0.5, float(timeout_seconds))

        initial_state = "checking" if self.update_url else "disabled"
        initial_msg = (
            "Checking for updates..." if self.update_url else "Update checks disabled"
        )
        self._status = UpdateStatus(
            app=app_name,
            state=initial_state,
            running_version=running_build.version,
            running_commit=running_build.commit,
            running_short_commit=running_build.short_commit,
            branch=running_build.branch,
            message=initial_msg,
            update_url=self.update_url,
        )
        self._lock = threading.Lock()
        self._listeners: list[Callable[[UpdateStatus], None]] = []
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    @classmethod
    def from_env(
        cls,
        app_name: str,
        *,
        repo_dir: Path | None = None,
        build_info_path: Path | None = None,
        version: str = "",
        env_prefix: str | None = None,
        default_dev_server_url: str = DEFAULT_DEV_SERVER_URL,
        default_poll_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    ) -> "UpdateClient":
        """Construct an UpdateClient using standard SivKit env var precedence.

        Precedence for update URL:
          1. ``<ENV_PREFIX>_UPDATE_URL`` (and ``<APP_SLUG>_UPDATE_URL``)
          2. ``SIVKIT_UPDATE_URL`` (supports ``{app}`` placeholder)
          3. ``SIVKIT_DEV_SERVER_URL`` -> ``<base>/updates/<app>/latest.json``
          4. ``_build_info.json`` ``update_url`` if present
          5. Default ``http://127.0.0.1:4199/updates/<app>/latest.json`` when
             running from a git checkout or local dev build.
        Set any URL env var to ``off``/``none``/``0`` to disable polling.
        """
        running = detect_running_build(
            repo_dir=repo_dir,
            build_info_path=build_info_path,
            version=version,
        )
        slug_prefix = app_name.upper().replace("-", "_")
        prefixes: list[str] = []
        if env_prefix:
            prefixes.append(env_prefix.upper().replace("-", "_"))
        if slug_prefix not in prefixes:
            prefixes.append(slug_prefix)

        raw_url: str | None = None
        for pref in prefixes:
            val = os.environ.get(f"{pref}_UPDATE_URL")
            if val is not None and val.strip():
                raw_url = val.strip()
                break
        if raw_url is None:
            val = os.environ.get("SIVKIT_UPDATE_URL")
            if val is not None and val.strip():
                raw_url = val.strip().replace("{app}", app_name)

        resolved_url = ""
        if raw_url is not None:
            if raw_url.lower() not in _DISABLED_VALUES:
                resolved_url = raw_url
        else:
            dev_base = os.environ.get("SIVKIT_DEV_SERVER_URL", "").strip()
            if dev_base:
                if dev_base.lower() not in _DISABLED_VALUES:
                    resolved_url = f"{dev_base.rstrip('/')}/updates/{app_name}/latest.json"
            elif running.update_url:
                resolved_url = running.update_url
            elif running.source == "git" and default_dev_server_url:
                resolved_url = (
                    f"{default_dev_server_url.rstrip('/')}/updates/{app_name}/latest.json"
                )

        poll_sec = default_poll_seconds
        for pref in (*prefixes, "SIVKIT"):
            raw_poll = os.environ.get(f"{pref}_UPDATE_POLL_SEC")
            if raw_poll is not None and raw_poll.strip():
                try:
                    poll_sec = float(raw_poll.strip())
                    break
                except ValueError:
                    pass

        return cls(
            app_name,
            running,
            update_url=resolved_url,
            poll_interval_seconds=poll_sec,
        )

    @property
    def status(self) -> UpdateStatus:
        with self._lock:
            return self._status

    def add_listener(self, callback: Callable[[UpdateStatus], None]) -> Callable[[], None]:
        with self._lock:
            self._listeners.append(callback)

        def _remove() -> None:
            with self._lock:
                try:
                    self._listeners.remove(callback)
                except ValueError:
                    pass

        return _remove

    def _set_status(self, new_status: UpdateStatus) -> UpdateStatus:
        with self._lock:
            changed = new_status != self._status
            self._status = new_status
            listeners = list(self._listeners)
        if changed:
            for cb in listeners:
                try:
                    cb(new_status)
                except Exception:
                    log.exception("UpdateClient listener failed")
        return new_status

    def check_now(self, *, refresh: bool = False) -> UpdateStatus:
        """Fetch manifest synchronously and update cached status."""
        if not self.update_url:
            return self.status

        url = (
            _with_query_param(self.update_url, "refresh", "1")
            if refresh and _is_loopback_url(self.update_url)
            else self.update_url
        )
        req = urllib.request.Request(
            url,
            headers={"Accept": "application/json", "User-Agent": f"sivkit-updater/{self.app_name}"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
                raw = resp.read().decode("utf-8")
            manifest = json.loads(raw)
            if not isinstance(manifest, dict):
                raise ValueError("Update manifest is not a JSON object")
            new_status = evaluate_manifest(
                self.app_name,
                self.running_build,
                manifest,
                update_url=self.update_url,
            )
            return self._set_status(new_status)
        except urllib.error.URLError as exc:
            if _is_loopback_url(self.update_url):
                return self._set_status(
                    UpdateStatus(
                        app=self.app_name,
                        state="offline",
                        running_version=self.running_build.version,
                        running_commit=self.running_build.commit,
                        running_short_commit=self.running_build.short_commit,
                        branch=self.running_build.branch,
                        message="Dev update server offline",
                        checked_at=_now_iso(),
                        update_url=self.update_url,
                    )
                )
            return self._set_status(
                UpdateStatus(
                    app=self.app_name,
                    state="error",
                    running_version=self.running_build.version,
                    running_commit=self.running_build.commit,
                    running_short_commit=self.running_build.short_commit,
                    branch=self.running_build.branch,
                    message="Update check failed",
                    error=str(exc),
                    checked_at=_now_iso(),
                    update_url=self.update_url,
                )
            )
        except Exception as exc:  # noqa: BLE001
            return self._set_status(
                UpdateStatus(
                    app=self.app_name,
                    state="error",
                    running_version=self.running_build.version,
                    running_commit=self.running_build.commit,
                    running_short_commit=self.running_build.short_commit,
                    branch=self.running_build.branch,
                    message="Update check failed",
                    error=str(exc),
                    checked_at=_now_iso(),
                    update_url=self.update_url,
                )
            )

    def apply_update(self, *, allow_dirty: bool = False) -> dict[str, Any]:
        """Trigger out-of-process apply via the manifest's apply_url."""
        cur = self.status
        if cur.apply_url:
            body = json.dumps({"allow_dirty": allow_dirty}).encode("utf-8")
            req = urllib.request.Request(
                cur.apply_url,
                data=body,
                headers={"Content-Type": "application/json", "Accept": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=max(self.timeout_seconds, 10.0)) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                self._set_status(
                    UpdateStatus(
                        **{
                            **cur.to_dict(),
                            "state": "updating",
                            "updating": True,
                            "can_apply": False,
                            "message": str(payload.get("message") or "Applying update..."),
                            "error": "",
                            "checked_at": _now_iso(),
                        }
                    )
                )
                return payload
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    raw_err = exc.read().decode("utf-8", errors="replace")
                    parsed = json.loads(raw_err)
                    detail = str(parsed.get("error") or parsed.get("detail") or raw_err)
                except Exception:
                    detail = str(exc)
                return {"ok": False, "error": detail, "status_code": exc.code}
            except Exception as exc:  # noqa: BLE001
                return {"ok": False, "error": str(exc)}

        if cur.download_url:
            return {
                "ok": False,
                "action": "download",
                "download_url": cur.download_url,
                "message": "Open release download URL to install update.",
            }

        return {"ok": False, "error": "No apply_url or download_url available"}

    async def async_check_now(self, *, refresh: bool = False) -> UpdateStatus:
        return await asyncio.to_thread(self.check_now, refresh=refresh)

    async def async_apply_update(self, *, allow_dirty: bool = False) -> dict[str, Any]:
        return await asyncio.to_thread(self.apply_update, allow_dirty=allow_dirty)

    def start_polling(self) -> None:
        """Start daemon background thread polling at poll_interval_seconds."""
        if not self.update_url or self.poll_interval_seconds <= 0:
            return
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()

        def _loop() -> None:
            while not self._stop_event.is_set():
                try:
                    self.check_now(refresh=False)
                except Exception:
                    log.exception("UpdateClient background poll failed")
                self._stop_event.wait(self.poll_interval_seconds)

        self._thread = threading.Thread(
            target=_loop,
            name=f"sivkit-updater-{self.app_name}",
            daemon=True,
        )
        self._thread.start()

    def stop_polling(self) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=1.0)
            self._thread = None
