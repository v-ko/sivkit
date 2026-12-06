package com.sivkit.core

/**
 * Pure Sans-IO Jupiter OT sync engine + bounded WebRTC DataChannel text chunking/deframing.
 *
 * Mirrors:
 * - Python `sivkit/storage/websocket_sync_service.py` (`transform_client_delta`, `WebSocketSyncService`)
 * - TypeScript `storage/sync/WebSocketSyncedStore.ts` (`transformClientDelta`, `WebSocketSyncedStore`)
 * - TypeScript `storage/sync/SyncTransport.ts` (`createDataChannelTextSender`, `createDataChannelTextDeframer`)
 */
object SyncEngine {
    const val DEFAULT_SCHEMA_VERSION = 1
    const val DEFAULT_DC_TEXT_CHUNK_SIZE = 16 * 1024
    const val CHUNK_PREFIX = "\u001ES:"
    const val MAX_CHUNKS_PER_MESSAGE = 4096
    const val MAX_ASSEMBLED_CHARS = 64 * 1024 * 1024
    const val MAX_IN_FLIGHT_MESSAGES = 32

    fun isCustomOpEntry(key: String, change: Change): Boolean = key != change.entityId

    fun splitDelta(delta: Delta): Pair<Delta, Delta> {
        val regular = Delta()
        val custom = Delta()
        for ((key, change) in delta.entriesMap()) {
            if (isCustomOpEntry(key, change)) {
                custom.putRaw(key, change.copy())
            } else {
                regular.putRaw(key, change.copy())
            }
        }
        return regular to custom
    }

    /**
     * Transform `clientDelta` against a single `serverDelta` (server-wins).
     */
    fun transformClientDelta(clientDelta: Delta, serverDelta: Delta): Delta {
        if (clientDelta.isEmpty() || serverDelta.isEmpty()) {
            return clientDelta.copy()
        }

        val serverRegular = LinkedHashMap<String, Change>()
        for ((key, change) in serverDelta.entriesMap()) {
            if (!isCustomOpEntry(key, change)) {
                serverRegular[key] = change
            }
        }

        val result = Delta()
        for ((key, clientChange) in clientDelta.entriesMap()) {
            if (isCustomOpEntry(key, clientChange)) {
                result.putRaw(key, clientChange.copy())
                continue
            }
            val serverChange = serverRegular[key]
            if (serverChange == null) {
                result.putRaw(key, clientChange.copy())
                continue
            }
            if (
                serverChange.isCreate() ||
                serverChange.isDelete() ||
                clientChange.isCreate() ||
                clientChange.isDelete()
            ) {
                continue
            }

            val serverKeys = HashSet<String>().apply {
                addAll(serverChange.reverseComponent.keys)
                addAll(serverChange.forwardComponent.keys)
            }
            val newForward = LinkedHashMap<String, Any?>()
            for ((k, v) in clientChange.forwardComponent) {
                if (k !in serverKeys) newForward[k] = JsonCodec.deepCopy(v)
            }
            val newReverse = LinkedHashMap<String, Any?>()
            for ((k, v) in clientChange.reverseComponent) {
                if (k !in serverKeys) newReverse[k] = JsonCodec.deepCopy(v)
            }
            val transformed = Change(clientChange.entityId, newReverse, newForward)
            if (!transformed.isEmpty()) {
                result.putRaw(key, transformed)
            }
        }
        return result
    }

