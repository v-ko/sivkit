/**
 * Strict replay of one history branch and its repair by forward healing.
 *
 * History is best effort, but every stored delta must stay strictly replayable:
 * each change must find the state that its old values describe. Healing replays
 * from the root and fixes each fault at the commit where it occurs. It discards a
 * commit that repeats the state, or adds a History repair before the commit that
 * sets the state its old values describe. The user approves the proposed actions,
 * and a fix is written only if a rerun proposes the same actions.
 */
import { Change } from "../../model/Change";
import { Delta, DeltaData } from "../../model/Delta";
import { Entity, EntityData, SerializedEntityData, dumpToDict, loadFromDict, transformedEntity } from "../../model/Entity";
import { canonicalJson } from "../../util/canonicalJson";
import { createId } from "../../util/base";
import { InMemoryStore } from "../domain-store/InMemoryStore";
import { BranchMetadata, InternalRepoUpdate, VcsAdapter } from "../repository/VcsAdapter";
import { Commit } from "./Commit";
import { CommitGraph } from "./CommitGraph";
import { HashTree, buildHashTree, updateHashTree } from "./HashTree";

export const HISTORY_BATCH_SIZE = 200;

/** The engine only reads history. The caller writes the fix. */
export type HistoryReader = Pick<VcsAdapter, "getCommitGraph" | "getCommits">;

export class HistoryIntegrityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "HistoryIntegrityError";
    }
}

export class HistoryRunAbortedError extends Error {
    constructor() {
        super("History run stopped");
        this.name = "HistoryRunAbortedError";
    }
}

export interface HistoryRunOptions {
    /** Stops the run at the next batch boundary with `HistoryRunAbortedError`. */
    signal?: AbortSignal;
    /** Called after each batch with the count of processed commits. */
    onProgress?: (done: number, total: number) => void;
    /** A commit graph that the caller already read. */
    graph?: CommitGraph;
}

export type HistoryProblemItem =
    | { type: "replay_error"; commit_id: string; message: string }
    | { type: "hash_mismatch"; commit_ids: string[]; message: string };

export type HealingAction =
    | { type: "relink"; commit_id: string }
    | { type: "discard"; commit_id: string; timestamp: number; message: string; delta: DeltaData }
    | { type: "patch"; commit_id: string; delta: DeltaData; snapshot_hash: string }
    | { type: "rehash"; commit_id: string; snapshot_hash: string };

/**
 * Commit IDs from the oldest reachable commit to the head.
 *
 * The walk stops at a missing or repeated parent. Replay then reports the
 * first commit's parent link as broken.
 */
export function historyChain(graph: CommitGraph, branch: string): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    let current = graph.branch(branch)?.head_commit_id ?? null;
    while (current && !seen.has(current)) {
        const commit = graph.commit(current);
        if (!commit) break;
        seen.add(current);
        ids.push(current);
        current = commit.parentId;
    }
    return ids.reverse();
}

function checkAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new HistoryRunAbortedError();
}

/** Read commits in batches. Yields a macrotask between batches so other work can run. */
async function* readCommits(adapter: HistoryReader, ids: string[], signal?: AbortSignal): AsyncGenerator<Commit> {
    for (let start = 0; start < ids.length; start += HISTORY_BATCH_SIZE) {
        checkAborted(signal);
        if (start > 0) await new Promise(resolve => setTimeout(resolve, 0));
        const batch = ids.slice(start, start + HISTORY_BATCH_SIZE);
        const commits = await adapter.getCommits(batch);
        // Some adapters skip missing commits instead of throwing.
        if (commits.length !== batch.length) throw new Error(`${batch.length - commits.length} history commits cannot be read`);
        for (const commit of commits) yield commit;
    }
}

function reportProgress(options: HistoryRunOptions, done: number, total: number) {
    if (done % HISTORY_BATCH_SIZE === 0 || done === total) options.onProgress?.(done, total);
}

function sameEntity(a: Entity<EntityData>, b: Entity<EntityData>): boolean {
    return canonicalJson(dumpToDict(a)) === canonicalJson(dumpToDict(b));
}

