package com.sivkit.core

import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction

/**
 * Strict RFC 8259 JSON parser + RFC 8785 JSON Canonicalization Scheme (JCS) serializer.
 *
 * Preserves exact field presence vs explicit `null`, rejects unpaired UTF-16 surrogates
 * per RFC 8785 §3.2.2.2, and formats numbers identically to ECMAScript `Number.toString()`.
 */
object JsonCodec {
    fun parse(text: String): Any? {
        val parser = Parser(text)
        val value = parser.parseValue()
        parser.skipWhitespace()
        if (!parser.isEnd()) {
            throw IllegalArgumentException("Unexpected trailing JSON at position ${parser.pos}")
        }
        return value
    }

    @Suppress("UNCHECKED_CAST")
    fun parseObject(text: String): MutableMap<String, Any?> {
        val value = parse(text)
        if (value !is MutableMap<*, *>) {
            throw IllegalArgumentException("Expected JSON object")
        }
        return value as MutableMap<String, Any?>
    }

    @Suppress("UNCHECKED_CAST")
    fun parseArray(text: String): MutableList<Any?> {
        val value = parse(text)
        if (value !is MutableList<*>) {
            throw IllegalArgumentException("Expected JSON array")
        }
        return value as MutableList<Any?>
    }

    fun deepCopy(value: Any?): Any? = when (value) {
        null, is Boolean, is String, is Number -> value
        is List<*> -> {
            val out = ArrayList<Any?>(value.size)
            for (item in value) out.add(deepCopy(item))
            out
        }
        is Map<*, *> -> {
            val out = LinkedHashMap<String, Any?>(value.size)
            for ((k, v) in value) out[k.toString()] = deepCopy(v)
            out
        }
        else -> throw IllegalArgumentException("Unsupported JSON value type: ${value::class.java.name}")
    }

    fun jsonEquals(a: Any?, b: Any?): Boolean {
        if (a === b) return true
        if (a == null || b == null) return false
        if (a is Boolean && b is Boolean) return a == b
        if (a is String && b is String) return a == b
        if (a is Number && b is Number) {
            return a.toDouble() == b.toDouble()
        }
        if (a is List<*> && b is List<*>) {
            if (a.size != b.size) return false
            for (i in a.indices) {
                if (!jsonEquals(a[i], b[i])) return false
            }
            return true
        }
        if (a is Map<*, *> && b is Map<*, *>) {
            if (a.size != b.size) return false
            for ((k, va) in a) {
                if (!b.containsKey(k)) return false
                if (!jsonEquals(va, b[k])) return false
            }
            return true
        }
        return false
    }

    /** Reject unpaired UTF-16 surrogates so UTF-8 encoding is lossless and injective. */
    fun requireValidUnicode(s: String) {
        var i = 0
        val len = s.length
        while (i < len) {
            val c = s[i]
            if (Character.isHighSurrogate(c)) {
                if (i + 1 >= len || !Character.isLowSurrogate(s[i + 1])) {
                    throw IllegalArgumentException("Unpaired high surrogate at index $i")
                }
                i += 2
            } else if (Character.isLowSurrogate(c)) {
                throw IllegalArgumentException("Unpaired low surrogate at index $i")
            } else {
                i += 1
            }
        }
    }

    /** Strict UTF-8 encoding that throws on unpaired surrogates instead of replacing with '?'. */
    fun encodeUtf8Strict(s: String): ByteArray {
        requireValidUnicode(s)
        val encoder = Charsets.UTF_8.newEncoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        val buf: ByteBuffer = encoder.encode(CharBuffer.wrap(s))
        val bytes = ByteArray(buf.remaining())
        buf.get(bytes)
        return bytes
    }

