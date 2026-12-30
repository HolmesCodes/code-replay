package recorder

import java.io.Writer

/**
 * Stream directly into the UTF-8 gzip writer. A snapshot contains both old and new text,
 * so building a single escaped JSON string first could allocate many times the file size.
 */
internal class RecordingJson(private val writer: Writer) {
    private val chars = CharArray(8192)
    private var used = 0

    fun writeBatch(events: List<Fields>) {
        for (fields in events) {
            write(fields)
            put('\n')
        }
        drain()
    }

    private fun drain() {
        writer.write(chars, 0, used)
        used = 0
    }

    private fun put(c: Char) {
        if (used == chars.size) drain()
        chars[used++] = c
    }

    private fun literal(value: String) {
        for (c in value) put(c)
    }

    private fun quote(value: CharSequence) {
        put('"')
        for (c in value) {
            when (c) {
                '"', '\\' -> { put('\\'); put(c) }
                '\n' -> literal("\\n")
                '\r' -> literal("\\r")
                '\t' -> literal("\\t")
                else -> if (c < ' ' || c.isSurrogate()) {
                    // A UTF-16 context boundary can split a surrogate pair. Preserve each code unit.
                    literal("\\u")
                    for (shift in 12 downTo 0 step 4) put("0123456789abcdef"[(c.code ushr shift) and 15])
                } else put(c)
            }
        }
        put('"')
    }

    private fun write(value: Any?) {
        when (value) {
            is Map<*, *> -> {
                put('{')
                value.entries.forEachIndexed { index, (key, item) ->
                    if (index != 0) put(',')
                    quote(key as String)
                    put(':')
                    write(item)
                }
                put('}')
            }
            is List<*> -> {
                put('[')
                value.forEachIndexed { index, item ->
                    if (index != 0) put(',')
                    write(item)
                }
                put(']')
            }
            is CharSequence -> quote(value)
            is Double -> literal(if (value.isFinite()) value.toString() else "null")
            is Float -> literal(if (value.isFinite()) value.toString() else "null")
            null, is Boolean, is Number -> literal(value.toString())
            else -> error("Unsupported recorder field type")
        }
    }
}