    /**
     * Split a string into chunks matching `SyncTransport.ts` (`\x1eS:<id>:<idx>/<total>:<payload>`).
     * Short strings not starting with `CHUNK_PREFIX` pass through verbatim as a single element.
     */
    fun frameText(
        data: String,
        messageId: String,
        chunkSize: Int = DEFAULT_DC_TEXT_CHUNK_SIZE,
        maxChunksPerMessage: Int = MAX_CHUNKS_PER_MESSAGE,
        maxAssembledChars: Int = MAX_ASSEMBLED_CHARS,
    ): List<String> {
        require(data.length <= maxAssembledChars) {
            "Message length ${data.length} exceeds maxAssembledChars ($maxAssembledChars)"
        }
        val safeChunk = maxOf(256, chunkSize)
        if (data.length <= safeChunk && !data.startsWith(CHUNK_PREFIX)) {
            return listOf(data)
        }
        val parts = ArrayList<String>()
        var offset = 0
        while (offset < data.length) {
            var end = minOf(offset + safeChunk, data.length)
            if (end < data.length && end - offset > 1) {
                val last = data[end - 1]
                if (Character.isHighSurrogate(last)) {
                    end -= 1
                }
            }
            parts.add(data.substring(offset, end))
            offset = end
        }
        if (parts.isEmpty()) parts.add("")
        val total = parts.size
        require(total <= maxChunksPerMessage) {
            "Message requires $total chunks at chunkSize=$safeChunk, exceeding maxChunksPerMessage ($maxChunksPerMessage)"
        }
        return parts.mapIndexed { idx, payload ->
            "$CHUNK_PREFIX$messageId:$idx/$total:$payload"
        }
    }

    internal fun requireExactInt(value: Any?, field: String): Int {
        return when (value) {
            is Long -> {
                if (value < Int.MIN_VALUE || value > Int.MAX_VALUE) {
                    throw IllegalArgumentException("Field '$field' out of 32-bit int range: $value")
                }
                value.toInt()
            }
            is Int -> value
            is Double -> {
                if (!value.isFinite() || value % 1.0 != 0.0 || value < Int.MIN_VALUE || value > Int.MAX_VALUE) {
                    throw IllegalArgumentException("Field '$field' must be an exact integer, got $value")
                }
                value.toInt()
            }
            else -> throw IllegalArgumentException("Field '$field' must be an integer, got $value")
        }
    }
}

/**
 * Bounded reassembler for chunked text frames produced by `SyncTransport.ts` / `SyncEngine.frameText`.
 * Enforces strict chunk-count, assembled-byte, and concurrent-message limits to prevent heap DoS.
 */
