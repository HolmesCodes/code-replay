package recorder

import java.io.FilterOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.WRITE
import java.nio.file.attribute.BasicFileAttributes
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

/** Optional size reduction after the session is durable. Never repack older sessions or shared mirrors.
 * An interrupted copy, busy filesystem or missing atomic rename just keeps the original gzip stream. */
internal object SessionCompression {
    private const val BLOCK = 128 * 1024
    private const val MAX_INPUT = 128 * 1024 * 1024

    fun compact(file: Path, expectedSize: Long, expectedDigest: ByteArray) {
        try {
            val original = attributes(file)
            if (!original.isRegularFile || original.size() != expectedSize || expectedSize > MAX_INPUT) return
            val candidate = Files.createTempFile(file.parent, ".replay-pack-", ".part")
            try {
                Files.newOutputStream(candidate, NOFOLLOW_LINKS).buffered().use { out ->
                    if (!rewrite(file, out).contentEquals(expectedDigest)) return
                }
                if (Files.size(candidate) * 10 >= expectedSize * 9) return
                val check = MessageDigest.getInstance("SHA-256")
                decoded(candidate).use { input ->
                    DigestInputStream(input, check).transferTo(OutputStream.nullOutputStream())
                }
                if (!check.digest().contentEquals(expectedDigest)) return
                FileChannel.open(candidate, WRITE, NOFOLLOW_LINKS).use { it.force(true) }
                val current = attributes(file)
                if (current.fileKey() != original.fileKey() || current.size() != expectedSize ||
                    current.lastModifiedTime() != original.lastModifiedTime() || Thread.currentThread().isInterrupted) return
                Files.move(candidate, file, ATOMIC_MOVE, REPLACE_EXISTING)
            } finally {
                Files.deleteIfExists(candidate)
            }
        } catch (_: IOException) {
            // The session was flushed before this optional optimization.
        } catch (_: UnsupportedOperationException) {
            // No fallback to a non-atomic replacement.
        }
    }

    private fun attributes(path: Path) = Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)

    private fun decoded(path: Path): InputStream {
        val stream = Files.newInputStream(path, NOFOLLOW_LINKS).buffered(65536)
        try {
            return GZIPInputStream(stream, 65536)
        } catch (error: IOException) {
            stream.close()
            throw error
        }
    }

    /** End each independent gzip member on a JSON line boundary for partial recovery. */
    private fun rewrite(file: Path, output: OutputStream): ByteArray {
        val hash = MessageDigest.getInstance("SHA-256")
        val sink = object : FilterOutputStream(output) {
            override fun close() = Unit
            override fun write(bytes: ByteArray, offset: Int, length: Int) = out.write(bytes, offset, length)
        }
        val buffer = ByteArray(32768)
        var total = 0
        var count = 0
        var member: GZIPOutputStream? = null
        try {
            decoded(file).use { input ->
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    total += n
                    if (total > MAX_INPUT || Thread.currentThread().isInterrupted) throw IOException("Compaction cancelled")
                    hash.update(buffer, 0, n)
                    var from = 0
                    while (from < n) {
                        var end = n
                        if (count + n - from >= BLOCK) {
                            end = from + (BLOCK - count).coerceAtLeast(0)
                            while (end < n && buffer[end++] != 10.toByte()) Unit
                        }
                        if (member == null) member = GZIPOutputStream(sink, 32768)
                        member!!.write(buffer, from, end - from)
                        count += end - from
                        if (count >= BLOCK && buffer[end - 1] == 10.toByte()) {
                            member!!.close()
                            member = null
                            count = 0
                        }
                        from = end
                    }
                }
            }
        } finally {
            member?.close()
        }
        return hash.digest()
    }
}
