import { Change } from "../../model/Change";
import { Delta } from "../../model/Delta";
import { InMemoryStore } from "../domain-store/InMemoryStore";
import { InMemoryVcsAdapter } from "../repository/InMemoryVcsAdapter";
import { DummyPage } from "../test-utils";
import { Commit } from "./Commit";
import { buildHashTree } from "./HashTree";
import { buildFixUpdate, healHistory, historyChain, replayHistory } from "./HistoryIntegrity";

async function record(project: InMemoryStore, changes: Change[], id: string, parentId: string): Promise<Commit> {
    const delta = Delta.fromChanges(changes);
    // Advance the project even if history later rejects this commit.
    project.applyDelta(delta);
    return new Commit({
        id, parent_id: parentId, snapshot_hash: (await buildHashTree(project)).rootHash(),
        timestamp: 0, message: "test", delta_data: structuredClone(delta.data),
    });
}

function renamed(page: DummyPage, name: string): DummyPage {
    const copy = page.copy();
    copy.name = name;
    return copy;
}

test("healing fixes lost edits forward and keeps recorded commits", async () => {
    const project = new InMemoryStore();
    const lose = (...changes: Change[]) => project.applyDelta(Delta.fromChanges(changes));

    // A lost update: c2 renames b to c, but history still has a.
    const a = new DummyPage({ id: "a", parent_id: "", name: "a" });
    const c1 = await record(project, [Change.create(a)], "c1", "");
    const b = renamed(a, "b");
    lose(Change.update(a, b));
    const c2 = await record(project, [Change.update(b, renamed(b, "c"))], "c2", "c1");
    // A lost create: x exists only in the project state.
    const x = new DummyPage({ id: "x", parent_id: "", name: "x" });
    lose(Change.create(x));
    const c3 = await record(project, [Change.update(x, renamed(x, "y"))], "c3", "c2");
    // A redundant commit repeats c3.
    const c4 = new Commit({ ...c3.data(), id: "c4", parent_id: "c3" });
    // A lost delete: c6 creates z again with other values.
    const z = new DummyPage({ id: "z", parent_id: "", name: "z" });
    const c5 = await record(project, [Change.create(z)], "c5", "c4");
    lose(Change.delete(z));
    const c6 = await record(project, [Change.create(renamed(z, "w"))], "c6", "c5");

    const adapter = new InMemoryVcsAdapter();
    await adapter.applyUpdate({
        addedCommits: [c1, c2, c3, c4, c5, c6], removedCommits: [], updatedCommits: [],
        addedBranches: [{ name: "main", head_commit_id: "c6" }], updatedBranches: [], removedBranches: [],
    });
    const head = [...project.find()];

    // Strict replay stops at the stale old values of c2.
    const replayed = await replayHistory(adapter, "main");
    expect(replayed.error).toMatch(/^Commit c2 \(index 1\) cannot be replayed: the old values of a/);
    expect(replayed.appliedCommitsCount).toBe(1);

    // Each fault is healed at its commit; no stored hash changes.
    const { actions } = await healHistory(adapter, "main", head);
    expect(actions.map(action => [action.type, action.commit_id])).toEqual([
        ["patch", "c2"], ["patch", "c3"], ["discard", "c4"], ["patch", "c6"],
    ]);
    // A discard shows what the removed commit held.
    expect(actions[2]).toEqual({
        type: "discard", commit_id: "c4", timestamp: 0, message: "test", delta: c4.deltaData,
    });

    // The fix applies only the actions that a rerun proposes again.
    const tampered = structuredClone(actions);
    (tampered[0] as { delta: unknown }).delta = {};
    await expect(buildFixUpdate(adapter, "main", head, tampered)).rejects.toThrow("changed after the check");

    // Repairs go just before the failing commits, and recorded commits stay.
    await adapter.applyUpdate(await buildFixUpdate(adapter, "main", head, structuredClone(actions)));
    const ids = historyChain(await adapter.getCommitGraph(), "main");
    const commits = await adapter.getCommits(ids);
    expect(commits.map(c => c.message === "test" ? c.id : c.message)).toEqual([
        "c1", "History repair", "c2", "History repair", "c3", "c5", "History repair", "c6",
    ]);
    const fixed = await replayHistory(adapter, "main");
    expect(fixed.error).toBeNull();
    expect(fixed.mismatches.size).toBe(0);
    expect(fixed.tree.rootHash()).toBe(c6.snapshotHash);
    expect((await healHistory(adapter, "main", head)).actions).toEqual([]);
});

test("replay and healing tolerate legacy commits with empty or no-op changes", async () => {
    const project = new InMemoryStore();
    const a = new DummyPage({ id: "a", parent_id: "", name: "a" });
    const b = new DummyPage({ id: "b", parent_id: "", name: "b" });
    const c1 = await record(project, [Change.create(a), Change.create(b)], "c1", "");

    // Simulate a legacy commit carrying an empty entry and a no-op update alongside a real change.
    const a2 = renamed(a, "a2");
    project.applyDelta(Delta.fromChanges([Change.update(a, a2)]));
    const c2 = new Commit({
        id: "c2",
        parent_id: "c1",
        snapshot_hash: (await buildHashTree(project)).rootHash(),
        timestamp: 0,
        message: "legacy",
        delta_data: {
            a: Change.update(a, a2).data,
            b: ["b", {}, {}],
        },
    });
    const a3 = renamed(a2, "a3");
    project.applyDelta(Delta.fromChanges([Change.update(a2, a3)]));
    const c3 = new Commit({
        id: "c3",
        parent_id: "c2",
        snapshot_hash: (await buildHashTree(project)).rootHash(),
        timestamp: 0,
        message: "noop-update",
        delta_data: {
            a: Change.update(a2, a3).data,
            b: ["b", { name: "b" }, { name: "b" }],
        },
    });

    const adapter = new InMemoryVcsAdapter();
    await adapter.applyUpdate({
        addedCommits: [c1, c2, c3], removedCommits: [], updatedCommits: [],
        addedBranches: [{ name: "main", head_commit_id: "c3" }], updatedBranches: [], removedBranches: [],
    });

    const replayed = await replayHistory(adapter, "main");
    expect(replayed.error).toBeNull();
    expect(replayed.mismatches.size).toBe(0);
    expect((await healHistory(adapter, "main", [...project.find()])).actions).toEqual([]);
});