class DataChannelTextDeframer(
    private val maxChunksPerMessage: Int = SyncEngine.MAX_CHUNKS_PER_MESSAGE,
    private val maxAssembledChars: Int = SyncEngine.MAX_ASSEMBLED_CHARS,
    private val maxInFlightMessages: Int = SyncEngine.MAX_IN_FLIGHT_MESSAGES,
    private val onError: ((String) -> Unit)? = null,
    private val onMessage: (String) -> Unit,
) {
    private class Entry(val total: Int) {
        val parts = HashMap<Int, String>()
        var totalChars: Int = 0
    }

    private val maxAbortedIds = maxOf(maxInFlightMessages * 2, 16)
    private val inFlight = LinkedHashMap<String, Entry>()
    private val abortedIds = LinkedHashSet<String>()

    private fun markAborted(id: String, reason: String) {
        inFlight.remove(id)
        if (abortedIds.size >= maxAbortedIds) {
            val oldest = abortedIds.firstOrNull()
            if (oldest != null) abortedIds.remove(oldest)
        }
        abortedIds.add(id)
        onError?.invoke(reason)
    }

    fun push(raw: String) {
        val prefix = SyncEngine.CHUNK_PREFIX
        if (!raw.startsWith(prefix)) {
            if (raw.length > maxAssembledChars) {
                onError?.invoke("Unframed message length ${raw.length} exceeds maxAssembledChars ($maxAssembledChars)")
                return
            }
            onMessage(raw)
            return
        }
        val idEnd = raw.indexOf(':', prefix.length)
        if (idEnd <= prefix.length) {
            onError?.invoke("Malformed chunk header: missing message id")
            return
        }
        val slash = raw.indexOf('/', idEnd + 1)
        if (slash <= idEnd + 1) {
            onError?.invoke("Malformed chunk header: missing chunk index/total separator")
            return
        }
        val payloadSep = raw.indexOf(':', slash + 1)
        if (payloadSep <= slash + 1) {
            onError?.invoke("Malformed chunk header: missing payload separator")
            return
        }

        val id = raw.substring(prefix.length, idEnd)
        if (abortedIds.contains(id)) return

        val index = raw.substring(idEnd + 1, slash).toIntOrNull()
        val total = raw.substring(slash + 1, payloadSep).toIntOrNull()
        if (index == null || total == null || total < 1 || total > maxChunksPerMessage || index < 0 || index >= total) {
            markAborted(id, "Invalid chunk header ($index/$total, maxChunks=$maxChunksPerMessage)")
            return
        }

        val payload = raw.substring(payloadSep + 1)
        if (payload.length > maxAssembledChars) {
            markAborted(id, "Chunk payload length ${payload.length} exceeds maxAssembledChars ($maxAssembledChars)")
            return
        }

        var entry = inFlight[id]
        if (total == 1) {
            if (entry != null) {
                markAborted(id, "Chunk total mismatch for message '$id': expected ${entry.total}, got 1")
                return
            }
            onMessage(payload)
            return
        }
        if (entry == null) {
            while (inFlight.size >= maxInFlightMessages) {
                val oldestKey = inFlight.keys.firstOrNull() ?: break
                inFlight.remove(oldestKey)
                onError?.invoke("Evicted incomplete in-flight message '$oldestKey' (maxInFlight=$maxInFlightMessages)")
            }
            entry = Entry(total)
            inFlight[id] = entry
        } else if (entry.total != total) {
            markAborted(id, "Chunk total mismatch for message '$id': expected ${entry.total}, got $total")
            return
        }

        if (!entry.parts.containsKey(index)) {
            if (entry.totalChars + payload.length > maxAssembledChars) {
                markAborted(id, "Assembled message '$id' exceeds maxAssembledChars ($maxAssembledChars)")
                return
            }
            entry.parts[index] = payload
            entry.totalChars += payload.length
        }

        if (entry.parts.size == entry.total) {
            inFlight.remove(id)
            val sb = StringBuilder(entry.totalChars)
            for (i in 0 until entry.total) {
                sb.append(entry.parts[i] ?: return)
            }
            onMessage(sb.toString())
        }
    }

    fun clear() {
        inFlight.clear()
        abortedIds.clear()
    }
}

enum class SyncRole {
    AUTHORITY,
    RECEIVER,
}

/**
 * Sans-IO Jupiter OT session operating atomically on an [InMemoryStore] and JSON wire frames.
 */