/** Throw if the state does not hold the values that `change` replaces. */
function verifyReverseMatchesState(store: InMemoryStore, change: Change) {
    const entity = store.findOne({ id: change.entityId });
    if (!entity || !(change.isUpdate() || change.isDelete())) return;  // The store itself rejects a missing or an existing entity.
    // Compare exact canonical entity data (schema-on-write: no silent default filling or key dropping).
    const expected = change.isDelete()
        ? loadFromDict(change.reverseComponent as SerializedEntityData)
        : transformedEntity(entity, change.reversed());
    if (!sameEntity(expected, entity)) {
        throw new Error(`the old values of ${change.entityId} do not match the state`);
    }
}

/** Apply strictly. On failure the store is unchanged. */
function applyStrict(store: InMemoryStore, delta: Delta): Delta {
    // A delta holds one change per entity, so the checks do not depend on each other.
    for (const change of delta.changes()) verifyReverseMatchesState(store, change);
    return store.applyDelta(delta);
}

/** Apply strictly and update `tree`. On failure the store is unchanged, but `tree` can be stale. */
async function step(store: InMemoryStore, tree: HashTree, delta: Delta) {
    const applied = applyStrict(store, delta);
    try {
        await updateHashTree(tree, store, applied);
    } catch (error) {
        applyStrict(store, applied.reversed());
        throw error;
    }
}

function replayError(commit: Commit, index: number, reason: unknown): string {
    const text = reason instanceof Error ? reason.message : String(reason);
    return `Commit ${commit.id} (index ${index}) cannot be replayed: ${text}`;
}

function parentError(commit: Commit): string {
    return `its parent '${commit.parentId}' does not precede it in history`;
}

/**
 * Result of a strict replay.
 *
 * `store` and `tree` hold the state after the last good commit. If `error` is
 * set, replay stopped at index `appliedCommitsCount`.
 */
export interface HistoryReplay {
    store: InMemoryStore;
    tree: HashTree;
    total: number;
    headId: string;
    appliedCommitsCount: number;
    error: string | null;
    /** Commit ID to the computed hash, for stored hashes that differ. */
    mismatches: Map<string, string>;
}

/** Replay a branch strictly from an empty store and compare stored hashes. */
export async function replayHistory(
    adapter: HistoryReader, branch: string, options: HistoryRunOptions = {},
): Promise<HistoryReplay> {
    const ids = historyChain(options.graph ?? await adapter.getCommitGraph(), branch);
    const store = new InMemoryStore();
    const result: HistoryReplay = {
        store, tree: await buildHashTree(store), total: ids.length, headId: ids.at(-1) ?? '',
        appliedCommitsCount: 0, error: null, mismatches: new Map(),
    };
    let parent = '';
    let index = 0;
    for await (const commit of readCommits(adapter, ids, options.signal)) {
        try {
            if (commit.parentId !== parent) throw new Error(parentError(commit));
            await step(store, result.tree, new Delta(commit.deltaData ?? {}));
        } catch (error) {
            result.error = replayError(commit, index, error);
            return result;
        }
        const computed = result.tree.rootHash();
        if (commit.snapshotHash !== computed) result.mismatches.set(commit.id, computed);
        result.appliedCommitsCount = ++index;
        parent = commit.id;
        reportProgress(options, index, ids.length);
    }
    return result;
}

/** Field-level changes from entities `oldEntities` to `newEntities`. */
export function stateDelta(oldEntities: Iterable<Entity<EntityData>>, newEntities: Iterable<Entity<EntityData>>): Delta {
    // A Delete > Create merge keeps only the changed fields.
    const delta = Delta.fromChanges(Array.from(oldEntities, entity => Change.delete(entity)));
    delta.mergeWithPriority(Delta.fromEntities(newEntities));
    return delta;
}

/** Whether the state already holds what `delta` leads to. */
function repeatsState(store: InMemoryStore, delta: Delta): boolean {
    for (const change of delta.changes()) {
        if (change.isEmpty()) continue;
        const entity = store.findOne({ id: change.entityId });
        if (change.isDelete()) {
            if (entity) return false;
            continue;
        }
        if (!entity) return false;
        const target = change.isCreate()
            ? loadFromDict(change.forwardComponent as SerializedEntityData)
            : transformedEntity(entity, change);
        if (!sameEntity(target, entity)) return false;
    }
    return true;
}

