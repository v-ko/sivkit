import { Change } from "../../model/Change";
import { Delta } from "../../model/Delta";
import { IrrationalStorageOperation } from "./BaseStore";
import { InMemoryStore } from "./InMemoryStore";
import { Origin } from "./Origin";
import { indexConfigs, DummyPage, DummyNote } from "sivkit/storage/test-utils";

describe("InMemoryStore", () => {
    let store = new InMemoryStore(indexConfigs);

    beforeEach(() => {
        store = new InMemoryStore(indexConfigs);
    });

    test("Entity CRUD operations", () => {
        let entity = new DummyPage({
            id: "123",
            parent_id: '',
            name: "Test Page",
        })

        // Test insert
        let changeCreate = store.insertOne(entity);
        expect(changeCreate.isCreate()).toBe(true);
        expect(store.findOne({ id: entity.id })).toEqual(entity);

        let all_entities = [...store.find()];
        expect(all_entities.length).toBe(1);

        // Test update
        entity.name = "456";
        let changeUpdate = store.updateOne(entity);
        expect(changeUpdate.reverseComponent).toEqual({ name: "Test Page" });
        expect(changeUpdate.forwardComponent).toEqual({ name: "456" });
        expect((store.findOne({ id: entity.id }) as DummyPage).name).toBe("456");
        expect([...store.find()].length).toBe(1);

        // Test delete
        let changeDelete = store.removeOne(entity);
        expect(changeDelete.isDelete()).toBe(true);
        expect([...store.find()].length).toBe(0);
    });

    // Test find by id, parent-id, type and prop
    // Add a page and a note to the store and test the find method
    test("Find by id, parent-id, type and prop", () => {
        let page = new DummyPage({
            id: "123",
            parent_id: '',
            name: "Test Page",
        })
        let note = new DummyNote({
            id: "456",
            testProp: "Test Note",
            parent_id: "123"
        });

        store.insertOne(page);
        store.insertOne(note);

        // Test find by id
        let foundPage = store.findOne({ id: "123" });
        expect(foundPage).toEqual(page);

        // Test find by parent-id
        let foundNote = store.findOne({ parentId: "123" });
        expect(foundNote).toEqual(note);

        // Test find by type
        let foundPage2 = store.findOne({ type: DummyPage });
        expect(foundPage2).toEqual(page);

        let foundNote2 = store.findOne({ type: DummyNote });
        expect(foundNote2).toEqual(note);

        // Test find by prop
        let foundNote3 = store.findOne({ testProp: "Test Note" });
        expect(foundNote3).toEqual(note);
    });

    // Test delta operations
    // Add a page, add a couple of notes, update the second note, remove the
    // first note. Then infer the delta from the changes, reverse it and
    // infer that the repo is empty
    test("Delta operations", () => {
        let page = new DummyPage({
            id: "123",
            parent_id: '',
            name: "Test Page",
        })
        let note1 = new DummyNote({
            id: "456",
            testProp: "Test Note 1",
            parent_id: "123"
        });
        let note2 = new DummyNote({
            id: "789",
            testProp: "Test Note 2",
            parent_id: "123"
        });

        let changes = [
            store.insertOne(page),
            store.insertOne(note1),
            store.insertOne(note2),
        ]

        note2.testProp = "Updated Note 2";

        let changeDelete = store.removeOne(note1);
        changes.push(changeDelete);

        let changeUpdate = store.updateOne(note2);
        changes.push(changeUpdate);
        expect([...store.find()]).toEqual([page, note2]);

        const delta = Delta.fromChanges(changes);
        store.applyDelta(delta.reversed());

        let all_entities = [...store.find()];
        expect(all_entities.length).toBe(0);
    });

    test("Store copies on insert and update — external mutation is isolated", () => {
        let page = new DummyPage({ id: "copy-test", parent_id: '', name: "Original" });
        store.insertOne(page);

        // Mutating original doesn't affect store
        page._data.name = "Mutated";
        let stored = store.findOne({ id: "copy-test" }) as DummyPage;
        expect(stored._data.name).toBe("Original");
        expect(stored).not.toBe(page);

        // updateOne detects the diff and fires the callbacks
        const deltas: Delta[] = [];
        store.addOnChangesCallback((d: Delta) => deltas.push(d));
        let change = store.updateOne(page);
        expect(change.isEmpty()).toBe(false);
        expect(deltas.length).toBe(1);
        expect((store.findOne({ id: "copy-test" }) as DummyPage)._data.name).toBe("Mutated");

        page.name = "Changed after update";
        expect((store.findOne({ id: "copy-test" }) as DummyPage).name).toBe("Mutated");
        stored = store.findOne({ id: "copy-test" }) as DummyPage;
        stored.name = "Changed after find";
        expect((store.findOne({ id: "copy-test" }) as DummyPage).name).toBe("Mutated");
        expect(deltas.length).toBe(1);
    });

    test("applyDelta is atomic when a change fails", () => {
        const kept = new DummyPage({ id: "keep", parent_id: '', name: "Original" });
        store.insertOne(kept);
        const deltas: Delta[] = [];
        store.addOnChangesCallback((d: Delta) => deltas.push(d));

        // The last change deletes a missing entity, after a create and an update
        const renamed = new DummyPage({ id: "keep", parent_id: '', name: "Changed" });
        const delta = Delta.fromChanges([
            Change.create(new DummyPage({ id: "new", parent_id: '', name: "New" })),
            Change.update(kept, renamed),
            Change.delete(new DummyPage({ id: "missing", parent_id: '', name: "" })),
        ]);
        expect(() => store.applyDelta(delta)).toThrow(IrrationalStorageOperation);

        // The earlier changes are undone and no listener saw them
        expect(store.findOne({ id: "new" })).toBeUndefined();
        expect((store.findOne({ id: "keep" }) as DummyPage).name).toBe("Original");
        expect(deltas).toEqual([]);

        // A skipped irrational operation is not a failure: the rest applies
        store.applyDelta(delta, undefined, true);
        expect(store.findOne({ id: "new" })).toBeDefined();
        expect((store.findOne({ id: "keep" }) as DummyPage).name).toBe("Changed");

        // Rollback preserves the exact Origin reference when a later listener throws
        const peerOrigin = new Origin("peer");
        const seen: Array<{ delta: Delta; origin?: Origin }> = [];
        const observer = (d: Delta, o?: Origin) => seen.push({ delta: d, origin: o });
        const boom = () => { throw new Error("boom"); };
        store.addOnChangesCallback(observer);
        store.addOnChangesCallback(boom);
        try {
            expect(() => store.applyDelta(
                Delta.fromChanges([Change.create(new DummyPage({ id: "rb", parent_id: '', name: "RB" }))]),
                peerOrigin,
            )).toThrow("boom");
        } finally {
            store.removeOnChangesCallback(boom);
            store.removeOnChangesCallback(observer);
        }
        expect(seen.map(s => s.origin)).toEqual([peerOrigin, peerOrigin]);
        expect(seen[0].origin).toBe(peerOrigin);
        expect(seen[1].origin).toBe(peerOrigin);
        expect(store.findOne({ id: "rb" })).toBeUndefined();
    });
});
