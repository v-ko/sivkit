package com.sivkit.core.parity

import com.sivkit.core.Delta
import com.sivkit.core.HashTree
import com.sivkit.core.InMemoryStore
import com.sivkit.core.JsonCodec
import java.io.File
import kotlin.system.exitProcess

/**
 * Hash parity test — Kotlin/Android side.
 * Mirrors `test-parity-py.py` and `test-parity-ts.ts` output format exactly.
 */
object HashParityMain {
    private fun sortedEntityData(items: List<Map<String, Any?>>): List<Map<String, Any?>> =
        items.sortedBy { it["id"]?.toString() ?: "" }

    private fun assertEntityData(
        store: InMemoryStore,
        expected: List<Map<String, Any?>>,
        message: String,
    ) {
        val actual = store.findAllSorted()
        val exp = sortedEntityData(expected)
        if (!JsonCodec.jsonEquals(actual, exp)) {
            throw AssertionError(
                "$message:\n  expected=${JsonCodec.canonicalJson(exp)}\n  actual=${JsonCodec.canonicalJson(actual)}",
            )
        }
    }

    private fun makeStore(entities: List<Map<String, Any?>>): InMemoryStore =
        InMemoryStore().apply { loadData(entities) }

    private fun checkCompositionAndUndo(
        initialState: List<Map<String, Any?>>,
        deltas: List<Delta>,
        sequentialFinalState: List<Map<String, Any?>>,
    ) {
        val squashed = Delta.squashDeltas(deltas)
        val composedStore = makeStore(initialState)
        composedStore.applyDelta(squashed)
        assertEntityData(composedStore, sequentialFinalState, "composed replay differs")

        composedStore.applyDelta(squashed.reversed())
        assertEntityData(
            composedStore,
            initialState,
            "composed inverse does not restore original entity data",
        )

        val undoStore = makeStore(sequentialFinalState)
        for (d in deltas.asReversed()) {
            undoStore.applyDelta(d.copy().reversed())
        }
        assertEntityData(
            undoStore,
            initialState,
            "sequential inverses do not restore original entity data",
        )
    }

    @Suppress("UNCHECKED_CAST")
    private fun runFixture(fixture: Map<String, Any?>) {
        val name = fixture["name"]?.toString() ?: "fixture"
        val initialState = (fixture["entities"] as List<Any?>).map { it as Map<String, Any?> }
        val rawDeltas = (fixture["deltas"] as? List<Any?>) ?: emptyList()
        val deltas = rawDeltas.map { Delta.fromWireMap(it as Map<String, Any?>) }
        val expectedStates = (fixture["expected_states"] as? List<Any?>)?.map { step ->
            (step as List<Any?>).map { it as Map<String, Any?> }
        }

        if (expectedStates != null && expectedStates.size != deltas.size + 1) {
            throw AssertionError("expected_states must include initial state and each replayed state")
        }

        val store = makeStore(initialState)
        val tree = HashTree.buildHashTree(store)

        fun checkStateAndHash(step: Int) {
            if (expectedStates != null) {
                assertEntityData(store, expectedStates[step], "step $step: entity data mismatch")
            }
            val rebuilt = HashTree.buildHashTree(store)
            if (tree.rootHash() != rebuilt.rootHash()) {
                throw AssertionError(
                    "step $step: incremental hash ${tree.rootHash()} differs from rebuild ${rebuilt.rootHash()}",
                )
            }
            println("Checkpoint hash: $name:$step:${tree.rootHash()}")
        }

        println("Case: $name; entities: ${initialState.size}; deltas: ${deltas.size}")
        checkStateAndHash(0)

        for ((idx, delta) in deltas.withIndex()) {
            val step = idx + 1
            store.applyDelta(delta)
            HashTree.updateHashTree(tree, store, delta)
            val isLast = step == deltas.size
            if (expectedStates != null || isLast) {
                checkStateAndHash(step)
            }
        }

        if (fixture["check_composition"] == true) {
            checkCompositionAndUndo(initialState, deltas, store.findAllSorted())
        }

        println("Root hash: ${tree.rootHash()}")
        println("PASS: $name")
    }

    @JvmStatic
    @Suppress("UNCHECKED_CAST")
    fun main(args: Array<String>) {
        if (args.isEmpty()) {
            System.err.println("Usage: HashParityMain <fixture.json>")
            exitProcess(2)
        }
        val text = File(args[0]).readText(Charsets.UTF_8)
        val cases = JsonCodec.parseArray(text)
        var failed = 0
        for (rawCase in cases) {
            val testCase = rawCase as Map<String, Any?>
            try {
                runFixture(testCase)
            } catch (t: Throwable) {
                failed++
                println("FAIL: ${testCase["name"] ?: "fixture"}: ${t::class.java.simpleName}: ${t.message}")
            }
        }
        if (failed > 0) exitProcess(1)
    }
}
