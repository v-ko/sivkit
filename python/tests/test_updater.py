"""Focused tests for sivkit.updater (provenance, client, and dev_server)."""

from __future__ import annotations

import json
import subprocess
import threading
import time
from pathlib import Path

from sivkit.updater import (
    BuildInfo,
    UpdateClient,
    detect_running_build,
    read_git_head,
    write_build_info,
)
from sivkit.updater.client import evaluate_manifest
from sivkit.updater.dev_server import (
    DevAppConfig,
    DevServerConfig,
    DevUpdateRegistry,
    load_dev_server_config,
    make_http_server,
)


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def _init_repo_with_remote(tmp_path: Path) -> tuple[Path, Path]:
    bare = tmp_path / "origin.git"
    bare.mkdir()
    _git(bare, "init", "--bare", "-b", "prototype")

    local = tmp_path / "app"
    local.mkdir()
    _git(local, "init", "-b", "prototype")
    _git(local, "config", "user.email", "dev@example.com")
    _git(local, "config", "user.name", "Dev")
    _git(local, "remote", "add", "origin", str(bare))

    (local / "pyproject.toml").write_text('[project]\nname = "demo"\nversion = "0.2.0"\n', encoding="utf-8")
    _git(local, "add", ".")
    _git(local, "commit", "-m", "initial commit")
    _git(local, "push", "-u", "origin", "prototype")
    return local, bare


def test_provenance_git_and_build_info(tmp_path: Path) -> None:
    local, _ = _init_repo_with_remote(tmp_path)
    head_sha = _git(local, "rev-parse", "HEAD")

    sha, branch = read_git_head(local)
    assert sha == head_sha
    assert branch == "prototype"

    git_build = detect_running_build(repo_dir=local, version="0.2.0")
    assert git_build.source == "git"
    assert git_build.commit == head_sha
    assert git_build.short_commit == head_sha[:7]
    assert git_build.branch == "prototype"

    info_path = tmp_path / "_build_info.json"
    write_build_info(
        info_path,
        version="0.2.0",
        commit="abcdef1234567890",
        branch="prototype",
        update_url="http://127.0.0.1:4199/updates/demo/latest.json",
    )
    frozen = detect_running_build(repo_dir=local, build_info_path=info_path, version="0.1.0")
    assert frozen.source == "build-info"
    assert frozen.commit == "abcdef1234567890"
    assert frozen.version == "0.2.0"
    assert frozen.update_url == "http://127.0.0.1:4199/updates/demo/latest.json"


def test_evaluate_manifest_states() -> None:
    running = BuildInfo(version="0.1.0", commit="aaaaaaa111", short_commit="aaaaaaa", branch="prototype", source="git")

    up = evaluate_manifest(
        "demo",
        running,
        {"commit": "aaaaaaa111", "local_commit": "aaaaaaa111", "behind": 0, "dirty": False, "apply_url": "http://127.0.0.1:4199/updates/demo/apply"},
    )
    assert up.state == "up_to_date"
    assert not up.can_apply

    behind = evaluate_manifest(
        "demo",
        running,
        {"commit": "bbbbbbb222", "local_commit": "aaaaaaa111", "behind": 2, "dirty": False, "apply_url": "http://127.0.0.1:4199/updates/demo/apply"},
    )
    assert behind.state == "update_available"
    assert behind.can_apply

    dirty = evaluate_manifest(
        "demo",
        running,
        {"commit": "bbbbbbb222", "local_commit": "aaaaaaa111", "behind": 2, "dirty": True, "apply_url": "http://127.0.0.1:4199/updates/demo/apply"},
    )
    assert dirty.state == "dirty"
    assert not dirty.can_apply

    restart = evaluate_manifest(
        "demo",
        running,
        {"commit": "bbbbbbb222", "local_commit": "bbbbbbb222", "behind": 0, "dirty": False, "apply_url": "http://127.0.0.1:4199/updates/demo/apply"},
    )
    assert restart.state == "restart_required"
    assert restart.can_apply


