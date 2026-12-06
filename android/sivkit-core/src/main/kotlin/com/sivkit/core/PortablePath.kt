package com.sivkit.core

import java.text.Normalizer
import java.util.Locale

/**
 * Portable file names: valid on Linux, macOS and Windows.
 * Mirrors Python `sivkit/storage/fs/names.py` and TypeScript `util/portablePath.ts`;
 * verified across all Unicode code points by `tests/portable-names/run.sh`.
 */
object PortablePath {
    const val MAX_PART_BYTES = 255
    const val MAX_PATH_BYTES = 1024
    const val MAX_DEPTH = 32

    private val FORBIDDEN_CHARS = setOf('\\', '<', '>', ':', '"', '|', '?', '*')
    private val ALLOWED_FORMAT_CHARS = setOf(0x200C, 0x200D) // ZWNJ, ZWJ
    private val RESERVED_STEMS: Set<String> = buildSet {
        addAll(listOf("CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"))
        for (device in listOf("COM", "LPT")) {
            for (n in "0123456789¹²³") {
                add("$device$n")
            }
        }
    }

    /**
     * UTF-8 byte length matching Python `encode("utf-8", "surrogatepass")` and JS `TextEncoder`
     * (each lone UTF-16 surrogate counts as 3 bytes).
     */
    private fun utf8ByteLength(text: String): Int {
        var bytes = 0
        var i = 0
        val len = text.length
        while (i < len) {
            val c = text[i]
            if (c.code < 0x80) {
                bytes += 1
                i += 1
            } else if (c.code < 0x800) {
                bytes += 2
                i += 1
            } else if (Character.isHighSurrogate(c) && i + 1 < len && Character.isLowSurrogate(text[i + 1])) {
                bytes += 4
                i += 2
            } else {
                // BMP >= 0x800 or lone surrogate -> 3 bytes
                bytes += 3
                i += 1
            }
        }
        return bytes
    }

    private fun partReason(part: String): String? {
        if (part.isEmpty()) return "empty"
        if (part == "." || part == "..") return "dot"
        if (utf8ByteLength(part) > MAX_PART_BYTES) return "part_length"
        if (!Normalizer.isNormalized(part, Normalizer.Form.NFC)) return "not_nfc"
        for (ch in part) {
            if (ch in FORBIDDEN_CHARS) return "char"
        }
        var i = 0
        val len = part.length
        while (i < len) {
            val cp = part.codePointAt(i)
            val step = Character.charCount(cp)
            val cat = Character.getType(cp).toByte()
            if (
                (cat == Character.CONTROL || cat == Character.FORMAT || cat == Character.SURROGATE) &&
                cp !in ALLOWED_FORMAT_CHARS
            ) {
                return "control"
            }
            i += step
        }
        val last = part[part.length - 1]
        if (last == '.' || last == ' ') return "trailing"
        // Windows ignores spaces before the extension: `CON .txt` is the device too.
        val stem = part.substringBefore('.').trimEnd(' ').uppercase(Locale.ROOT)
        if (stem in RESERVED_STEMS) return "reserved"
        return null
    }

    /** The reason `name` isn't a portable single path part, or null if valid. */
    fun checkPortableName(name: String): String? {
        if ('/' in name) return "char"
        return partReason(name)
    }

    /** The reason `rel` isn't a portable relative `/`-separated path, or null if valid. */
    fun checkPortablePath(rel: String): String? {
        if (rel.isEmpty()) return "empty"
        if (rel.startsWith('/')) return "absolute"
        if (utf8ByteLength(rel) > MAX_PATH_BYTES) return "path_length"
        val parts = rel.split('/')
        if (parts.size > MAX_DEPTH) return "depth"
        for (part in parts) {
            val reason = partReason(part)
            if (reason != null) return reason
        }
        return null
    }

    /**
     * The key under which case-insensitive file systems see `rel` as one name.
     * Matches Python `canonical_key` and TypeScript `canonicalKey`, including
     * Unicode Final_Sigma context (fixing JDK's ConditionalSpecialCasing quirk
     * that treats U+002D hyphen-minus as case-ignorable).
     */
    fun canonicalKey(rel: String): String {
        val nfc1 = Normalizer.normalize(rel, Normalizer.Form.NFC)
        val folded = unicodeLowercase(unicodeLowercase(nfc1).uppercase(Locale.ROOT))
        return Normalizer.normalize(folded, Normalizer.Form.NFC)
    }

    private fun unicodeLowercase(input: String): String {
        if ('Σ' !in input) return input.lowercase(Locale.ROOT)
        val lower = input.lowercase(Locale.ROOT)
        // Walk code points of `input`; only U+03A3 (Σ) has a context-sensitive lowercase.
        // Because Σ -> σ/ς is 1:1 in UTF-16, we can lowercase segments cleanly around each Σ.
        val sb = StringBuilder(lower.length)
        var i = 0
        val len = input.length
        while (i < len) {
            val cp = input.codePointAt(i)
            val step = Character.charCount(cp)
            if (cp == 0x03A3) {
                val isFinal = hasCasedBefore(input, i) && !hasCasedAfter(input, i + step)
                sb.append(if (isFinal) '\u03C2' else '\u03C3')
            } else {
                sb.append(input.substring(i, i + step).lowercase(Locale.ROOT))
            }
            i += step
        }
        return sb.toString()
    }

    private fun isCased(cp: Int): Boolean {
        val type = Character.getType(cp).toByte()
        if (
            type == Character.UPPERCASE_LETTER ||
            type == Character.LOWERCASE_LETTER ||
            type == Character.TITLECASE_LETTER
        ) {
            return true
        }
        // Unicode Other_Lowercase / Other_Uppercase (subset of Lm/Nl/So that have case):
        return Character.toLowerCase(cp) != cp || Character.toUpperCase(cp) != cp
    }

    private fun isCaseIgnorable(cp: Int): Boolean {
        val type = Character.getType(cp).toByte()
        if (
            type == Character.NON_SPACING_MARK ||
            type == Character.ENCLOSING_MARK ||
            type == Character.FORMAT ||
            type == Character.MODIFIER_LETTER ||
            type == Character.MODIFIER_SYMBOL
        ) {
            return true
        }
        // Unicode Word_Break = MidLetter / MidNumLet / Single_Quote (excludes U+002D '-').
        return cp == 0x0027 || cp == 0x002E || cp == 0x003A || cp == 0x00B7 ||
            cp == 0x0387 || cp == 0x055F || cp == 0x05F4 || cp == 0x2018 ||
            cp == 0x2019 || cp == 0x2024 || cp == 0x2027 || cp == 0xFE13 ||
            cp == 0xFE52 || cp == 0xFE55 || cp == 0xFF07 || cp == 0xFF0E || cp == 0xFF1A
    }

    private fun hasCasedBefore(s: String, idx: Int): Boolean {
        var i = idx
        while (i > 0) {
            val cp = s.codePointBefore(i)
            i -= Character.charCount(cp)
            if (isCaseIgnorable(cp)) continue
            return isCased(cp)
        }
        return false
    }

    private fun hasCasedAfter(s: String, idx: Int): Boolean {
        var i = idx
        val len = s.length
        while (i < len) {
            val cp = s.codePointAt(i)
            i += Character.charCount(cp)
            if (isCaseIgnorable(cp)) continue
            return isCased(cp)
        }
        return false
    }
}
