package recorder

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream
import java.io.StringWriter
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

/** Derive the current-file preview without embedding other files from project-only sessions.
 * The v2 writer places document and relativePath before any editor text. Match their exact
 * escaped representation, then stream the rest of the line with bounded memory. */
internal class FileProjection(relativePath: String) {
    private val marker: String

    init {
        val fields = mapOf("document" to relativePath, "relativePath" to relativePath)
        val serialized = StringWriter()
        RecordingJson(serialized).writeBatch(listOf(fields))
        marker = "," + serialized.toString().removePrefix("{").removeSuffix("}\n") + ","
    }

    fun write(sessions: List<Path>, target: Path): Boolean {
        var found = false
        try {
            GZIPOutputStream(Files.newOutputStream(target, NOFOLLOW_LINKS).buffered(), 65536).use { output ->
                for (file in sessions) {
                    Files.newInputStream(file, NOFOLLOW_LINKS).buffered(65536).use { raw ->
                        GZIPInputStream(raw, 65536).use { if (copy(it, output)) found = true }
                    }
                }
            }
        } catch (_: IOException) {
            throw ReplayError("Cannot read a compact session. Open its original log in the offline player to recover complete blocks.")
        }
        return found
    }

    private fun copy(input: GZIPInputStream, out: OutputStream): Boolean {
        val data = ByteArray(65536)
        val prefix = ByteArrayOutputStream(1024)
        var meta: ByteArray? = null
        var matched = false
        var copying = false
        var decided = false
        while (true) {
            val size = input.read(data)
            if (size < 0) break
            var start = 0
            while (start < size) {
                var end = start
                while (end < size && data[end++] != 10.toByte()) Unit
                val complete = data[end - 1] == 10.toByte()
                if (!decided) {
                    prefix.write(data, start, end - start)
                    if (complete || prefix.size() >= 65536) {
                        val head = prefix.toString(Charsets.UTF_8)
                        if (!head.startsWith("{\"schemaVersion\":2,")) incompatible()
                        copying = when {
                            ",\"type\":\"sessionMeta\"," in head -> {
                                if (!complete) incompatible()
                                meta = prefix.toByteArray()
                                false
                            }
                            ",\"type\":\"sessionEnd\"," in head -> matched
                            marker in head -> {
                                if (!matched) out.write(meta ?: incompatible())
                                matched = true
                                true
                            }
                            ",\"relativePath\":" in head -> false
                            else -> incompatible()
                        }
                        if (copying) prefix.writeTo(out)
                        prefix.reset()
                        decided = true
                    }
                } else if (copying) out.write(data, start, end - start)
                if (complete) decided = false
                start = end
            }
        }
        if (prefix.size() != 0 || decided) incompatible()
        return matched
    }

    private fun incompatible(): Nothing =
        throw ReplayError("Cannot extract this file from a project recording. Open the full session in the player.")
}