def test_dev_server_and_client_end_to_end(tmp_path: Path) -> None:
    local, bare = _init_repo_with_remote(tmp_path)
    initial_sha = _git(local, "rev-parse", "HEAD")

    # Push a new commit from a second clone to simulate remote ahead
    pusher = tmp_path / "pusher"
    _git(tmp_path, "clone", str(bare), str(pusher))
    _git(pusher, "config", "user.email", "dev@example.com")
    _git(pusher, "config", "user.name", "Dev")
    (pusher / "CHANGELOG.md").write_text("new feature\n", encoding="utf-8")
    _git(pusher, "add", ".")
    _git(pusher, "commit", "-m", "feat: add changelog")
    _git(pusher, "push", "origin", "prototype")
    remote_sha = _git(pusher, "rev-parse", "HEAD")

    deploy_script = tmp_path / "deploy.sh"
    deploy_script.write_text("#!/usr/bin/env bash\nset -e\ngit pull --ff-only\n", encoding="utf-8")
    deploy_script.chmod(0o755)

    cfg_path = tmp_path / "dev-apps.toml"
    cfg_path.write_text(
        f"""
[server]
host = "127.0.0.1"
port = 0
fetch_interval_seconds = 0
state_dir = "{(tmp_path / 'state').as_posix()}"

[apps.demo]
repo_path = "{local.as_posix()}"
branch = "prototype"
version_file = "pyproject.toml"
deploy_cmd = ["bash", "{deploy_script.as_posix()}"]
""",
        encoding="utf-8",
    )
    cfg = load_dev_server_config(cfg_path)
    registry = DevUpdateRegistry(cfg)
    server = make_http_server(registry, host="127.0.0.1", port=0)
    port = server.server_address[1]
    registry.base_url = f"http://127.0.0.1:{port}"
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    try:
        running = BuildInfo(
            version="0.2.0",
            commit=initial_sha,
            short_commit=initial_sha[:7],
            branch="prototype",
            source="git",
        )
        client = UpdateClient(
            "demo",
            running,
            update_url=f"http://127.0.0.1:{port}/updates/demo/latest.json",
        )

        # Force fetch sees remote commit
        st = client.check_now(refresh=True)
        assert st.state == "update_available"
        assert st.behind == 1
        assert st.latest_commit == remote_sha
        assert st.commit_summary == "feat: add changelog"
        assert st.can_apply

        # Dirty working tree blocks apply
        (local / "dirty.txt").write_text("uncommitted", encoding="utf-8")
        st_dirty = client.check_now()
        assert st_dirty.state == "dirty"
        resp_dirty = client.apply_update()
        assert resp_dirty.get("ok") is False
        assert resp_dirty.get("status_code") == 409
        (local / "dirty.txt").unlink()

        # Clean tree allows apply -> pulls remote commit -> client sees restart_required
        st_clean = client.check_now()
        assert st_clean.state == "update_available"
        resp = client.apply_update()
        assert resp.get("ok") is True

        # Wait briefly for background deploy thread to finish
        deadline = time.time() + 5.0
        final_st = client.status
        while time.time() < deadline:
            final_st = client.check_now()
            if not final_st.updating and final_st.behind == 0:
                break
            time.sleep(0.1)

        assert final_st.behind == 0
        assert final_st.local_commit == remote_sha
        assert final_st.state == "restart_required"
        assert (tmp_path / "state" / "demo.deployed-sha").read_text(encoding="utf-8").strip() == remote_sha
    finally:
        server.shutdown()
        server.server_close()


def test_from_env_precedence_and_disable(tmp_path: Path, monkeypatch) -> None:
    local, _ = _init_repo_with_remote(tmp_path)

    monkeypatch.setenv("DEMO_UPDATE_URL", "off")
    c_off = UpdateClient.from_env("demo", repo_dir=local, env_prefix="DEMO")
    assert c_off.status.state == "disabled"
    assert c_off.update_url == ""

    monkeypatch.delenv("DEMO_UPDATE_URL")
    monkeypatch.setenv("SIVKIT_UPDATE_URL", "https://example.com/{app}/latest.json")
    monkeypatch.setenv("SIVKIT_UPDATE_POLL_SEC", "45")
    c_custom = UpdateClient.from_env("demo", repo_dir=local, env_prefix="DEMO")
    assert c_custom.update_url == "https://example.com/demo/latest.json"
    assert c_custom.poll_interval_seconds == 45.0


def test_dev_server_passes_deploy_env_and_extra_args(tmp_path: Path, monkeypatch) -> None:
    local, _ = _init_repo_with_remote(tmp_path)
    out_file = tmp_path / "captured.txt"
    deploy_script = tmp_path / "deploy.sh"
    deploy_script.write_text(
        f'#!/usr/bin/env bash\nprintf "MODE=%s ARGS=%s\\n" "$MY_MODE" "$*" > "{out_file.as_posix()}"\n',
        encoding="utf-8",
    )
    deploy_script.chmod(0o755)

    cfg_path = tmp_path / "dev-apps.toml"
    cfg_path.write_text(
        f"""
[server]
host = "127.0.0.1"
port = 0
fetch_interval_seconds = 0
state_dir = "{(tmp_path / 'state').as_posix()}"

[apps.demo-app]
repo_path = "{local.as_posix()}"
branch = "prototype"
deploy_cmd = ["bash", "{deploy_script.as_posix()}"]
deploy_env = {{ MY_MODE = "direct" }}
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("DEMO_APP_DEPLOY_ARGS", "--fast --skip-web")
    cfg = load_dev_server_config(cfg_path)
    registry = DevUpdateRegistry(cfg)
    code, payload = registry.start_apply("demo-app")
    assert code == 202
    assert payload["ok"] is True

    deadline = time.time() + 5.0
    while time.time() < deadline and not out_file.is_file():
        time.sleep(0.05)
    assert out_file.read_text(encoding="utf-8").strip() == "MODE=direct ARGS=--fast --skip-web"
