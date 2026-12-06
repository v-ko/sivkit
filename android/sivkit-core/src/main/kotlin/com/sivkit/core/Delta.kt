package com.sivkit.core

/**
 * Reversible multi-entity delta with field-level composition and undo algebra.
 * Mirrors Python `sivkit/storage/delta.py` and TypeScript `model/Delta.ts`.
 */
class Delta(
    private val entries: MutableMap<String, Change> = LinkedHashMap(),
) {
    fun keys(): Set<String> = entries.keys

    fun change(key: String): Change? = entries[key]

    fun changes(): Collection<Change> = entries.values

    fun entriesMap(): Map<String, Change> = entries

    fun isEmpty(): Boolean = entries.values.all { it.isEmpty() }

    fun copy(): Delta {
        val out = LinkedHashMap<String, Change>(entries.size)
        for ((k, v) in entries) out[k] = v.copy()
        return Delta(out)
    }

    fun reversed(): Delta {
        val out = LinkedHashMap<String, Change>(entries.size)
        for ((k, v) in entries) out[k] = v.reversed()
        return Delta(out)
    }

    fun putRaw(key: String, change: Change) {
        entries[key] = change
    }

    fun addChange(change: Change) {
        if (change.isEmpty()) return
        if (entries.containsKey(change.entityId)) {
            mergeChangeWithPriority(change)
        } else {
            entries[change.entityId] = change.copy()
        }
    }

    fun removeChange(entityId: String) {
        if (entries.remove(entityId) == null) {
            throw NoSuchElementException("Entity delta with key '$entityId' not found")
        }
    }

    fun mergeChangeWithPriority(change: Change) {
        val firstChange = entries[change.entityId]
        if (firstChange == null) {
            addChange(change)
            return
        }

        val firstCT = firstChange.type()
        val nextCT = change.type()
        if (nextCT == ChangeType.EMPTY) return
        if (firstCT == ChangeType.EMPTY) {
            entries[change.entityId] = change.copy()
            return
        }

        when {
            firstCT == ChangeType.UPDATE && nextCT == ChangeType.UPDATE -> {
                val firstKeys = HashSet<String>().apply {
                    addAll(firstChange.reverseComponent.keys)
                    addAll(firstChange.forwardComponent.keys)
                }
                val reverse = LinkedHashMap(firstChange.reverseComponent)
                for ((k, v) in change.reverseComponent) {
                    if (k !in firstKeys) {
                        reverse[k] = JsonCodec.deepCopy(v)
                    }
                }
                firstChange.reverseComponent = reverse
                firstChange.forwardComponent = applyComponents(
                    firstChange.forwardComponent,
                    change.reverseComponent,
                    change.forwardComponent,
                )
                if (changeReducesToNone(firstChange)) {
                    entries.remove(change.entityId)
                }
            }

            firstCT == ChangeType.CREATE && nextCT == ChangeType.UPDATE -> {
                firstChange.forwardComponent = applyComponents(
                    firstChange.forwardComponent,
                    change.reverseComponent,
                    change.forwardComponent,
                )
            }

            firstCT == ChangeType.DELETE && nextCT == ChangeType.CREATE -> {
                val merged = Change(
                    entityId = change.entityId,
                    reverseComponent = LinkedHashMap(firstChange.reverseComponent),
                    forwardComponent = LinkedHashMap(change.forwardComponent),
                )
                if (changeReducesToNone(merged)) {
                    entries.remove(change.entityId)
                } else {
                    entries[change.entityId] = merged
                }
            }

            firstCT == ChangeType.CREATE && nextCT == ChangeType.DELETE -> {
                entries.remove(change.entityId)
            }

            firstCT == ChangeType.UPDATE && nextCT == ChangeType.DELETE -> {
                val originalState = applyComponents(
                    change.reverseComponent,
                    firstChange.forwardComponent,
                    firstChange.reverseComponent,
                )
                entries[change.entityId] = Change(
                    entityId = change.entityId,
                    reverseComponent = originalState,
                    forwardComponent = LinkedHashMap(),
                )
            }

            else -> {
                throw IllegalStateException(
                    "Cannot compose $firstCT then $nextCT for ${change.entityId}",
                )
            }
        }
    }

    fun mergeWithPriority(next: Delta) {
        for (change in next.changes()) {
            mergeChangeWithPriority(change)
        }
    }

    fun toWireMap(): MutableMap<String, Any?> {
        val out = LinkedHashMap<String, Any?>(entries.size)
        for ((k, v) in entries) out[k] = v.toWireList()
        return out
    }

    companion object {
        fun fromChanges(changes: Iterable<Change>): Delta {
            val delta = Delta()
            for (c in changes) delta.addChange(c)
            return delta
        }

        @Suppress("UNCHECKED_CAST")
        fun fromWireMap(raw: Map<String, Any?>): Delta {
            val out = LinkedHashMap<String, Change>(raw.size)
            for ((key, value) in raw) {
                val list = value as? List<Any?>
                    ?: throw IllegalArgumentException("Delta entry '$key' must be a 3-element array")
                out[key] = Change.fromWireList(list)
            }
            return Delta(out)
        }

        fun squashDeltas(deltas: List<Delta>): Delta {
            val squashed = Delta()
            for (d in deltas) {
                squashed.mergeWithPriority(d.copy())
            }
            return squashed
        }

        internal fun applyComponents(
            data: Map<String, Any?>,
            reverse: Map<String, Any?>,
            forward: Map<String, Any?>,
        ): MutableMap<String, Any?> {
            val result = LinkedHashMap<String, Any?>(data.size + forward.size)
            for ((k, v) in data) {
                result[k] = JsonCodec.deepCopy(v)
            }
            for (k in reverse.keys) {
                if (!forward.containsKey(k)) {
                    result.remove(k)
                }
            }
            for ((k, v) in forward) {
                result[k] = JsonCodec.deepCopy(v)
            }
            return result
        }

        private fun changeReducesToNone(change: Change): Boolean {
            if (change.isEmpty()) return true
            if (!change.isUpdate()) return false
            val rev = LinkedHashMap(change.reverseComponent)
            val fwd = LinkedHashMap(change.forwardComponent)
            for (key in rev.keys.toList()) {
                if (!fwd.containsKey(key)) continue
                if (JsonCodec.jsonEquals(rev[key], fwd[key])) {
                    rev.remove(key)
                    fwd.remove(key)
                }
            }
            change.reverseComponent = rev
            change.forwardComponent = fwd
            return rev.isEmpty() && fwd.isEmpty()
        }
    }
}
