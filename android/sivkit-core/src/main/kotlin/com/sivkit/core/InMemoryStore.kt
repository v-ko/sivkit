package com.sivkit.core

/**
 * Schema-agnostic in-memory entity store keyed by entity `id`.
 * Preserves unknown fields, distinguishes explicit `null` from absent keys,
 * rejects duplicate inserts, and applies multi-entity deltas atomically.
 */
class InMemoryStore {
    private val entities = LinkedHashMap<String, MutableMap<String, Any?>>()

    fun clear() {
        entities.clear()
    }

    @Suppress("UNCHECKED_CAST")
    fun insertOne(entityData: Map<String, Any?>) {
        val id = entityData["id"] as? String
            ?: throw IllegalArgumentException("Entity missing string 'id'")
        if (id.isEmpty()) throw IllegalArgumentException("Entity 'id' must not be empty")
        if (entities.containsKey(id)) {
            throw IllegalStateException("Entity with id '$id' already exists")
        }
        entities[id] = JsonCodec.deepCopy(entityData) as MutableMap<String, Any?>
    }

    fun loadData(items: Iterable<Map<String, Any?>>) {
        val staged = LinkedHashMap<String, MutableMap<String, Any?>>()
        for (item in items) {
            val id = item["id"] as? String
                ?: throw IllegalArgumentException("Entity missing string 'id'")
            if (id.isEmpty()) throw IllegalArgumentException("Entity 'id' must not be empty")
            if (entities.containsKey(id) || staged.containsKey(id)) {
                throw IllegalStateException("Duplicate entity id '$id'")
            }
            @Suppress("UNCHECKED_CAST")
            staged[id] = JsonCodec.deepCopy(item) as MutableMap<String, Any?>
        }
        entities.putAll(staged)
    }

    /** Atomically replace the entire store contents with `items`. */
    fun replaceAll(items: Iterable<Map<String, Any?>>) {
        val staged = LinkedHashMap<String, MutableMap<String, Any?>>()
        for (item in items) {
            val id = item["id"] as? String
                ?: throw IllegalArgumentException("Entity missing string 'id'")
            if (id.isEmpty()) throw IllegalArgumentException("Entity 'id' must not be empty")
            if (staged.containsKey(id)) {
                throw IllegalStateException("Duplicate entity id '$id' in snapshot")
            }
            @Suppress("UNCHECKED_CAST")
            staged[id] = JsonCodec.deepCopy(item) as MutableMap<String, Any?>
        }
        entities.clear()
        entities.putAll(staged)
    }

    fun findOne(id: String): Map<String, Any?>? {
        val found = entities[id] ?: return null
        @Suppress("UNCHECKED_CAST")
        return JsonCodec.deepCopy(found) as Map<String, Any?>
    }

    fun findAll(): List<Map<String, Any?>> {
        val out = ArrayList<Map<String, Any?>>(entities.size)
        for (e in entities.values) {
            @Suppress("UNCHECKED_CAST")
            out.add(JsonCodec.deepCopy(e) as Map<String, Any?>)
        }
        return out
    }

    fun findAllSorted(): List<Map<String, Any?>> =
        findAll().sortedBy { it["id"]?.toString() ?: "" }

    /**
     * Atomically apply `delta` to the store and return the effective applied delta
     * (whose reverse components reflect the actual pre-change values in this store).
     *
     * If any entry fails validation (duplicate create, missing entity, mismatched id,
     * or unsupported custom op), no changes are committed to the store.
     */
    fun applyDelta(
        delta: Delta,
        customOpHandler: ((key: String, change: Change, staged: MutableMap<String, MutableMap<String, Any?>>) -> Unit)? = null,
    ): Delta {
        // Stage onto a working copy of affected entries so failures roll back cleanly.
        val staged = LinkedHashMap<String, MutableMap<String, Any?>?>()
        val applied = Delta()

        fun currentOf(id: String): MutableMap<String, Any?>? =
            if (staged.containsKey(id)) staged[id] else entities[id]

        for ((key, change) in delta.entriesMap()) {
            if (key != change.entityId) {
                if (customOpHandler == null) {
                    throw UnsupportedOperationException("Unsupported custom delta op '$key'")
                }
                val working = LinkedHashMap<String, MutableMap<String, Any?>>(entities.size)
                for ((eid, ent) in entities) {
                    if (!staged.containsKey(eid)) {
                        @Suppress("UNCHECKED_CAST")
                        working[eid] = JsonCodec.deepCopy(ent) as MutableMap<String, Any?>
                    }
                }
                for ((eid, ent) in staged) {
                    if (ent != null) working[eid] = ent
                }
                customOpHandler(key, change, working)
                staged.clear()
                for (eid in entities.keys) {
                    if (!working.containsKey(eid)) staged[eid] = null
                }
                for ((eid, ent) in working) staged[eid] = ent
                applied.putRaw(key, change.copy())
                continue
            }

            when (change.type()) {
                ChangeType.EMPTY -> continue

                ChangeType.CREATE -> {
                    val fwdId = change.forwardComponent["id"] as? String
                        ?: throw IllegalArgumentException("Create change for '${change.entityId}' missing string 'id'")
                    if (fwdId != change.entityId) {
                        throw IllegalArgumentException(
                            "Create change id mismatch: change='${change.entityId}' forward='$fwdId'",
                        )
                    }
                    if (currentOf(change.entityId) != null) {
                        throw IllegalStateException("Cannot create entity '${change.entityId}': already exists")
                    }
                    @Suppress("UNCHECKED_CAST")
                    val created = JsonCodec.deepCopy(change.forwardComponent) as MutableMap<String, Any?>
                    staged[change.entityId] = created
                    applied.putRaw(change.entityId, Change.create(created))
                }

                ChangeType.DELETE -> {
                    val existing = currentOf(change.entityId)
                        ?: throw NoSuchElementException("Cannot delete missing entity '${change.entityId}'")
                    staged[change.entityId] = null
                    applied.putRaw(change.entityId, Change.delete(existing))
                }

                ChangeType.UPDATE -> {
                    val existing = currentOf(change.entityId)
                        ?: throw NoSuchElementException("Cannot update missing entity '${change.entityId}'")
                    if (change.forwardComponent.containsKey("id") && change.forwardComponent["id"] != change.entityId) {
                        throw IllegalArgumentException("Update change cannot alter entity id '${change.entityId}'")
                    }
                    val updated = Delta.applyComponents(
                        existing,
                        change.reverseComponent,
                        change.forwardComponent,
                    )
                    if (updated["id"] != change.entityId) {
                        throw IllegalArgumentException("Update change removed or altered entity id '${change.entityId}'")
                    }
                    val actualChange = Change.update(existing, updated)
                    staged[change.entityId] = updated
                    if (!actualChange.isEmpty()) {
                        applied.putRaw(change.entityId, actualChange)
                    }
                }
            }
        }

        // Commit staged mutations atomically.
        for ((id, next) in staged) {
            if (next == null) {
                entities.remove(id)
            } else {
                entities[id] = next
            }
        }
        return applied
    }
}