class OtSyncSession(
    val store: InMemoryStore,
    val role: SyncRole,
    val schemaVersion: Int = SyncEngine.DEFAULT_SCHEMA_VERSION,
    private val customOpHandler: ((key: String, change: Change, staged: MutableMap<String, MutableMap<String, Any?>>) -> Unit)? = null,
) {
    var txSeq: Int = 0
        private set
    var authoritySeq: Int = 0
        private set
    var receiverAckedSeq: Int = 0
        private set
    private var lastClientSeq: Int = 0

    private val deltaHistory = LinkedHashMap<Int, Delta>()
    private val inFlight = ArrayList<Pair<Int, Delta>>()

    fun pendingInFlightCount(): Int = inFlight.size

    fun buildFullStateFrame(): Map<String, Any?> {
        require(role == SyncRole.AUTHORITY) { "Only authority builds full_state" }
        return linkedMapOf(
            "type" to "full_state",
            "seq" to txSeq,
            "schema_version" to schemaVersion,
            "entities" to store.findAllSorted(),
        )
    }

    /**
     * Atomically apply a local delta to the store AND record the resulting effective delta
     * (whose reverse components accurately reflect pre-change state) for OT rebase/history.
     */
    fun applyAndPushLocalDelta(delta: Delta): Map<String, Any?> {
        val applied = store.applyDelta(delta, customOpHandler)
        return pushAppliedLocalDelta(applied)
    }

    /**
     * Record an already-applied effective delta for outbound transmission.
     * Prefer [applyAndPushLocalDelta] so reverse components are guaranteed accurate.
     */
    fun pushAppliedLocalDelta(appliedDelta: Delta): Map<String, Any?> {
        txSeq += 1
        val seq = txSeq
        val baseSeq = if (role == SyncRole.RECEIVER) authoritySeq else seq - 1
        val copy = appliedDelta.copy()
        if (role == SyncRole.AUTHORITY) {
            deltaHistory[seq] = copy
        } else {
            inFlight.add(seq to copy)
        }
        return linkedMapOf(
            "type" to "delta",
            "seq" to seq,
            "base_seq" to baseSeq,
            "delta" to copy.toWireMap(),
        )
    }

    /** Process one inbound JSON wire frame and return any outbound reply frames (e.g. `ack`). */
    @Suppress("UNCHECKED_CAST")
    fun receiveFrame(frame: Map<String, Any?>): List<Map<String, Any?>> {
        val type = frame["type"] as? String
            ?: throw IllegalArgumentException("Sync frame missing string 'type'")
        return when (type) {
            "full_state" -> {
                require(role == SyncRole.RECEIVER) { "Authority does not accept full_state" }
                val remoteSchema = SyncEngine.requireExactInt(frame["schema_version"], "schema_version")
                if (remoteSchema != schemaVersion) {
                    throw IllegalStateException("Schema version mismatch: local=$schemaVersion remote=$remoteSchema")
                }
                val newSeq = SyncEngine.requireExactInt(frame["seq"] ?: 0L, "seq")
                if (newSeq < 0) throw IllegalArgumentException("full_state seq must be >= 0")

                val rawEntities = frame["entities"] as? List<Any?>
                    ?: throw IllegalArgumentException("full_state 'entities' must be an array")
                val stagedEntities = ArrayList<Map<String, Any?>>(rawEntities.size)
                for ((idx, item) in rawEntities.withIndex()) {
                    val map = item as? Map<String, Any?>
                        ?: throw IllegalArgumentException("full_state entities[$idx] must be an object")
                    stagedEntities.add(map)
                }

                // Atomically validate and replace live store before mutating session state.
                store.replaceAll(stagedEntities)
                authoritySeq = newSeq
                inFlight.clear()
                emptyList()
            }

            "ack" -> {
                val ackSeq = SyncEngine.requireExactInt(frame["seq"], "seq")
                if (role == SyncRole.AUTHORITY) {
                    if (ackSeq in (receiverAckedSeq + 1)..txSeq) {
                        receiverAckedSeq = ackSeq
                        val iter = deltaHistory.keys.iterator()
                        while (iter.hasNext()) {
                            if (iter.next() <= receiverAckedSeq) iter.remove()
                        }
                    }
                } else {
                    val idx = inFlight.indexOfFirst { it.first == ackSeq }
                    if (idx >= 0) inFlight.removeAt(idx)
                }
                emptyList()
            }

            "delta" -> {
                val remoteSeq = SyncEngine.requireExactInt(frame["seq"], "seq")
                val baseSeq = SyncEngine.requireExactInt(frame["base_seq"] ?: 0L, "base_seq")
                if (remoteSeq <= 0) throw IllegalArgumentException("delta seq must be > 0")
                if (baseSeq < 0) throw IllegalArgumentException("delta base_seq must be >= 0")
                val rawDelta = frame["delta"] as? Map<String, Any?>
                    ?: throw IllegalArgumentException("delta missing 'delta' object")
                val delta = Delta.fromWireMap(rawDelta)

                if (role == SyncRole.AUTHORITY) {
                    if (remoteSeq <= lastClientSeq) {
                        throw IllegalStateException(
                            "Duplicate or out-of-order client delta seq $remoteSeq (last=$lastClientSeq)",
                        )
                    }
                    if (baseSeq < receiverAckedSeq || baseSeq > txSeq) {
                        throw IllegalStateException(
                            "Client base_seq $baseSeq outside valid authority range [$receiverAckedSeq, $txSeq]",
                        )
                    }
                    var transformed = delta
                    if (baseSeq < txSeq) {
                        for (seqI in (baseSeq + 1)..txSeq) {
                            val hist = deltaHistory[seqI]
                            if (hist != null) {
                                transformed = SyncEngine.transformClientDelta(transformed, hist)
                                if (transformed.isEmpty()) break
                            }
                        }
                    }
                    if (!transformed.isEmpty()) {
                        store.applyDelta(transformed, customOpHandler)
                    }
                    lastClientSeq = remoteSeq
                    listOf(
                        linkedMapOf(
                            "type" to "ack",
                            "seq" to remoteSeq,
                            "server_seq" to txSeq,
                        ),
                    )
                } else {
                    if (remoteSeq <= authoritySeq) {
                        throw IllegalStateException(
                            "Duplicate or out-of-order authority delta seq $remoteSeq (current=$authoritySeq)",
                        )
                    }
                    if (inFlight.isNotEmpty()) {
                        applyAuthorityDeltaWithRebase(delta)
                    } else {
                        store.applyDelta(delta, customOpHandler)
                    }
                    authoritySeq = remoteSeq
                    listOf(
                        linkedMapOf(
                            "type" to "ack",
                            "seq" to remoteSeq,
                        ),
                    )
                }
            }

            else -> emptyList()
        }
    }

    private fun applyAuthorityDeltaWithRebase(serverDelta: Delta) {
        val (serverRegular, serverCustom) = SyncEngine.splitDelta(serverDelta)
        if (!serverRegular.isEmpty()) {
            val affectedIds = LinkedHashSet<String>()
            for (c in serverRegular.changes()) affectedIds.add(c.entityId)
            for ((_, pending) in inFlight) {
                for (c in pending.changes()) affectedIds.add(c.entityId)
            }

            val scratch = InMemoryStore()
            for (eid in affectedIds) {
                val existing = store.findOne(eid)
                if (existing != null) scratch.insertOne(existing)
            }

            // 1. Peel optimistic local overlay to recover canonical base.
            for (i in inFlight.lastIndex downTo 0) {
                val (pendingRegular, _) = SyncEngine.splitDelta(inFlight[i].second)
                if (!pendingRegular.isEmpty()) {
                    scratch.applyDelta(pendingRegular.reversed())
                }
            }

            // 2. Apply authority regular delta to canonical base.
            scratch.applyDelta(serverRegular)

            // 3. Transform and re-apply each in-flight delta on top.
            val rebased = ArrayList<Pair<Int, Delta>>(inFlight.size)
            for ((seq, pending) in inFlight) {
                val transformed = SyncEngine.transformClientDelta(pending, serverRegular)
                val (transRegular, transCustom) = SyncEngine.splitDelta(transformed)
                val nextPending = if (transRegular.isEmpty()) {
                    Delta()
                } else {
                    scratch.applyDelta(transRegular)
                }
                for ((k, c) in transCustom.entriesMap()) nextPending.putRaw(k, c)
                rebased.add(seq to nextPending)
            }

            // 4. Commit net diff onto live store before finalizing rebased in-flight queue.
            val netChanges = ArrayList<Change>()
            for (eid in affectedIds) {
                val before = store.findOne(eid)
                val after = scratch.findOne(eid)
                when {
                    before == null && after != null -> netChanges.add(Change.create(after))
                    before != null && after == null -> netChanges.add(Change.delete(before))
                    before != null && after != null -> {
                        val upd = Change.update(before, after)
                        if (!upd.isEmpty()) netChanges.add(upd)
                    }
                }
            }
            val netDelta = Delta.fromChanges(netChanges)
            if (!netDelta.isEmpty()) {
                store.applyDelta(netDelta)
            }
            inFlight.clear()
            inFlight.addAll(rebased)
        }

        if (!serverCustom.isEmpty()) {
            store.applyDelta(serverCustom, customOpHandler)
        }
    }
}
