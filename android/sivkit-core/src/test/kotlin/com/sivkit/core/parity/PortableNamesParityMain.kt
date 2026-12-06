package com.sivkit.core.parity

import com.sivkit.core.JsonCodec
import com.sivkit.core.PortablePath
import java.io.BufferedOutputStream
import java.io.File
import java.io.OutputStreamWriter
import kotlin.system.exitProcess

/**
 * Portable name parity runner — Kotlin/Android side.
 * Mirrors `parity-py.py` and `parity-ts.mts` output format line-for-line.
 */
object PortableNamesParityMain {
    private fun hexKey(text: String): String {
        val key = PortablePath.canonicalKey(text)
        val sb = StringBuilder()
        var i = 0
        while (i < key.length) {
            val cp = key.codePointAt(i)
            if (sb.isNotEmpty()) sb.append(' ')
            sb.append(cp.toString(16))
            i += Character.charCount(cp)
        }
        return sb.toString()
    }

    @JvmStatic
    fun main(args: Array<String>) {
        if (args.isEmpty()) {
            System.err.println("Usage: PortableNamesParityMain <inputs.json>")
            exitProcess(2)
        }
        val rawInputs = JsonCodec.parseArray(File(args[0]).readText(Charsets.UTF_8))
        val writer = OutputStreamWriter(BufferedOutputStream(System.out, 65536), Charsets.UTF_8)

        for (cp in 0 until 0x110000) {
            val label = "U+" + cp.toString(16).uppercase().padStart(4, '0')
            if (Character.getType(cp).toByte() == Character.UNASSIGNED) {
                writer.write("$label\tunassigned\n")
                continue
            }
            val ch = String(Character.toChars(cp))
            val name = PortablePath.checkPortableName(ch) ?: "ok"
            val inName = PortablePath.checkPortableName("a${ch}b") ?: "ok"
            writer.write("$label\t$name\t$inName\t${hexKey(ch)}\n")
        }

        for (i in rawInputs.indices) {
            val text = rawInputs[i] as String
            val name = PortablePath.checkPortableName(text) ?: "ok"
            val path = PortablePath.checkPortablePath(text) ?: "ok"
            writer.write("$i\t$name\t$path\t${hexKey(text)}\n")
        }
        writer.flush()
    }
}
