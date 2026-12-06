package com.sivkit.core

import java.security.MessageDigest

class HangingSubtreesError(message: String) : IllegalStateException(message)

/**
 * Deterministic SHA-256 Merkle hash tree over entities grouped by `parent_id`.
 * Matches Python `sivkit/storage/hash_tree.py` and TypeScript `HashTree.ts` bit-for-bit.
 */
class HashTreeNode private constructor(
    private val tree: HashTree,
    val entityId: String,
    var parentId: String,
    var entityDataHash: String,
) {
    val children = LinkedHashMap<String, HashTreeNode>()
    val childrenSorted = ArrayList<HashTreeNode>()

    private var _hash: String = ""
    var hashOutdated: Boolean = true
        private set
    var removed: Boolean = false
        private set
    var childrenSortOutdated: Boolean = false
        private set

    val hash: String
        get() {
            if (hashOutdated) throw IllegalStateException("Hash requested, but it's outdated.")
            return _hash
        }

    fun setHashOutdated() {
        hashOutdated = true
        val parent = tree.nodes[parentId]
        if (parent != null && !parent.hashOutdated) {
            parent.setHashOutdated()
        }
    }

    fun markAsRemoved() {
        removed = true
        setHashOutdated()
    }

    fun setChildrenSortOutdated() {
        childrenSortOutdated = true
        setHashOutdated()
    }

    fun sortChildren() {
        childrenSorted.sortWith { a, b -> a.entityId.compareTo(b.entityId) }
        childrenSortOutdated = false
        setHashOutdated()
    }

    fun addChild(child: HashTreeNode) {
        if (child.entityId.isEmpty()) {
            throw IllegalArgumentException("Cannot add a child with empty entity id")
        }
        children[child.entityId] = child
        childrenSorted.add(child)
        setChildrenSortOutdated()
    }

    fun removeChild(child: HashTreeNode) {
        children.remove(child.entityId)
        val removedFromList = childrenSorted.remove(child)
        if (!removedFromList) {
            throw IllegalStateException(
                "Cannot remove child (${child.entityId}) from node ($entityId): not found",
            )
        }
        setChildrenSortOutdated()
    }

    fun safeForSubtreeRemoval(): Boolean {
        if (removed && childrenSorted.isEmpty()) return true
        for (child in childrenSorted) {
            if (!child.removed || !child.safeForSubtreeRemoval()) return false
        }
        return true
    }

    fun updateHash() {
        if (removed) throw IllegalStateException("Cannot update hash of a removed node")
        if (childrenSortOutdated) throw IllegalStateException("Cannot update hash: children not sorted")
        for (child in childrenSorted) {
            if (child.removed) {
                throw IllegalStateException("Cannot update hash: child marked for removal must be cleaned up first")
            }
            if (child.hashOutdated) {
                child.updateHash()
            }
        }
        val sb = StringBuilder(entityDataHash)
        for (child in childrenSorted) sb.append(child.hash)
        _hash = HashTree.sha256Hex(sb.toString())
        hashOutdated = false
    }

    companion object {
        fun createSuperRoot(tree: HashTree): HashTreeNode = HashTreeNode(tree, "", "", "")

        fun createRoot(tree: HashTree, entityId: String, entityDataHash: String): HashTreeNode {
            if (entityId.isEmpty()) throw IllegalArgumentException("Root nodes must have an entity id")
            return HashTreeNode(tree, entityId, "", entityDataHash)
        }

        fun create(
            tree: HashTree,
            entityId: String,
            parentId: String,
            entityDataHash: String,
        ): HashTreeNode {
            if (entityId.isEmpty()) throw IllegalArgumentException("Entity id must not be empty")
            if (parentId.isEmpty()) throw IllegalArgumentException("Non-root nodes must have a parent id")
            return HashTreeNode(tree, entityId, parentId, entityDataHash)
        }
    }
}

