package com.sivkit.core

enum class ChangeType {
    EMPTY,
    CREATE,
    UPDATE,
    DELETE,
}

/**
 * Reversible change to a single entity: `[entityId, reverseComponent, forwardComponent]`.
 * Preserves exact distinction between absent keys and explicit `null` values.
 */
class Change(
    val entityId: String,
    var reverseComponent: MutableMap<String, Any?>,
    var forwardComponent: MutableMap<String, Any?>,
) {
    fun type(): ChangeType {
        val hasReverse = reverseComponent.isNotEmpty()
        val hasForward = forwardComponent.isNotEmpty()
        if (!hasReverse && !hasForward) return ChangeType.EMPTY
        if (!hasForward && reverseComponent.containsKey("id")) return ChangeType.DELETE
        if (!hasReverse && forwardComponent.containsKey("id")) return ChangeType.CREATE
        return ChangeType.UPDATE
    }

    fun isCreate(): Boolean = type() == ChangeType.CREATE
    fun isDelete(): Boolean = type() == ChangeType.DELETE
    fun isUpdate(): Boolean = type() == ChangeType.UPDATE
    fun isEmpty(): Boolean = type() == ChangeType.EMPTY

    fun reversed(): Change = Change(
        entityId = entityId,
        reverseComponent = forwardComponent,
        forwardComponent = reverseComponent,
    )

    @Suppress("UNCHECKED_CAST")
    fun copy(): Change = Change(
        entityId = entityId,
        reverseComponent = JsonCodec.deepCopy(reverseComponent) as MutableMap<String, Any?>,
        forwardComponent = JsonCodec.deepCopy(forwardComponent) as MutableMap<String, Any?>,
    )

    fun toWireList(): List<Any?> = listOf(entityId, reverseComponent, forwardComponent)

    companion object {
        fun create(entityData: Map<String, Any?>): Change {
            val id = entityData["id"]?.toString()
                ?: throw IllegalArgumentException("Entity data missing 'id'")
            @Suppress("UNCHECKED_CAST")
            val fwd = JsonCodec.deepCopy(entityData) as MutableMap<String, Any?>
            return Change(id, LinkedHashMap(), fwd)
        }

        fun delete(entityData: Map<String, Any?>): Change {
            val id = entityData["id"]?.toString()
                ?: throw IllegalArgumentException("Entity data missing 'id'")
            @Suppress("UNCHECKED_CAST")
            val rev = JsonCodec.deepCopy(entityData) as MutableMap<String, Any?>
            return Change(id, rev, LinkedHashMap())
        }

        fun update(oldData: Map<String, Any?>, newData: Map<String, Any?>): Change {
            val id = (newData["id"] ?: oldData["id"])?.toString()
                ?: throw IllegalArgumentException("Entity data missing 'id'")
            val rev = LinkedHashMap<String, Any?>()
            val fwd = LinkedHashMap<String, Any?>()
            val allKeys = LinkedHashSet<String>()
            allKeys.addAll(oldData.keys)
            allKeys.addAll(newData.keys)
            for (k in allKeys) {
                val inOld = oldData.containsKey(k)
                val inNew = newData.containsKey(k)
                if (inOld && !inNew) {
                    rev[k] = JsonCodec.deepCopy(oldData[k])
                } else if (!inOld && inNew) {
                    fwd[k] = JsonCodec.deepCopy(newData[k])
                } else if (!JsonCodec.jsonEquals(oldData[k], newData[k])) {
                    rev[k] = JsonCodec.deepCopy(oldData[k])
                    fwd[k] = JsonCodec.deepCopy(newData[k])
                }
            }
            return Change(id, rev, fwd)
        }

        @Suppress("UNCHECKED_CAST")
        fun fromWireList(raw: List<Any?>): Change {
            if (raw.size != 3) {
                throw IllegalArgumentException("ChangeData must have 3 elements, got ${raw.size}")
            }
            val id = raw[0] as? String
                ?: throw IllegalArgumentException("ChangeData[0] must be entityId string")
            val revRaw = raw[1] as? Map<String, Any?>
                ?: throw IllegalArgumentException("ChangeData[1] must be an object")
            val fwdRaw = raw[2] as? Map<String, Any?>
                ?: throw IllegalArgumentException("ChangeData[2] must be an object")
            return Change(
                entityId = id,
                reverseComponent = JsonCodec.deepCopy(revRaw) as MutableMap<String, Any?>,
                forwardComponent = JsonCodec.deepCopy(fwdRaw) as MutableMap<String, Any?>,
            )
        }
    }
}
