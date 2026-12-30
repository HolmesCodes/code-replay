package recorder

import java.io.FilterOutputStream
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.util.Base64

internal class ReplayError(message: String) : Exception(message)

internal object ReplayPage {
    private const val MARKER = "<!--RECORDINGS-->"
    private const val MAX_COMPRESSED = 96L * 1024 * 1024

    fun standalone(): Path {
        // The bundled demo contains no project data. This works even before the first session.
        val temp = Files.createTempFile("code-replay-player-", ".html")
        temp.toFile().deleteOnExit()
        checkNotNull(javaClass.getResourceAsStream("/player.html")).use { stream ->
            Files.newOutputStream(temp, NOFOLLOW_LINKS).use { stream.copyTo(it) }
        }
        return temp
    }

    fun current(paths: RecordingPaths, relative: String): Path {
        val mirrored = paths.fileHistory(relative)
        val compact = paths.history().filter { it.fileName.toString().endsWith("-compact" + RecorderMetadata.SUFFIX) }
        if (compact.isEmpty()) return create(paths, mirrored, "current")
        val dir = paths.folder.resolve("player")
        paths.ensureDirectory(dir)
        val temp = Files.createTempFile(dir, "current-", ".part")
        return try {
            val found = FileProjection(relative).write(compact, temp)
            create(paths, if (found) mirrored + listOf(temp) else mirrored, "current")
        } finally {
            Files.deleteIfExists(temp)
        }
    }

    /** Only base64 enters the HTML, never file names or user-supplied source markup. */
    fun create(paths: RecordingPaths, inputs: List<Path>, name: String): Path {
        if (inputs.isEmpty()) throw ReplayError("No recordings yet. Start recording and edit a project file.")
        var remaining = MAX_COMPRESSED
        for (file in inputs) {
            paths.ensureDirectory(file.parent)
            if (!Files.isRegularFile(file, NOFOLLOW_LINKS)) throw ReplayError("There is no recording for this file yet.")
            remaining -= Files.size(file)
            if (remaining < 0) throw ReplayError("History exceeds 96 MiB. Choose Open Offline Player and drop fewer logs from the sessions folder.")
        }

        val template = checkNotNull(javaClass.getResourceAsStream("/player.html")).bufferedReader().use { it.readText() }
        check(MARKER in template)
        val folder = paths.folder.resolve("player")
        paths.ensureDirectory(folder)
        val output = folder.resolve("$name.replay.html")
        val temp = Files.createTempFile(folder, "preview-", ".tmp")
        try {
            Files.newOutputStream(temp, NOFOLLOW_LINKS).buffered().use { out ->
                out.write(template.substringBefore(MARKER).toByteArray())
                val target = object : FilterOutputStream(out) {
                    override fun write(bytes: ByteArray, offset: Int, length: Int) = out.write(bytes, offset, length)
                    override fun close() = flush()
                }
                for (file in inputs) {
                    Base64.getEncoder().wrap(target).use { encoder ->
                        Files.newInputStream(file, NOFOLLOW_LINKS).use { it.copyTo(encoder) }
                    }
                    out.write(10)
                }
                out.write(template.substringAfter(MARKER).toByteArray())
            }
            return retryFileAccess { Files.move(temp, output, REPLACE_EXISTING) }
        } finally {
            Files.deleteIfExists(temp)
        }
    }
}
