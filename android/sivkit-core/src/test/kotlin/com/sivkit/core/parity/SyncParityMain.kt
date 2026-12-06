package com.sivkit.core.parity

import com.sivkit.core.DataChannelTextDeframer
import com.sivkit.core.Delta
import com.sivkit.core.HashTree
import com.sivkit.core.InMemoryStore
import com.sivkit.core.JsonCodec
import com.sivkit.core.OtSyncSession
import com.sivkit.core.SyncEngine
import com.sivkit.core.SyncRole
import java.io.File
import kotlin.system.exitProcess

/**
 * Sync & OT parity runner — Kotlin/Android side.
 * Serializes every wire frame through canonical JSON + strict parsing so wire
 * encoding/decoding, ACKs, and sequences are exercised end-to-end.
 */
object SyncParityMain {
    @Suppress("UNCHECKED_CAST")
    private fun runSessionCase(testCase: Map<String, Any?>): String {
        val authStore = InMemoryStore()
        for (ent in (testCase["initial_entities"] as List<Any?>)) {
            authStore.insertOne(ent as Map<String, Any?>)
        }
        val rxStore = InMemoryStore()

        val auth = OtSyncSession(authStore, SyncRole.AUTHORITY)
        val rx = OtSyncSession(rxStore, SyncRole.RECEIVER)

        // Handshake through actual JSON wire serialization.
        val fullStateWire = JsonCodec.canonicalJson(auth.buildFullStateFrame())
        rx.receiveFrame(JsonCodec.parseObject(fullStateWire))

        val toRx = ArrayDeque<String>()
        val toAuth = ArrayDeque<String>()

        for (rawStep in (testCase["steps"] as List<Any?>)) {
            val step = rawStep as Map<String, Any?>
            when (val op = step["op"]?.toString()) {
                "authority_edit" -> {
                    val d = Delta.fromWireMap(step["delta"] as Map<String, Any?>)
                    toRx.addLast(JsonCodec.canonicalJson(auth.applyAndPushLocalDelta(d)))
                }
                "receiver_edit" -> {
                    val d = Delta.fromWireMap(step["delta"] as Map<String, Any?>)
                    toAuth.addLast(JsonCodec.canonicalJson(rx.applyAndPushLocalDelta(d)))
                }
                "deliver_to_receiver" -> {
                    val count = (step["count"] as Number).toInt()
                    repeat(count) {
                        val wire = toRx.removeFirstOrNull() ?: return@repeat
                        for (reply in rx.receiveFrame(JsonCodec.parseObject(wire))) {
                            toAuth.addLast(JsonCodec.canonicalJson(reply))
                        }
                    }
                }
                "deliver_to_authority" -> {
                    val count = (step["count"] as Number).toInt()
                    repeat(count) {
                        val wire = toAuth.removeFirstOrNull() ?: return@repeat
                        for (reply in auth.receiveFrame(JsonCodec.parseObject(wire))) {
                            toRx.addLast(JsonCodec.canonicalJson(reply))
                        }
                    }
                }
                else -> throw IllegalArgumentException("Unknown step op: $op")
            }
        }

        // Drain remaining ACKs and verify all queues & in-flight state settled cleanly.
        repeat(10) {
            var progressed = false
            while (toRx.isNotEmpty()) {
                for (reply in rx.receiveFrame(JsonCodec.parseObject(toRx.removeFirst()))) {
                    toAuth.addLast(JsonCodec.canonicalJson(reply))
                }
                progressed = true
            }
            while (toAuth.isNotEmpty()) {
                for (reply in auth.receiveFrame(JsonCodec.parseObject(toAuth.removeFirst()))) {
                    toRx.addLast(JsonCodec.canonicalJson(reply))
                }
                progressed = true
            }
            if (!progressed) return@repeat
        }

        if (toRx.isNotEmpty() || toAuth.isNotEmpty()) {
            throw AssertionError("Undelivered frames remain: toRx=${toRx.size} toAuth=${toAuth.size}")
        }
        if (rx.pendingInFlightCount() != 0) {
            throw AssertionError("Unacked receiver in-flight deltas remain: ${rx.pendingInFlightCount()}")
        }
        if (auth.receiverAckedSeq != auth.txSeq) {
            throw AssertionError("Authority receiverAckedSeq=${auth.receiverAckedSeq} != txSeq=${auth.txSeq}")
        }
        if (rx.authoritySeq != auth.txSeq) {
            throw AssertionError("Receiver authoritySeq=${rx.authoritySeq} != auth.txSeq=${auth.txSeq}")
        }

        val expected = (testCase["expected_entities"] as List<Any?>)
            .map { it as Map<String, Any?> }
            .sortedBy { it["id"]?.toString() ?: "" }

        val expectedJson = JsonCodec.canonicalJson(expected)
        val authJson = JsonCodec.canonicalJson(authStore.findAllSorted())
        val rxJson = JsonCodec.canonicalJson(rxStore.findAllSorted())
        if (authJson != expectedJson) {
            throw AssertionError("authority mismatch:\n  expected=$expectedJson\n  actual=$authJson")
        }
        if (rxJson != expectedJson) {
            throw AssertionError("receiver mismatch:\n  expected=$expectedJson\n  actual=$rxJson")
        }

        val authHash = HashTree.buildHashTree(authStore).rootHash()
        val rxHash = HashTree.buildHashTree(rxStore).rootHash()
        if (authHash != rxHash) {
            throw AssertionError("hash mismatch: auth=$authHash rx=$rxHash")
        }
        return "$authHash:authTx=${auth.txSeq}:acked=${auth.receiverAckedSeq}:rxAuthSeq=${rx.authoritySeq}"
    }