class HashTree {
    private val tmpSubtrees = LinkedHashMap<String, MutableList<HashTreeNode>>()
    val superRoot: HashTreeNode = HashTreeNode.createSuperRoot(this)
    val nodes = LinkedHashMap<String, HashTreeNode>()
    var removedNodeCleanupNeeded: Boolean = false
        private set

    init {
        nodes[""] = superRoot
    }

    fun createNode(entityId: String, parentId: String, entityDataHash: String): HashTreeNode {
        val node = if (parentId.isEmpty()) {
            HashTreeNode.createRoot(this, entityId, entityDataHash)
        } else {
            HashTreeNode.create(this, entityId, parentId, entityDataHash)
        }
        insertNode(node)
        return node
    }

    fun insertNode(node: HashTreeNode) {
        if (nodes.containsKey(node.entityId)) {
            throw IllegalStateException("Node with entity id '${node.entityId}' already exists")
        }
        val parent = nodes[node.parentId]
        if (parent == null) {
            tmpSubtrees.getOrPut(node.parentId) { ArrayList() }.add(node)
            return
        }
        parent.addChild(node)
        nodes[node.entityId] = node

        val waiting = tmpSubtrees.remove(node.entityId)
        if (waiting != null) {
            for (child in waiting) {
                insertNode(child)
            }
        }
    }

    fun removeNode(node: HashTreeNode) {
        node.markAsRemoved()
        removedNodeCleanupNeeded = true
    }

    fun parent(node: HashTreeNode): HashTreeNode? = nodes[node.parentId]

    /**
     * Atomically validate that every node marked for removal can be safely removed
     * before unlinking any node from its parent, so a failed cleanup remains retryable.
     */
    fun deleteNodesMarkedForRemoval() {
        val forDeletion = ArrayList<HashTreeNode>()
        for (node in nodes.values) {
            if (!node.removed) continue
            if (!node.safeForSubtreeRemoval()) {
                throw IllegalStateException("Cannot remove node with live children: ${node.entityId}")
            }
            if (parent(node) == null) {
                throw IllegalStateException("Unexpected missing parent for ${node.entityId}")
            }
            forDeletion.add(node)
        }

        for (node in forDeletion) {
            parent(node)!!.removeChild(node)
        }
        for (node in forDeletion) {
            nodes.remove(node.entityId)
        }
        removedNodeCleanupNeeded = false
    }

    fun isAncestor(candidateAncestorId: String, nodeId: String): Boolean {
        var cur: String = nodeId
        val visited = HashSet<String>()
        while (cur.isNotEmpty()) {
            if (cur == candidateAncestorId) return true
            if (!visited.add(cur)) return false
            cur = nodes[cur]?.parentId ?: return false
        }
        return false
    }

    fun updateRootHash() {
        if (removedNodeCleanupNeeded) {
            deleteNodesMarkedForRemoval()
        }
        if (tmpSubtrees.isNotEmpty()) {
            throw HangingSubtreesError("Cannot update hash: hanging tmp subtrees: ${tmpSubtrees.keys}")
        }
        for (node in nodes.values) {
            if (node.childrenSortOutdated) {
                node.sortChildren()
            }
        }
        superRoot.updateHash()
    }

    fun rootHash(): String {
        if (removedNodeCleanupNeeded) throw IllegalStateException("Tree needs cleanup")
        if (superRoot.hashOutdated) throw IllegalStateException("Super-root hash is outdated")
        return superRoot.hash
    }