/**
 * The state before `ids[0]`, made by undoing `ids` from `head`.
 *
 * Best effort: an undo change that does not apply is skipped.
 */
async function backwardState(
    adapter: HistoryReader, ids: string[], head: Entity<EntityData>[], signal?: AbortSignal,
): Promise<InMemoryStore> {
    const store = new InMemoryStore();
    store.loadData(head.map(entity => entity.copy()));
    for await (const commit of readCommits(adapter, [...ids].reverse(), signal)) {
        for (const change of new Delta(commit.deltaData ?? {}).reversed().changes()) {
            try {
                store.applyDelta(Delta.fromChanges([change]));
            } catch {
                // Skipped on purpose.
            }
        }
    }
    return store;
}

/**
 * State changes that lead to the state that the old values of `delta` describe.
 *
 * An updated entity that the state lacks comes from the `backward` state.
 */
async function repairDelta(
    store: InMemoryStore, delta: Delta, backward: () => Promise<InMemoryStore>,
): Promise<Delta> {
    const oldEntities: Entity<EntityData>[] = [];
    const newEntities: Entity<EntityData>[] = [];
    for (const change of delta.changes()) {
        if (change.isEmpty()) continue;
        const entity = store.findOne({ id: change.entityId });
        let target: Entity<EntityData> | undefined;
        if (change.isDelete()) {
            target = loadFromDict(change.reverseComponent as SerializedEntityData);
        } else if (change.isUpdate()) {
            const base = entity ?? (await backward()).findOne({ id: change.entityId });
            if (base) target = transformedEntity(base, change.reversed());
        }
        if (entity) oldEntities.push(entity);
        if (target) newEntities.push(target);
    }
    return stateDelta(oldEntities, newEntities);
}

export interface HistoryHealing {
    total: number;
    problems: HistoryProblemItem[];
    /** JSON actions that make history strictly replayable. */
    actions: HealingAction[];
}

function replayProblem(commit: Commit, message: string): HistoryProblemItem {
    return { type: "replay_error", commit_id: commit.id, message };
}

/**
 * Replay strictly from the root and fix each fault at its commit.
 *
 * A failing commit that repeats the state is discarded. Otherwise a patch
 * before it sets the state that its old values describe. Entities that the
 * delta does not hold come from undoing later commits from `head`. Stored
 * hashes that differ from the healed replay are updated.
 */
export async function healHistory(
    adapter: HistoryReader, branch: string, head: Entity<EntityData>[], options: HistoryRunOptions = {},
): Promise<HistoryHealing> {
    const ids = historyChain(options.graph ?? await adapter.getCommitGraph(), branch);
    const store = new InMemoryStore();
    let tree = await buildHashTree(store);
    const result: HistoryHealing = { total: ids.length, problems: [], actions: [] };
    const mismatches: string[] = [];
    let index = 0;
    for await (const commit of readCommits(adapter, ids, options.signal)) {
        // The chain follows parent links, so only the first commit can break here.
        if (commit.parentId !== (index ? ids[index - 1] : '')) {
            result.problems.push(replayProblem(commit, replayError(commit, index, parentError(commit))));
            result.actions.push({ type: "relink", commit_id: commit.id });
        }
        const delta = new Delta(commit.deltaData ?? {});
        let discarded = false;
        try {
            await step(store, tree, delta);
        } catch (error) {
            tree = await buildHashTree(store);
            result.problems.push(replayProblem(commit, replayError(commit, index, error)));
            discarded = repeatsState(store, delta);
            if (discarded) {
                result.actions.push({
                    type: "discard", commit_id: commit.id,
                    timestamp: commit.timestamp, message: commit.message, delta: commit.deltaData ?? {},
                });
            } else {
                let backward: Promise<InMemoryStore> | null = null;
                const laterIds = ids.slice(index);
                const patch = await repairDelta(store, delta, () =>
                    backward ??= backwardState(adapter, laterIds, head, options.signal));
                let patchHash: string;
                try {
                    await step(store, tree, patch);
                    patchHash = tree.rootHash();
                    await step(store, tree, delta);
                } catch (retryError) {
                    const text = retryError instanceof Error ? retryError.message : String(retryError);
                    throw new HistoryIntegrityError(`No fix found for commit ${commit.id}: ${text}`);
                }
                result.actions.push({ type: "patch", commit_id: commit.id, delta: patch.data, snapshot_hash: patchHash });
            }
        }
        if (!discarded) {
            const computed = tree.rootHash();
            if (commit.snapshotHash !== computed) {
                mismatches.push(commit.id);
                result.actions.push({ type: "rehash", commit_id: commit.id, snapshot_hash: computed });
            }
        }
        reportProgress(options, ++index, ids.length);
    }
    if (mismatches.length) {
        result.problems.push({
            type: "hash_mismatch", commit_ids: mismatches,
            message: `${mismatches.length} commits store a hash that differs from replay`,
        });
    }
    return result;
}

