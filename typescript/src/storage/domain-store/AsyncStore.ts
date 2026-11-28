import { Delta } from "../../model/Delta";
import { Entity, EntityData } from "../../model/Entity";
import { SearchFilter, SerializedStoreData } from "./BaseStore";
import { InMemoryStore } from "./InMemoryStore";
import { Origin } from "./Origin";

/**
 * Asynchronous store interface for persistence- or network-backed stores
 * (e.g. Repository's head store). Reads and writes return Promises so
 * implementations can gate writes on remote acceptance or I/O without
 * forcing synchronous UI/action stores to become async.
 */
export interface AsyncStore {
    /** Optional runtime identity token for remote-backed stores (suppresses echo). */
    readonly origin?: Origin;
    find(filter?: SearchFilter): Promise<Entity<EntityData>[]>;
    findOne(filter: SearchFilter): Promise<Entity<EntityData> | undefined>;
    data(): Promise<SerializedStoreData>;
    applyDelta(
        delta: Delta,
        origin?: Origin,
        skipIrrationalOperations?: boolean,
    ): Promise<Delta>;
}

/** Local-only AsyncStore adapter wrapping a synchronous InMemoryStore. */
export class InMemoryAsyncStore implements AsyncStore {
    constructor(public readonly inner: InMemoryStore = new InMemoryStore()) {}

    async find(filter?: SearchFilter): Promise<Entity<EntityData>[]> {
        return Array.from(this.inner.find(filter));
    }

    async findOne(filter: SearchFilter): Promise<Entity<EntityData> | undefined> {
        return this.inner.findOne(filter);
    }

    async data(): Promise<SerializedStoreData> {
        return this.inner.data();
    }

    async applyDelta(
        delta: Delta,
        origin?: Origin,
        skipIrrationalOperations: boolean = false,
    ): Promise<Delta> {
        return this.inner.applyDelta(delta, origin, skipIrrationalOperations);
    }
}
