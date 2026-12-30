package recorder

import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.WRITE
import java.security.MessageDigest
import java.util.HexFormat
import java.util.zip.ZipEntry
import java.util.zip.ZipFile

/** Restore into a private staging folder. No archive-supplied scripts or previews are installed. */
internal object RecordingRestore {
    private const val MANIFEST = "SHA256SUMS"
    private const val MAX_MANIFEST = 16 * 1024 * 1024
    private val extras = setOf("recordings/.gitignore", "README.txt", "player.html")
    private val logDirectories = setOf("sessions", "files", "segments")

    /** Read a newly created ZIP through the same checks that a future restore will use. */
    fun verify(source: Path, originals: Map<String, String>) {
        readArchive(source, null, originals)
    }

    fun restore(paths: RecordingPaths, source: Path): Int {
        requireAbsent(paths)
        val stage = Files.createTempDirectory(paths.folder.parent, ".replay-restore-")
        try {
            Files.writeString(stage.resolve(".gitignore"), "*\n", CREATE_NEW)
            val restored = readArchive(source, stage)
            requireAbsent(paths)
            // Default move never requests replacement. Staging and history are on the same filesystem.
            retryFileAccess { Files.move(stage, paths.folder) }
            return restored
        } finally {
            if (Files.exists(stage, NOFOLLOW_LINKS)) {
                Files.walk(stage).use { files -> files.sorted(Comparator.reverseOrder()).forEach(Files::deleteIfExists) }
            }
        }
    }

    private fun readArchive(source: Path, stage: Path?, originals: Map<String, String>? = null): Int {
        return ZipFile(source.toFile()).use { archive ->
            val expected = manifest(archive)
            if (originals != null && originals != expected) invalid()
            if (archive.size() != expected.size + 1) invalid()
            val seen = hashSetOf<String>()
            val remaining = stage?.let { Files.getFileStore(it).usableSpace }
            val buffer = ByteArray(65536)
            var total = 0L
            var count = 0
            for (entry in archive.entries()) {
                if (!seen.add(entry.name)) invalid()
                if (entry.name == MANIFEST) continue
                val hash = expected[entry.name] ?: invalid()
                if (entry.isDirectory || entry.size < 0 || entry.compressedSize < 0) invalid()
                // Log entries are already gzip-compressed. Even repeated headers need little ZIP deflation.
                if (entry.size > 1024 * 1024 && entry.compressedSize < entry.size / 100) invalid()
                total = Math.addExact(total, entry.size)
                if (remaining != null && total > remaining) throw ReplayError("Insufficient space to restore this backup.")
                val path = if (entry.name in extras) null else logPath(entry.name)
                copyVerified(archive, entry, if (path == null) null else stage?.resolve(path), hash, buffer)
                if (path != null) count++
            }
            if (count == 0) invalid()
            count
        }
    }

    private fun requireAbsent(paths: RecordingPaths) {
        if (Files.exists(paths.folder, NOFOLLOW_LINKS)) {
            throw ReplayError("This project already has a .code-recordings folder. Restore to an empty project or open the player in the backup.")
        }
    }

    private fun manifest(archive: ZipFile): Map<String, String> {
        val entry = archive.getEntry(MANIFEST) ?: invalid()
        if (entry.size !in 1..MAX_MANIFEST.toLong()) invalid()
        val bytes = archive.getInputStream(entry).use { it.readNBytes(entry.size.toInt() + 1) }
        if (bytes.size.toLong() != entry.size) invalid()
        val result = mutableMapOf<String, String>()
        for (line in bytes.toString(Charsets.UTF_8).lineSequence()) {
            if (line.isEmpty()) continue
            if (line.length < 67 || !line.startsWith("  ", 64)) invalid()
            val name = line.substring(66)
            if (name == MANIFEST || result.put(name, line.substring(0, 64)) != null) invalid()
        }
        if (!result.keys.containsAll(extras)) invalid()
        return result
    }

    private fun logPath(name: String): Path {
        val parts = name.split('/')
        if (parts.size < 3 || parts[0] != "recordings" || parts[1] !in logDirectories ||
            !name.endsWith(RecorderMetadata.SUFFIX) || !isPortableRelativePath(name)) invalid()
        val relative = Path.of(name.removePrefix("recordings/"))
        if (relative.isAbsolute || relative.normalize() != relative) invalid()
        return relative
    }

    private fun copyVerified(archive: ZipFile, entry: ZipEntry, output: Path?, expected: String, buffer: ByteArray) {
        val hash = MessageDigest.getInstance("SHA-256")
        if (output != null) Files.createDirectories(output.parent)
        archive.getInputStream(entry).use { input ->
            output?.let { Files.newOutputStream(it, CREATE_NEW, NOFOLLOW_LINKS) }.use { file ->
                var bytes = 0L
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    bytes += n
                    if (bytes > entry.size) invalid()
                    hash.update(buffer, 0, n)
                    file?.write(buffer, 0, n)
                }
                if (bytes != entry.size || HexFormat.of().formatHex(hash.digest()) != expected) invalid()
            }
        }
        if (output != null) {
            entry.lastModifiedTime?.let { Files.setLastModifiedTime(output, it) }
            FileChannel.open(output, WRITE, NOFOLLOW_LINKS).use { it.force(true) }
        }
    }

    private fun invalid(): Nothing = throw ReplayError("Incomplete or invalid Code Replay backup. No history was replaced.")
}