    private fun runFramingCase(testCase: Map<String, Any?>): String {
        val payload = (testCase["payload"] as? String)
            ?: ("a".repeat((testCase["repeat_prefix_len"] as Number).toInt()) + (testCase["suffix"] as String))
        val chunkSize = (testCase["chunk_size"] as Number).toInt()
        val frames = SyncEngine.frameText(payload, messageId = "1", chunkSize = chunkSize)
        val received = ArrayList<String>()
        val deframer = DataChannelTextDeframer { received.add(it) }
        for (f in frames) deframer.push(f)
        if (received.size != 1 || received[0] != payload) {
            throw AssertionError("framing round-trip failed for ${testCase["name"]}")
        }
        return JsonCodec.canonicalJson(frames)
    }

    @JvmStatic
    @Suppress("UNCHECKED_CAST")
    fun main(args: Array<String>) {
        if (args.isEmpty()) {
            System.err.println("Usage: SyncParityMain <sync-cases.json>")
            exitProcess(2)
        }
        val data = JsonCodec.parseObject(File(args[0]).readText(Charsets.UTF_8))

        for (rawTc in (data["transform_cases"] as List<Any?>)) {
            val tc = rawTc as Map<String, Any?>
            val name = tc["name"]!!.toString()
            var transformed = Delta.fromWireMap(tc["client_delta"] as Map<String, Any?>)
            for (srv in (tc["server_deltas"] as List<Any?>)) {
                transformed = SyncEngine.transformClientDelta(
                    transformed,
                    Delta.fromWireMap(srv as Map<String, Any?>),
                )
            }
            val actual = JsonCodec.canonicalJson(transformed.toWireMap())
            val expected = JsonCodec.canonicalJson(tc["expected"])
            if (actual != expected) {
                throw AssertionError("transform $name mismatch:\n  expected=$expected\n  actual=$actual")
            }
            println("Transform: $name:$actual")
        }

        for (rawSc in (data["session_cases"] as List<Any?>)) {
            val sc = rawSc as Map<String, Any?>
            val name = sc["name"]!!.toString()
            val summary = runSessionCase(sc)
            println("Session: $name:$summary")
        }

        for (rawFc in (data["framing_cases"] as List<Any?>)) {
            val fc = rawFc as Map<String, Any?>
            val name = fc["name"]!!.toString()
            val wire = runFramingCase(fc)
            println("Framing: $name:$wire")
        }

        println("PASS: sync-parity-kt")
    }
}