    /**
     * Format a finite IEEE-754 double identically to ES6 `Number.toString()` / RFC 8785.
     */
    fun numberToEs6(value: Double): String {
        if (!value.isFinite()) {
            throw IllegalArgumentException("Invalid JSON number: $value")
        }
        if (value == 0.0) return "0"

        val negative = value < 0.0
        val absVal = if (negative) -value else value
        // Java Double.toString specifies "4.9E-324" for MIN_VALUE (requiring >= 1 fractional digit),
        // while ES6 / RFC 8785 Appendix B specifies "5e-324" (shortest decimal rounding back to MIN_VALUE).
        if (absVal == Double.MIN_VALUE) {
            return if (negative) "-5e-324" else "5e-324"
        }

        val raw = absVal.toString()
        val ePos = raw.indexOf('E')
        val digits: String
        val exp: Int
        if (ePos >= 0) {
            val mantissa = raw.substring(0, ePos)
            exp = raw.substring(ePos + 1).toInt()
            val dot = mantissa.indexOf('.')
            val rawDigits = if (dot >= 0) {
                mantissa.substring(0, dot) + mantissa.substring(dot + 1)
            } else {
                mantissa
            }
            digits = rawDigits.trimEnd('0')
        } else {
            val dot = raw.indexOf('.')
            if (dot < 0) {
                digits = raw.trimEnd('0')
                exp = raw.length - 1
            } else {
                val intPart = raw.substring(0, dot)
                val fracPart = raw.substring(dot + 1)
                if (intPart == "0") {
                    var leadingZeros = 0
                    while (leadingZeros < fracPart.length && fracPart[leadingZeros] == '0') {
                        leadingZeros++
                    }
                    digits = fracPart.substring(leadingZeros).trimEnd('0')
                    exp = -(leadingZeros + 1)
                } else {
                    digits = (intPart + fracPart).trimEnd('0')
                    exp = intPart.length - 1
                }
            }
        }

        val sign = if (negative) "-" else ""
        return when {
            exp in 0..20 -> {
                val k = digits.length
                val n = exp + 1
                if (k <= n) {
                    sign + digits + "0".repeat(n - k)
                } else {
                    sign + digits.substring(0, n) + "." + digits.substring(n)
                }
            }
            exp in -6..-1 -> {
                sign + "0." + "0".repeat(-exp - 1) + digits
            }
            else -> {
                val mantissa = if (digits.length == 1) digits else digits[0] + "." + digits.substring(1)
                val expSign = if (exp >= 0) "+" else ""
                "$sign${mantissa}e$expSign$exp"
            }
        }
    }

    fun canonicalJson(value: Any?): String {
        val sb = StringBuilder()
        writeCanonical(value, sb)
        return sb.toString()
    }

