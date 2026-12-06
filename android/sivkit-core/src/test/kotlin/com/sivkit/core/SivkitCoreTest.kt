package com.sivkit.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SivkitCoreTest {
    @Test
    fun canonicalJsonMatchesRfc8785NumbersAndRejectsUnpairedSurrogates() {
        val payload = linkedMapOf(
            "z" to -0.0,
            "a" to 40.0,
            "big" to 1e20,
            "sci" to 1e21,
            "small" to 1e-6,
            "tiny" to 1e-7,
            "min" to Double.MIN_VALUE,
            "negMin" to -Double.MIN_VALUE,
            "text" to "hi\n\"🌍\"",
            "nil" to null,
        )
        assertEquals(
            """{"a":40,"big":100000000000000000000,"min":5e-324,"negMin":-5e-324,"nil":null,"sci":1e+21,"small":0.000001,"text":"hi\n\"🌍\"","tiny":1e-7,"z":0}""",
            JsonCodec.canonicalJson(payload),
        )
        assertThrows(IllegalArgumentException::class.java) {
            JsonCodec.canonicalJson("\uD800")
        }
        assertThrows(IllegalArgumentException::class.java) {
            HashTree.sha256Hex("bad\uDC00surrogate")
        }
    }

    @Test
    fun storeRollbackTreeValidationAndBoundedDeframerHoldUnderAdversarialInputs() {
        val store = InMemoryStore()
        store.insertOne(linkedMapOf("id" to "a", "parent_id" to "", "v" to 1L))

        // Duplicate create is rejected and multi-entity failing delta rolls back atomically.
        val badDelta = Delta.fromChanges(
            listOf(
                Change("a", linkedMapOf("v" to 1L), linkedMapOf("v" to 99L)),
                Change("missing", linkedMapOf("v" to 1L), linkedMapOf("v" to 2L)),
            ),
        )
        assertThrows(NoSuchElementException::class.java) { store.applyDelta(badDelta) }
        assertEquals(1L, store.findOne("a")!!["v"])
        assertThrows(IllegalStateException::class.java) {
            store.applyDelta(Delta.fromChanges(listOf(Change.create(linkedMapOf("id" to "a", "parent_id" to "")))))
        }

        // HashTree rejects orphans, cycles, and keeps failed cleanup retryable.
        val orphanStore = InMemoryStore().apply {
            insertOne(linkedMapOf("id" to "orphan", "parent_id" to "ghost"))
        }
        assertThrows(HangingSubtreesError::class.java) { HashTree.buildHashTree(orphanStore) }

        store.insertOne(linkedMapOf("id" to "child", "parent_id" to "a"))
        store.insertOne(linkedMapOf("id" to "leaf", "parent_id" to ""))
        val tree = HashTree.buildHashTree(store)
        tree.removeNode(tree.nodes["leaf"]!!)
        tree.removeNode(tree.nodes["a"]!!)
        assertThrows(IllegalStateException::class.java) { tree.deleteNodesMarkedForRemoval() }
        // Marking `child` removed allows the retry to succeed cleanly.
        tree.removeNode(tree.nodes["child"]!!)
        tree.deleteNodesMarkedForRemoval()
        tree.updateRootHash()
        assertEquals(HashTree.buildHashTree(InMemoryStore()).rootHash(), tree.rootHash())

        // Bounded deframer rejects absurd chunk count / mismatch, notifies onError, and suppresses zombie retries.
        val got = ArrayList<String>()
        val errors = ArrayList<String>()
        val deframer = DataChannelTextDeframer(
            maxChunksPerMessage = 4,
            maxAssembledChars = 64,
            maxInFlightMessages = 2,
            onError = { errors.add(it) },
        ) {
            got.add(it)
        }
        deframer.push("\u001ES:evil:0/2147483647:boom")
        deframer.push("\u001ES:m1:0/2:aaa")
        deframer.push("\u001ES:m1:1/3:bbb")
        deframer.push("\u001ES:m1:0/1:ccc")
        deframer.push("\u001ES:m2:0/2:ddd")
        deframer.push("\u001ES:m2:0/1:eee")
        assertTrue(got.isEmpty())
        assertEquals(3, errors.size)
        // Sender enforces matching bounds.
        assertThrows(IllegalArgumentException::class.java) {
            SyncEngine.frameText("x".repeat(900), messageId = "big", chunkSize = 256, maxChunksPerMessage = 3)
        }

        // Contextual Final_Sigma matches Python/Node.
        assertEquals("aς-a", PortablePath.canonicalKey("AΣ-A"))
        assertNull(PortablePath.checkPortableName("hello.txt"))
        assertEquals("reserved", PortablePath.checkPortableName("CON.txt"))
    }

    @Test
    fun otSyncSessionRejectsMalformedSnapshotAndPreservesEffectiveDeltaOnRebase() {
        val authStore = InMemoryStore()
        authStore.insertOne(
            linkedMapOf("id" to "n1", "parent_id" to "", "title" to "init", "body" to "hello"),
        )
        val auth = OtSyncSession(authStore, SyncRole.AUTHORITY)
        val rxStore = InMemoryStore()
        val rx = OtSyncSession(rxStore, SyncRole.RECEIVER)

        val fullStateJson = JsonCodec.canonicalJson(auth.buildFullStateFrame())
        rx.receiveFrame(JsonCodec.parseObject(fullStateJson))

        // Malformed snapshot (fractional schema_version or bad entity) must NOT erase live receiver state.
        assertThrows(IllegalArgumentException::class.java) {
            rx.receiveFrame(
                linkedMapOf("type" to "full_state", "seq" to 5L, "schema_version" to 1.5, "entities" to emptyList<Any?>()),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            rx.receiveFrame(
                linkedMapOf("type" to "full_state", "seq" to 5L, "schema_version" to 1L, "entities" to listOf("bad")),
            )
        }
        assertEquals("init", rxStore.findOne("n1")!!["title"])

        // Concurrent stale-reverse local delete vs authority update must NOT resurrect stale fields.
        val authFrame = auth.applyAndPushLocalDelta(
            Delta.fromChanges(listOf(Change("n1", linkedMapOf("title" to "init"), linkedMapOf("title" to "srv")))),
        )
        val staleReverseDelete = Delta.fromChanges(
            listOf(Change("n1", linkedMapOf("id" to "n1", "parent_id" to "", "title" to "STALE", "body" to "STALE"), linkedMapOf())),
        )
        val clientFrame = rx.applyAndPushLocalDelta(staleReverseDelete)
        // Deliver in FIFO wire order: authority sent authFrame before acking clientFrame.
        val ackForClient = auth.receiveFrame(clientFrame)
        val ackForAuth = rx.receiveFrame(authFrame)
        for (a in ackForClient) rx.receiveFrame(a)
        for (a in ackForAuth) auth.receiveFrame(a)

        assertEquals(HashTree.buildHashTree(authStore).rootHash(), HashTree.buildHashTree(rxStore).rootHash())
        assertEquals("srv", rxStore.findOne("n1")!!["title"])
        assertEquals("hello", rxStore.findOne("n1")!!["body"])
    }
}
