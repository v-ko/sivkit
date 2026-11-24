import { getSchemaVersion } from "../../model/Entity";
import { Commit, CommitData } from "../version-control/Commit";
import { CommitGraph, CommitGraphData } from "../version-control/CommitGraph";
import {
    CorruptVcsStoreError,
    InternalRepoUpdate,
    SCHEMA_VERSION_HEADER,
    SCHEMA_VERSION_MISMATCH_HTTP_STATUS,
    SchemaMismatchPolicy,
    SchemaVersionMismatchError,
    VcsAdapter,
    VcsConflictError,
} from "./VcsAdapter";
import { buildRestApiAuthHeaders, RestApiAuthConfig } from "../rest-api/Auth";

const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

export class RestApiVcsAdapter implements VcsAdapter {
    private _pathPrefix: string;
    private _localBranchName: string;
    private _baseUrl: string;
    private _auth: RestApiAuthConfig;
    private _onSchemaMismatch: SchemaMismatchPolicy;
    private _timeoutMs: number;

    constructor(
        pathPrefix: string,
        localBranchName: string,
        baseUrl: string,
        auth: RestApiAuthConfig,
        onSchemaMismatch: SchemaMismatchPolicy = "reject",
        timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
    ) {
        this._pathPrefix = pathPrefix;
        this._localBranchName = localBranchName;
        this._baseUrl = baseUrl;
        this._auth = auth;
        this._onSchemaMismatch = onSchemaMismatch;
        this._timeoutMs = timeoutMs;
    }

    get localBranchName(): string {
        return this._localBranchName;
    }

    private _headers(): Record<string, string> {
        return {
            ...(buildRestApiAuthHeaders(this._auth) as Record<string, string>),
            "Content-Type": "application/json",
            [SCHEMA_VERSION_HEADER]: String(getSchemaVersion()),
        };
    }

    private _url(path: string, params?: URLSearchParams): string {
        const prefix = this._pathPrefix.replace(/\/+$/, "");
        const suffix = path.replace(/^\/+/, "");
        const normalizedPrefix = prefix.startsWith("/") ? prefix : `/${prefix}`;
        const url = new URL(`${this._baseUrl}${normalizedPrefix}/${suffix}`);
        if (params) {
            url.search = params.toString();
        }
        return url.toString();
    }

    private async _request<T>(
        method: "GET" | "POST",
        path: string,
        body?: unknown,
        params?: URLSearchParams,
    ): Promise<T> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this._timeoutMs);
        const url = this._url(path, params);
        try {
            const response = await fetch(url, {
                method,
                headers: this._headers(),
                cache: "no-store",
                signal: controller.signal,
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            if (response.ok) {
                return (await response.json()) as T;
            }
            const rawText = await response.text();
            const message = `${response.status} ${rawText}`;
            if (response.status === SCHEMA_VERSION_MISMATCH_HTTP_STATUS) {
                let remoteVersion = -1;
                try {
                    const parsed = JSON.parse(rawText) as {
                        local_version?: number;
                        remote_version?: number;
                        detail?: { local_version?: number; remote_version?: number };
                    };
                    const info = parsed.detail ?? parsed;
                    remoteVersion = info.local_version ?? info.remote_version ?? -1;
                } catch {
                    // Fall back to unknown remote version
                }
                if (this._onSchemaMismatch === "buffer") {
                    throw new Error(
                        "Communication-boundary unknown-field buffering is not implemented yet",
                    );
                }
                throw new SchemaVersionMismatchError(
                    getSchemaVersion(),
                    remoteVersion,
                    message,
                );
            }
            if (response.status === 422) {
                try {
                    const parsed = JSON.parse(rawText) as {
                        detail?: { code?: string; message?: string };
                    };
                    if (parsed.detail?.code === "history_unreadable") {
                        throw new CorruptVcsStoreError(
                            `History database is unreadable: ${parsed.detail.message ?? message}`,
                        );
                    }
                } catch (err) {
                    if (err instanceof CorruptVcsStoreError) throw err;
                }
            }
            if (response.status === 409) {
                throw new VcsConflictError(message);
            }
            throw new Error(message);
        } finally {
            clearTimeout(timeout);
        }
    }

    async getCommitGraph(): Promise<CommitGraph> {
        const params = new URLSearchParams();
        params.set("branch", this._localBranchName);
        const commitGraphData = await this._request<CommitGraphData>(
            "GET",
            "commit-graph",
            undefined,
            params,
        );
        return CommitGraph.fromData(commitGraphData);
    }

    async getCommits(ids: string[]): Promise<Commit[]> {
        if (!ids || ids.length === 0) {
            return [];
        }
        const commitDataList = await this._request<CommitData[]>(
            "POST",
            "commits/batch",
            { branch: this._localBranchName, ids },
        );
        const commitDataById = new Map(commitDataList.map((c) => [c.id, c]));

        return ids.map((id) => {
            const commitData = commitDataById.get(id);
            if (!commitData) {
                throw new Error(`Commit ${id} not found on REST API backend`);
            }
            return new Commit(commitData);
        });
    }

    async appendCommits(commits: Commit[]): Promise<string> {
        const result = await this._request<{ head_id: string }>("POST", "commits", {
            commits: commits.map((c) => c.data()),
        });
        return result.head_id;
    }

    async applyUpdateWithExpectedHead(
        update: InternalRepoUpdate,
        expectedHeadId: string,
    ): Promise<string> {
        const result = await this._request<{ head_id: string }>("POST", "update", {
            update: {
                added_commits: update.addedCommits.map((c) => c.data()),
                removed_commits: update.removedCommits.map((c) => c.data()),
                updated_commits: update.updatedCommits.map((c) => c.data()),
                added_branches: update.addedBranches,
                updated_branches: update.updatedBranches,
                removed_branches: update.removedBranches,
            },
            expected_head: expectedHeadId,
        });
        return result.head_id;
    }

    async applyUpdate(update: InternalRepoUpdate): Promise<void> {
        const hasChanges = update.addedCommits.length > 0
            || update.updatedCommits.length > 0
            || update.removedCommits.length > 0
            || update.addedBranches.length > 0
            || update.updatedBranches.length > 0
            || update.removedBranches.length > 0;

        if (!hasChanges) {
            return;
        }
        const graph = await this.getCommitGraph();
        const expectedHead = graph.branch(this._localBranchName)?.head_commit_id ?? "";
        await this.applyUpdateWithExpectedHead(update, expectedHead);
    }

    async postAction<T = unknown>(path: string, body?: unknown): Promise<T> {
        return this._request<T>("POST", path, body);
    }

    close(): void {
        // Nothing to release for HTTP adapter.
    }

    async eraseStorage(): Promise<void> {
        // Remote adapter does not own persistent storage.
    }
}
