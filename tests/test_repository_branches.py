"""Workflow tests for SivKit Repository multi-branch fork, reset safety, and write rollback."""

from __future__ import annotations

from pathlib import Path

import pytest

from sivkit.libs.model import Entity, entity_type
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.repository import Repository
from sivkit.storage.sqlite_vcs_adapter import SqliteVcsAdapter


@entity_type
class _BranchNote(Entity):
    text: str = ""


def _insert_delta(entity: Entity) -> Delta:
    d = Delta()
    d.add_change(Change.create(entity))
    return d


def test_sqlite_multibranch_fork_reset_reopen_and_write_failure_rollback(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "vcs.db"
    adapter = SqliteVcsAdapter(db_path)
    repo = Repository.create(adapter, branch_name="main")

    # 1. Commit two steps on main
    n1 = _BranchNote(id="n1", text="step 1")
    n2 = _BranchNote(id="n2", text="step 2")
    c1 = repo.commit(_insert_delta(n1), message="step 1")
    c2 = repo.commit(_insert_delta(n2), message="step 2")

    # 2. Fork privileged branch from c2 and advance it with an interleaved review note
    repo.create_branch("privileged/step2", from_commit_id=c2.id)
    repo.checkout("privileged/step2")
    n_priv = _BranchNote(id="n_priv", text="privileged correction")
    c_priv = repo.commit(_insert_delta(n_priv), message="privileged rollout")
    priv_hash = repo.hash_tree.root_hash()

    # 3. Switch back to main and reset past the fork point (back to c1)
    repo.checkout("main")
    repo.reset(-1)
    main_hash_after_reset = repo.hash_tree.root_hash()
    assert main_hash_after_reset == c1.snapshot_hash
    assert len(list(repo.head_store.find())) == 1

    # 4. Simulate a failing adapter write on commit and verify rollback + clean next parent
    orig_apply = adapter.apply_update

    def _fail_once(update):
        raise RuntimeError("simulated disk error")

    adapter.apply_update = _fail_once  # type: ignore[assignment]
    with pytest.raises(RuntimeError, match="simulated disk error"):
        repo.commit(
            _insert_delta(_BranchNote(id="n_bad", text="should rollback")),
            message="fail",
        )
    adapter.apply_update = orig_apply  # type: ignore[assignment]

    # Store and parent pointer must be completely unchanged after failed write
    assert repo.hash_tree.root_hash() == c1.snapshot_hash
    c3 = repo.commit(
        _insert_delta(_BranchNote(id="n3", text="clean recovery")), message="recovery"
    )
    assert c3.parent_id == c1.id
    main_final_hash = repo.hash_tree.root_hash()
    repo.close()

    # 5. Reopen fresh from SQLite and verify BOTH branches survived with exact hashes
    reopened_main = Repository.open(SqliteVcsAdapter(db_path), branch_name="main")
    assert reopened_main.hash_tree.root_hash() == main_final_hash
    assert {e.id for e in reopened_main.head_store.find()} == {"n1", "n3"}

    reopened_main.checkout("privileged/step2")
    assert reopened_main.hash_tree.root_hash() == priv_hash
    assert {e.id for e in reopened_main.head_store.find()} == {"n1", "n2", "n_priv"}
    reopened_main.close()