    companion object {
        private val HEX = "0123456789abcdef".toCharArray()

        fun sha256Hex(text: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val bytes = digest.digest(JsonCodec.encodeUtf8Strict(text))
            val out = CharArray(bytes.size * 2)
            for (i in bytes.indices) {
                val v = bytes[i].toInt() and 0xFF
                out[i * 2] = HEX[v ushr 4]
                out[i * 2 + 1] = HEX[v and 0x0F]
            }
            return String(out)
        }

        fun hashEntityData(entityData: Map<String, Any?>): String =
            sha256Hex(JsonCodec.canonicalJson(entityData))

        fun buildHashTree(store: InMemoryStore): HashTree {
            val tree = HashTree()
            val all = store.findAll()
            val roots = ArrayList<Map<String, Any?>>()
            val children = ArrayList<Map<String, Any?>>()
            val hashes = HashMap<String, String>(all.size * 2)

            for (entity in all) {
                val id = entity["id"] as? String
                    ?: throw IllegalArgumentException("Entity missing string 'id'")
                hashes[id] = hashEntityData(entity)
                val parentId = entity["parent_id"]?.toString() ?: ""
                if (parentId.isEmpty()) roots.add(entity) else children.add(entity)
            }

            for (root in roots) {
                val id = root["id"]!!.toString()
                tree.createNode(id, "", hashes[id]!!)
            }

            var remaining: List<Map<String, Any?>> = children
            var prevSize = remaining.size + 1
            while (remaining.isNotEmpty() && remaining.size < prevSize) {
                prevSize = remaining.size
                val deferred = ArrayList<Map<String, Any?>>()
                for (entity in remaining) {
                    val id = entity["id"]!!.toString()
                    val parentId = entity["parent_id"]?.toString() ?: ""
                    if (tree.nodes.containsKey(parentId)) {
                        tree.createNode(id, parentId, hashes[id]!!)
                    } else {
                        deferred.add(entity)
                    }
                }
                remaining = deferred
            }

            if (remaining.isNotEmpty()) {
                val orphanIds = remaining.map { it["id"]?.toString() ?: "?" }
                throw HangingSubtreesError(
                    "Cannot build hash tree: ${remaining.size} entity(ies) have missing or cyclic parents: $orphanIds",
                )
            }

            tree.updateRootHash()
            return tree
        }

        fun updateHashTree(tree: HashTree, store: InMemoryStore, delta: Delta) {
            val changes = delta.entriesMap().entries
                .filter { (key, change) -> key == change.entityId }
                .map { it.value }
            val ordered = ArrayList<Change>(changes.size)
            for (c in changes) if (c.isCreate()) ordered.add(c)
            for (c in changes) if (!c.isCreate()) ordered.add(c)

            for (change in ordered) {
                when (change.type()) {
                    ChangeType.EMPTY -> continue
                    ChangeType.DELETE -> {
                        val node = tree.nodes[change.entityId]
                            ?: throw IllegalStateException("Cannot delete missing node ${change.entityId}")
                        tree.removeNode(node)
                    }
                    ChangeType.UPDATE -> {
                        val node = tree.nodes[change.entityId]
                            ?: throw IllegalStateException("Cannot update missing node ${change.entityId}")
                        val entity = store.findOne(change.entityId)
                            ?: throw IllegalStateException("Entity not found for update ${change.entityId}")
                        val newParentId = entity["parent_id"]?.toString() ?: ""
                        if (node.parentId != newParentId) {
                            val newParent = tree.nodes[newParentId]
                                ?: throw IllegalStateException(
                                    "New parent '$newParentId' not found for reparented entity ${change.entityId}",
                                )
                            if (tree.isAncestor(node.entityId, newParentId)) {
                                throw IllegalStateException(
                                    "Cycle detected reparenting '${node.entityId}' under '$newParentId'",
                                )
                            }
                            tree.nodes[node.parentId]?.removeChild(node)
                            node.parentId = newParentId
                            newParent.addChild(node)
                        }
                        node.entityDataHash = hashEntityData(entity)
                        node.setHashOutdated()
                    }
                    ChangeType.CREATE -> {
                        val entity = store.findOne(change.entityId)
                            ?: throw IllegalStateException("Entity not found for create ${change.entityId}")
                        val parentId = entity["parent_id"]?.toString() ?: ""
                        tree.createNode(change.entityId, parentId, hashEntityData(entity))
                    }
                }
            }
            tree.updateRootHash()
        }
    }
}
