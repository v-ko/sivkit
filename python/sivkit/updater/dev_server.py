"""Lightweight local pseudo-release HTTP server for SivKit dev updates.

Serves unified ``/updates/<app>/latest.json`` manifests backed by local git
checkouts (with throttled background ``git fetch``) and executes per-repo
deploy scripts out-of-process on ``POST /updates/<app>/apply``.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import shlex
import subprocess
import threading
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from sivkit.updater.provenance import read_pyproject_version

try:
    import tomllib  # Python 3.11+
except ModuleNotFoundError:  # pragma: no cover
    tomllib = None  # type: ignore[assignment]

log = logging.getLogger(__name__)

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 4199
DEFAULT_FETCH_INTERVAL_SECONDS = 120.0
DEFAULT_CONFIG_PATH = Path.home() / ".config" / "sivkit" / "dev-apps.toml"
DEFAULT_STATE_DIR = Path.home() / ".local" / "state" / "sivkit-dev-server"
_ALLOWED_HOSTS = {"127.0.0.1", "localhost", "[::1]"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_loopback_host_header(raw_host: str) -> bool:
    host = (raw_host or "").strip().lower()
    if not host:
        return True
    if host.startswith("["):
        end = host.find("]")
        if end == -1:
            return False
        hostname = host[: end + 1]
        rest = host[end + 1 :]
        if rest and (not rest.startswith(":") or not rest[1:].isdigit()):
            return False
        return hostname in _ALLOWED_HOSTS
    hostname, sep, port = host.partition(":")
    if sep and not port.isdigit():
        return False
    return hostname in _ALLOWED_HOSTS


@dataclass(frozen=True)
class DevAppConfig:
    name: str
    repo_path: Path
    branch: str = ""
    version_file: str = ""
    deploy_cmd: tuple[str, ...] = ()
    deploy_env: dict[str, str] = field(default_factory=dict)
    fetch_interval_seconds: float | None = None


@dataclass(frozen=True)
class DevServerConfig:
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    fetch_interval_seconds: float = DEFAULT_FETCH_INTERVAL_SECONDS
    state_dir: Path = DEFAULT_STATE_DIR
    apps: dict[str, DevAppConfig] = field(default_factory=dict)


def _parse_cmd(raw: Any) -> tuple[str, ...]:
    if not raw:
        return ()
    if isinstance(raw, str):
        return tuple(shlex.split(raw))
    if isinstance(raw, (list, tuple)):
        return tuple(str(x) for x in raw if str(x))
    raise ValueError(f"Invalid deploy_cmd: {raw!r}")


def load_dev_server_config(config_path: Path) -> DevServerConfig:
    """Load TOML or JSON config describing tracked local apps."""
    if not config_path.is_file():
        raise FileNotFoundError(f"Config file not found: {config_path}")

    raw_bytes = config_path.read_bytes()
    if config_path.suffix.lower() == ".json":
        data = json.loads(raw_bytes.decode("utf-8"))
    else:
        if tomllib is None:
            raise RuntimeError(
                "tomllib is unavailable (Python 3.11+ required for TOML configs; use .json instead)"
            )
        data = tomllib.loads(raw_bytes.decode("utf-8"))

    server_tbl = data.get("server") or {}
    host = str(server_tbl.get("host") or DEFAULT_HOST)
    port = int(server_tbl.get("port") or DEFAULT_PORT)
    default_fetch = float(
        server_tbl.get("fetch_interval_seconds", DEFAULT_FETCH_INTERVAL_SECONDS)
    )
    state_dir = Path(
        os.path.expanduser(str(server_tbl.get("state_dir") or DEFAULT_STATE_DIR))
    )

    apps: dict[str, DevAppConfig] = {}
    for app_name, cfg in (data.get("apps") or {}).items():
        if not isinstance(cfg, dict):
            continue
        repo_raw = str(cfg.get("repo_path") or "").strip()
        if not repo_raw:
            raise ValueError(f"App {app_name!r} is missing repo_path")
        repo_path = Path(os.path.expanduser(repo_raw)).resolve()
        fetch_override = (
            float(cfg["fetch_interval_seconds"])
            if "fetch_interval_seconds" in cfg and cfg["fetch_interval_seconds"] is not None
            else None
        )
        raw_env = cfg.get("deploy_env") or {}
        deploy_env = (
            {str(k): str(v) for k, v in raw_env.items()}
            if isinstance(raw_env, dict)
            else {}
        )
        apps[app_name] = DevAppConfig(
            name=app_name,
            repo_path=repo_path,
            branch=str(cfg.get("branch") or "").strip(),
            version_file=str(cfg.get("version_file") or "").strip(),
            deploy_cmd=_parse_cmd(cfg.get("deploy_cmd")),
            deploy_env=deploy_env,
            fetch_interval_seconds=fetch_override,
        )

    return DevServerConfig(
        host=host,
        port=port,
        fetch_interval_seconds=default_fetch,
        state_dir=state_dir,
        apps=apps,
    )


def _run_git(repo_path: Path, *args: str, timeout: float = 15.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(repo_path), *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def inspect_git_repo(repo_path: Path, configured_branch: str = "") -> dict[str, Any]:
    """Read local and tracking git status for a repo without mutating it."""
    if not repo_path.is_dir():
        return {"error": f"Repository path not found: {repo_path}"}

    head_proc = _run_git(repo_path, "rev-parse", "HEAD")
    if head_proc.returncode != 0:
        return {"error": (head_proc.stderr or head_proc.stdout).strip() or "git rev-parse failed"}
    local_commit = head_proc.stdout.strip()

    branch_proc = _run_git(repo_path, "symbolic-ref", "--short", "HEAD")
    branch = branch_proc.stdout.strip() if branch_proc.returncode == 0 else configured_branch

    upstream_ref = ""
    if configured_branch:
        cand = f"origin/{configured_branch}"
        chk = _run_git(repo_path, "rev-parse", "--verify", "--quiet", cand)
        if chk.returncode == 0:
            upstream_ref = cand
    if not upstream_ref:
        up_proc = _run_git(repo_path, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
        if up_proc.returncode == 0:
            upstream_ref = up_proc.stdout.strip()

    remote_commit = local_commit
    ahead = 0
    behind = 0
    if upstream_ref:
        rem_proc = _run_git(repo_path, "rev-parse", upstream_ref)
        if rem_proc.returncode == 0:
            remote_commit = rem_proc.stdout.strip()
        cnt_proc = _run_git(repo_path, "rev-list", "--left-right", "--count", f"HEAD...{upstream_ref}")
        if cnt_proc.returncode == 0:
            parts = cnt_proc.stdout.strip().split()
            if len(parts) == 2:
                try:
                    ahead, behind = int(parts[0]), int(parts[1])
                except ValueError:
                    pass

    status_proc = _run_git(repo_path, "status", "--porcelain")
    dirty = bool(status_proc.returncode == 0 and status_proc.stdout.strip())

    target_commit = remote_commit if behind > 0 else local_commit
    log_proc = _run_git(repo_path, "log", "-1", "--format=%s%n%cI", target_commit)
    commit_summary = ""
    published_at = ""
    if log_proc.returncode == 0:
        lines = log_proc.stdout.splitlines()
        if lines:
            commit_summary = lines[0].strip()
        if len(lines) > 1:
            published_at = lines[1].strip()

    return {
        "branch": branch,
        "upstream": upstream_ref,
        "local_commit": local_commit,
        "remote_commit": remote_commit,
        "commit": target_commit,
        "short_commit": target_commit[:7] if target_commit else "",
        "ahead": ahead,
        "behind": behind,
        "dirty": dirty,
        "commit_summary": commit_summary,
        "published_at": published_at,
    }


@dataclass
class _AppJobState:
    last_fetch_monotonic: float = 0.0
    fetching: bool = False
    updating: bool = False
    last_error: str = ""
    last_output: str = ""
    last_applied_at: str = ""
    lock: threading.Lock = field(default_factory=threading.Lock)


class DevUpdateRegistry:
    """Manages tracked dev apps, throttled git fetches, and out-of-process applies."""

    def __init__(self, config: DevServerConfig, *, base_url: str = "") -> None:
        self.config = config
        self.base_url = (
            base_url.rstrip("/")
            if base_url
            else f"http://{config.host}:{config.port}"
        )
        self._states: dict[str, _AppJobState] = {
            name: _AppJobState() for name in config.apps
        }
        self._config_lock = threading.Lock()

    def list_app_names(self) -> list[str]:
        return sorted(self.config.apps.keys())

    def _get_app(self, app_name: str) -> tuple[DevAppConfig, _AppJobState] | None:
        app = self.config.apps.get(app_name)
        if app is None:
            return None
        return app, self._states[app_name]

    def _fetch_sync(self, app: DevAppConfig, state: _AppJobState) -> bool:
        with state.lock:
            if state.fetching:
                return False
            state.fetching = True
        try:
            proc = _run_git(app.repo_path, "fetch", "--quiet", timeout=30.0)
            with state.lock:
                state.last_fetch_monotonic = time.monotonic()
            if proc.returncode != 0:
                log.warning(
                    "git fetch failed for %s: %s",
                    app.name,
                    (proc.stderr or proc.stdout).strip(),
                )
                return False
            return True
        except Exception as exc:  # noqa: BLE001
            log.warning("git fetch error for %s: %s", app.name, exc)
            return False
        finally:
            with state.lock:
                state.fetching = False

    def _maybe_trigger_background_fetch(self, app: DevAppConfig, state: _AppJobState) -> None:
        interval = (
            app.fetch_interval_seconds
            if app.fetch_interval_seconds is not None
            else self.config.fetch_interval_seconds
        )
        if interval <= 0:
            return
        now = time.monotonic()
        with state.lock:
            if state.fetching or (now - state.last_fetch_monotonic) < interval:
                return
            state.last_fetch_monotonic = now
        threading.Thread(
            target=self._fetch_sync,
            args=(app, state),
            name=f"sivkit-fetch-{app.name}",
            daemon=True,
        ).start()

    def _read_version(self, app: DevAppConfig) -> str:
        if app.version_file:
            return read_pyproject_version(app.repo_path / app.version_file)
        for rel in ("pyproject.toml", "server/pyproject.toml", "python/pyproject.toml"):
            ver = read_pyproject_version(app.repo_path / rel)
            if ver:
                return ver
        return ""

    def _deployed_sha_path(self, app_name: str) -> Path:
        return self.config.state_dir / f"{app_name}.deployed-sha"

    def _read_deployed_sha(self, app_name: str) -> str:
        p = self._deployed_sha_path(app_name)
        if p.is_file():
            try:
                return p.read_text(encoding="utf-8").strip()
            except OSError:
                pass
        return ""

    def _write_deployed_sha(self, app_name: str, sha: str) -> None:
        if not sha:
            return
        p = self._deployed_sha_path(app_name)
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(sha + "\n", encoding="utf-8")
        except OSError as exc:
            log.warning("Could not write deployed SHA for %s: %s", app_name, exc)

    def get_manifest(
        self,
        app_name: str,
        *,
        refresh: bool = False,
        request_base_url: str = "",
    ) -> dict[str, Any] | None:
        found = self._get_app(app_name)
        if found is None:
            return None
        app, state = found

        if refresh:
            self._fetch_sync(app, state)
        else:
            self._maybe_trigger_background_fetch(app, state)

        git_info = inspect_git_repo(app.repo_path, app.branch)
        base = (request_base_url or self.base_url).rstrip("/")
        with state.lock:
            updating = state.updating
            last_error = state.last_error
            last_applied_at = state.last_applied_at

        if "error" in git_info:
            return {
                "schema_version": 1,
                "app": app.name,
                "channel": "dev-git",
                "version": self._read_version(app),
                "commit": "",
                "short_commit": "",
                "branch": app.branch,
                "local_commit": "",
                "remote_commit": "",
                "ahead": 0,
                "behind": 0,
                "dirty": False,
                "commit_summary": "",
                "published_at": "",
                "deployed_commit": self._read_deployed_sha(app.name),
                "apply_url": f"{base}/updates/{app.name}/apply" if app.deploy_cmd else "",
                "download_url": None,
                "sha256": None,
                "updating": updating,
                "last_error": git_info["error"],
                "last_applied_at": last_applied_at,
                "checked_at": _now_iso(),
            }

        return {
            "schema_version": 1,
            "app": app.name,
            "channel": "dev-git",
            "version": self._read_version(app),
            "commit": git_info["commit"],
            "short_commit": git_info["short_commit"],
            "branch": git_info["branch"],
            "upstream": git_info["upstream"],
            "local_commit": git_info["local_commit"],
            "remote_commit": git_info["remote_commit"],
            "ahead": git_info["ahead"],
            "behind": git_info["behind"],
            "dirty": git_info["dirty"],
            "commit_summary": git_info["commit_summary"],
            "published_at": git_info["published_at"],
            "deployed_commit": self._read_deployed_sha(app.name),
            "apply_url": f"{base}/updates/{app.name}/apply" if app.deploy_cmd else "",
            "download_url": None,
            "sha256": None,
            "updating": updating,
            "last_error": last_error,
            "last_applied_at": last_applied_at,
            "checked_at": _now_iso(),
        }

    def start_apply(
        self,
        app_name: str,
        *,
        allow_dirty: bool = False,
    ) -> tuple[int, dict[str, Any]]:
        found = self._get_app(app_name)
        if found is None:
            return HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown app {app_name!r}"}
        app, state = found

        if not app.deploy_cmd:
            return HTTPStatus.BAD_REQUEST, {
                "ok": False,
                "error": f"App {app_name!r} has no deploy_cmd configured",
            }

        git_info = inspect_git_repo(app.repo_path, app.branch)
        if "error" in git_info:
            return HTTPStatus.BAD_REQUEST, {"ok": False, "error": git_info["error"]}

        if git_info["dirty"] and git_info["behind"] > 0 and not allow_dirty:
            return HTTPStatus.CONFLICT, {
                "ok": False,
                "error": (
                    f"{app_name} has uncommitted local changes and is {git_info['behind']} "
                    "commit(s) behind remote. Commit or stash before updating."
                ),
            }

        with state.lock:
            if state.updating:
                return HTTPStatus.CONFLICT, {
                    "ok": False,
                    "error": f"Update already in progress for {app_name}",
                }
            state.updating = True
            state.last_error = ""

        def _worker() -> None:
            env = os.environ.copy()
            for k, v in app.deploy_env.items():
                env[k] = v
            env["SIVKIT_DEPLOY_APP"] = app.name
            env["SIVKIT_DEPLOY_REPO"] = str(app.repo_path)
            env["SIVKIT_DEPLOY_STATE_DIR"] = str(self.config.state_dir)
            if allow_dirty:
                env["SIVKIT_DEPLOY_ALLOW_DIRTY"] = "1"
            slug = app.name.upper().replace("-", "_")
            extra_args: list[str] = []
            for var_name in ("SIVKIT_DEPLOY_ARGS", f"{slug}_DEPLOY_ARGS"):
                raw_extra = env.get(var_name, "").strip()
                if raw_extra:
                    extra_args.extend(shlex.split(raw_extra))
            cmd = [*app.deploy_cmd, *extra_args]
            try:
                proc = subprocess.run(
                    cmd,
                    cwd=str(app.repo_path),
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=900,
                    check=False,
                )
                combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
                tail = "\n".join(combined.splitlines()[-40:])
                if proc.returncode != 0:
                    err = tail or f"deploy_cmd exited with code {proc.returncode}"
                    log.error("Deploy failed for %s: %s", app.name, err)
                    with state.lock:
                        state.last_error = err
                        state.last_output = tail
                else:
                    post = inspect_git_repo(app.repo_path, app.branch)
                    self._write_deployed_sha(app.name, str(post.get("local_commit") or ""))
                    with state.lock:
                        state.last_error = ""
                        state.last_output = tail
                        state.last_applied_at = _now_iso()
                    log.info("Deploy succeeded for %s", app.name)
            except Exception as exc:  # noqa: BLE001
                log.exception("Deploy worker crashed for %s", app.name)
                with state.lock:
                    state.last_error = str(exc)
            finally:
                with state.lock:
                    state.updating = False

        threading.Thread(
            target=_worker,
            name=f"sivkit-apply-{app.name}",
            daemon=True,
        ).start()

        return HTTPStatus.ACCEPTED, {
            "ok": True,
            "started": True,
            "app": app.name,
            "message": f"Applying update for {app.name}...",
        }


def make_http_server(
    registry: DevUpdateRegistry,
    *,
    host: str | None = None,
    port: int | None = None,
) -> ThreadingHTTPServer:
    """Create a loopback ThreadingHTTPServer serving the DevUpdateRegistry."""
    bind_host = host if host is not None else registry.config.host
    bind_port = port if port is not None else registry.config.port

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            log.debug("%s - " + fmt, self.address_string(), *args)

        def _check_host(self) -> bool:
            if not _is_loopback_host_header(self.headers.get("Host", "")):
                self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Forbidden host"})
                return False
            return True

        def _send_json(self, status: int, payload: Any) -> None:
            body = json.dumps(payload, indent=2).encode("utf-8")
            self.send_response(int(status))
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _request_base_url(self) -> str:
            host_hdr = (self.headers.get("Host") or "").strip()
            if host_hdr:
                return f"http://{host_hdr}"
            return registry.base_url

        def do_OPTIONS(self) -> None:  # noqa: N802
            if not self._check_host():
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if not self._check_host():
                return
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path.rstrip("/") or "/"
            qs = urllib.parse.parse_qs(parsed.query)
            refresh = qs.get("refresh", ["0"])[0] in ("1", "true", "yes")
            base_url = self._request_base_url()

            if path == "/health":
                self._send_json(
                    HTTPStatus.OK,
                    {"ok": True, "service": "sivkit-dev-server", "apps": registry.list_app_names()},
                )
                return

            if path == "/updates":
                apps_out = {
                    name: registry.get_manifest(
                        name, refresh=refresh, request_base_url=base_url
                    )
                    for name in registry.list_app_names()
                }
                self._send_json(HTTPStatus.OK, {"ok": True, "apps": apps_out})
                return

            parts = [p for p in path.split("/") if p]
            if len(parts) == 3 and parts[0] == "updates" and parts[2] == "latest.json":
                manifest = registry.get_manifest(
                    parts[1], refresh=refresh, request_base_url=base_url
                )
                if manifest is None:
                    self._send_json(
                        HTTPStatus.NOT_FOUND,
                        {"ok": False, "error": f"Unknown app {parts[1]!r}"},
                    )
                    return
                self._send_json(HTTPStatus.OK, manifest)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self._check_host():
                return
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path.rstrip("/") or "/"
            parts = [p for p in path.split("/") if p]

            length = int(self.headers.get("Content-Length") or "0")
            body_data: dict[str, Any] = {}
            if length > 0:
                try:
                    raw = self.rfile.read(min(length, 65536)).decode("utf-8")
                    loaded = json.loads(raw) if raw.strip() else {}
                    if isinstance(loaded, dict):
                        body_data = loaded
                except ValueError:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "Invalid JSON body"},
                    )
                    return

            if len(parts) == 3 and parts[0] == "updates" and parts[2] == "fetch":
                manifest = registry.get_manifest(
                    parts[1], refresh=True, request_base_url=self._request_base_url()
                )
                if manifest is None:
                    self._send_json(
                        HTTPStatus.NOT_FOUND,
                        {"ok": False, "error": f"Unknown app {parts[1]!r}"},
                    )
                    return
                self._send_json(HTTPStatus.OK, manifest)
                return

            if len(parts) == 3 and parts[0] == "updates" and parts[2] == "apply":
                allow_dirty = bool(body_data.get("allow_dirty", False))
                code, resp = registry.start_apply(parts[1], allow_dirty=allow_dirty)
                self._send_json(code, resp)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})

    return ThreadingHTTPServer((bind_host, bind_port), _Handler)


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="sivkit-dev-server",
        description="Local pseudo-release update server for SivKit apps",
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=Path(
            os.path.expanduser(
                os.environ.get("SIVKIT_DEV_APPS_CONFIG", str(DEFAULT_CONFIG_PATH))
            )
        ),
        help=f"Path to dev-apps TOML/JSON config (default: {DEFAULT_CONFIG_PATH})",
    )
    parser.add_argument("--host", default=None, help="Bind host override")
    parser.add_argument("--port", type=int, default=None, help="Bind port override")
    args = parser.parse_args()

    logging.basicConfig(level=os.environ.get("LOGLEVEL", "INFO"))
    cfg = load_dev_server_config(args.config)
    host = args.host or cfg.host
    port = args.port or cfg.port
    registry = DevUpdateRegistry(cfg, base_url=f"http://{host}:{port}")
    server = make_http_server(registry, host=host, port=port)
    log.info(
        "sivkit-dev-server listening on http://%s:%d (apps: %s)",
        host,
        port,
        ", ".join(registry.list_app_names()) or "none",
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
