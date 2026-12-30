package recorder

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.channels.FileChannel
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.READ
import java.util.zip.CRC32
import java.util.zip.DataFormatException
import java.util.zip.Inflater

/**
 * Only extend a per-file mirror if it ends in a complete member from a known writer.
 * The authoritative project session always uses CREATE_NEW. This bounded tail check
 * avoids reading years of history when a tab is opened. Full validation happens on replay.
 */
internal object HistoryTail {
    private const val WINDOW = 256 * 1024
    private const val MAX_OUTPUT = 16 * 1024 * 1024
    private const val TRAILER = 8
    private const val HEADER = 10

    fun canAppend(path: Path): Boolean = FileChannel.open(path, READ, NOFOLLOW_LINKS).use { channel ->
        val size = channel.size()
        if (size <= HEADER + TRAILER) return false
        val bytes = ByteArray(minOf(size, WINDOW.toLong()).toInt())
        channel.position(size - bytes.size)
        val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        while (buffer.hasRemaining()) if (channel.read(buffer) < 0) return false
        val expectedBytes = buffer.getInt(bytes.size - 4)
        if (expectedBytes !in 1..MAX_OUTPUT) return false
        // JVM GZIPOutputStream writes a ten-byte header without optional fields.
        // Foreign or very large tails stay untouched. A new segment is safer than guessing.
        for (i in bytes.size - HEADER - TRAILER downTo 0) {
            if (buffer.getInt(i) == 0x00088b1f && buffer.getInt(i + 4) == 0) {
                if (completeMember(bytes, i + HEADER, expectedBytes, buffer.getInt(bytes.size - TRAILER))) return true
            }
        }
        false
    }

    private fun completeMember(bytes: ByteArray, start: Int, expectedBytes: Int, checksum: Int): Boolean {
        val inflater = Inflater(true)
        val crc = CRC32()
        val block = ByteArray(8192)
        // The last line is small even when an older release batched it with a large edit.
        val tail = ByteArray(minOf(expectedBytes, 4096))
        try {
            inflater.setInput(bytes, start, bytes.size - start)
            while (!inflater.finished()) {
                val n = inflater.inflate(block)
                if (n == 0 && !inflater.finished() || inflater.bytesWritten > expectedBytes) return false
                crc.update(block, 0, n)
                val tailEnd = inflater.bytesWritten.toInt() - (expectedBytes - tail.size)
                if (tailEnd > 0) {
                    val count = minOf(n, tailEnd)
                    block.copyInto(tail, tailEnd - count, n - count, n)
                }
            }
            if (inflater.remaining != TRAILER || crc.value.toInt() != checksum ||
                inflater.bytesWritten != expectedBytes.toLong()) return false
            val end = tail.toString(Charsets.UTF_8)
            val row = end.removeSuffix("\n").substringAfterLast('\n')
            return end.endsWith('\n') && row.startsWith("{\"schemaVersion\":2,") &&
                row.contains("\"type\":\"sessionEnd\",") && row.endsWith('}')
        } catch (_: DataFormatException) {
            return false
        } finally {
            inflater.end()
        }
    }
}