    private fun writeCanonical(value: Any?, sb: StringBuilder) {
        when (value) {
            null -> sb.append("null")
            is Boolean -> sb.append(if (value) "true" else "false")
            is String -> writeJsonString(value, sb)
            is Number -> sb.append(numberToEs6(value.toDouble()))
            is List<*> -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    writeCanonical(value[i], sb)
                }
                sb.append(']')
            }
            is Map<*, *> -> {
                sb.append('{')
                val keys = value.keys.map { it.toString() }.sorted()
                var first = true
                for (key in keys) {
                    if (!first) sb.append(',')
                    first = false
                    writeJsonString(key, sb)
                    sb.append(':')
                    writeCanonical(value[key], sb)
                }
                sb.append('}')
            }
            else -> throw IllegalArgumentException("Object of type ${value::class.java.name} is not JSON serializable")
        }
    }

    private fun writeJsonString(s: String, sb: StringBuilder) {
        requireValidUnicode(s)
        sb.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u")
                        sb.append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    private class Parser(private val s: String) {
        var pos = 0
        private val len = s.length

        fun isEnd(): Boolean = pos >= len

        fun skipWhitespace() {
            while (pos < len) {
                when (s[pos]) {
                    ' ', '\t', '\r', '\n' -> pos++
                    else -> return
                }
            }
        }

        fun parseValue(): Any? {
            skipWhitespace()
            if (pos >= len) throw IllegalArgumentException("Unexpected end of JSON")
            return when (s[pos]) {
                '{' -> parseObject()
                '[' -> parseArray()
                '"' -> parseString()
                't' -> {
                    expectLiteral("true")
                    true
                }
                'f' -> {
                    expectLiteral("false")
                    false
                }
                'n' -> {
                    expectLiteral("null")
                    null
                }
                '-', in '0'..'9' -> parseNumber()
                else -> throw IllegalArgumentException("Unexpected char '${s[pos]}' at $pos")
            }
        }

        private fun parseObject(): MutableMap<String, Any?> {
            pos++ // '{'
            val map = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (pos < len && s[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWhitespace()
                if (pos >= len || s[pos] != '"') {
                    throw IllegalArgumentException("Expected string key at $pos")
                }
                val key = parseString()
                skipWhitespace()
                if (pos >= len || s[pos] != ':') {
                    throw IllegalArgumentException("Expected ':' at $pos")
                }
                pos++
                val value = parseValue()
                map[key] = value
                skipWhitespace()
                if (pos >= len) throw IllegalArgumentException("Unterminated object")
                when (s[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return map
                    }
                    else -> throw IllegalArgumentException("Expected ',' or '}' at $pos")
                }
            }
        }

        private fun parseArray(): MutableList<Any?> {
            pos++ // '['
            val list = ArrayList<Any?>()
            skipWhitespace()
            if (pos < len && s[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                list.add(parseValue())
                skipWhitespace()
                if (pos >= len) throw IllegalArgumentException("Unterminated array")
                when (s[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return list
                    }
                    else -> throw IllegalArgumentException("Expected ',' or ']' at $pos")
                }
            }
        }

        private fun parseString(): String {
            pos++ // opening '"'
            val sb = StringBuilder()
            while (pos < len) {
                val ch = s[pos++]
                when (ch) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        if (pos >= len) throw IllegalArgumentException("Unterminated escape")
                        when (val esc = s[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > len) throw IllegalArgumentException("Invalid \\u escape at $pos")
                                val hex = s.substring(pos, pos + 4)
                                pos += 4
                                sb.append(hex.toInt(16).toChar())
                            }
                            else -> throw IllegalArgumentException("Invalid escape '\\$esc' at ${pos - 1}")
                        }
                    }
                    else -> {
                        if (ch.code < 0x20) {
                            throw IllegalArgumentException("Unescaped control char in string at ${pos - 1}")
                        }
                        sb.append(ch)
                    }
                }
            }
            throw IllegalArgumentException("Unterminated string")
        }

        private fun parseNumber(): Number {
            val start = pos
            if (s[pos] == '-') pos++
            if (pos >= len) throw IllegalArgumentException("Invalid number at $start")
            if (s[pos] == '0') {
                pos++
            } else if (s[pos] in '1'..'9') {
                while (pos < len && s[pos] in '0'..'9') pos++
            } else {
                throw IllegalArgumentException("Invalid number at $start")
            }
            var isFloat = false
            if (pos < len && s[pos] == '.') {
                isFloat = true
                pos++
                if (pos >= len || s[pos] !in '0'..'9') {
                    throw IllegalArgumentException("Invalid fractional number at $start")
                }
                while (pos < len && s[pos] in '0'..'9') pos++
            }
            if (pos < len && (s[pos] == 'e' || s[pos] == 'E')) {
                isFloat = true
                pos++
                if (pos < len && (s[pos] == '+' || s[pos] == '-')) pos++
                if (pos >= len || s[pos] !in '0'..'9') {
                    throw IllegalArgumentException("Invalid exponent at $start")
                }
                while (pos < len && s[pos] in '0'..'9') pos++
            }
            val token = s.substring(start, pos)
            if (!isFloat) {
                val asLong = token.toLongOrNull()
                if (asLong != null && asLong in -9007199254740991L..9007199254740991L) {
                    return asLong
                }
            }
            val d = token.toDouble()
            if (!d.isFinite()) throw IllegalArgumentException("Out-of-range JSON number: $token")
            return d
        }

        private fun expectLiteral(lit: String) {
            if (!s.startsWith(lit, pos)) {
                throw IllegalArgumentException("Expected '$lit' at $pos")
            }
            pos += lit.length
        }
    }
}

fun canonicalJson(value: Any?): String = JsonCodec.canonicalJson(value)