/** A short text for the user about what the actions change. */
export function describeHealing(actions: HealingAction[]): string {
    const parts: string[] = [];
    for (const action of actions) {
        if (action.type === "relink") {
            parts.push(`Make ${action.commit_id} the first commit.`);
        } else if (action.type === "discard") {
            parts.push(`Discard ${action.commit_id}, which repeats the state before it.`);
        } else if (action.type === "patch") {
            parts.push(`Add a History repair before ${action.commit_id} that changes ${Object.keys(action.delta).length} entities.`);
        }
    }
    const rehashed = actions.filter(action => action.type === "rehash").length;
    if (rehashed) parts.push(`Update ${rehashed} stored hashes.`);
    if (actions.some(action => action.type === "patch")) {
        parts.push("A History repair stands for changes that history did not record. Their time and order are lost.");
    }
    return parts.join(" ");
}

/**
 * Heal again and return the repository update, if the approved actions still hold.
 *
 * The actions are not trusted: they must match the rerun exactly.
 */
export async function buildFixUpdate(
    adapter: HistoryReader, branch: string, head: Entity<EntityData>[], approved: unknown, options: HistoryRunOptions = {},
): Promise<InternalRepoUpdate> {
    const graph = options.graph ?? await adapter.getCommitGraph();
    const ids = historyChain(graph, branch);
    const { actions } = await healHistory(adapter, branch, head, { ...options, graph });
    // Compare in JSON form, as the client sees them.
    if (!actions.length || canonicalJson(actions) !== canonicalJson(approved)) {
        throw new HistoryIntegrityError("History or the project changed after the check. Check again.");
    }
    const discarded = new Set<string>();
    const patches = new Map<string, Extract<HealingAction, { type: "patch" }>>();
    const hashes = new Map<string, string>();
    for (const action of actions) {
        if (action.type === "discard") discarded.add(action.commit_id);
        else if (action.type === "patch") patches.set(action.commit_id, action);
        else if (action.type === "rehash") hashes.set(action.commit_id, action.snapshot_hash);
    }

    const added: Commit[] = [];
    const parents = new Map<string, string>();
    let parent = '';
    for (const commitId of ids) {
        if (discarded.has(commitId)) continue;
        const stored = graph.commit(commitId)!;
        const patch = patches.get(commitId);
        if (patch) {
            const repair = new Commit({
                id: createId(), parent_id: parent, snapshot_hash: patch.snapshot_hash,
                timestamp: stored.timestamp, message: "History repair", delta_data: patch.delta,
            });
            added.push(repair);
            parent = repair.id;
        }
        if (stored.parentId !== parent) parents.set(commitId, parent);
        parent = commitId;
    }

    const updated: Commit[] = [];
    const changedIds = [...new Set([...parents.keys(), ...hashes.keys()])];
    for await (const commit of readCommits(adapter, changedIds, options.signal)) {
        updated.push(new Commit({
            ...commit.data(),
            parent_id: parents.get(commit.id) ?? commit.parentId,
            snapshot_hash: hashes.get(commit.id) ?? commit.snapshotHash,
        }));
    }
    const updatedBranches: BranchMetadata[] = parent !== ids.at(-1)
        ? [{ name: branch, head_commit_id: parent || null }]
        : [];
    return {
        addedCommits: added,
        removedCommits: [...discarded].map(id => graph.commit(id)!),
        updatedCommits: updated,
        addedBranches: [],
        updatedBranches,
        removedBranches: [],
    };
}
