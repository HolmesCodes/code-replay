package recorder

import java.io.InputStream
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.WRITE
import java.security.MessageDigest
import java.util.HexFormat
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** A user-requested, portable backup. Copy original bytes even from an interrupted session. */
internal object RecordingBackup {
    private const val MANIFEST = "SHA256SUMS"
    private const val IGNORE = "recordings/.gitignore"
    private val roots = listOf("sessions", "files", "segments")

    fun create(paths: RecordingPaths, destination: Path): Int {
        if (!Files.isDirectory(paths.folder, NOFOLLOW_LINKS)) throw ReplayError("This project has no recordings yet.")
        val parent = destination.toAbsolutePath().parent.toRealPath()
        val target = parent.resolve(destination.fileName)
        if (target.startsWith(paths.folder.parent.toRealPath())) {
            throw ReplayError("Choose a private location outside the project to keep the ZIP out of source control.")
        }
        if (Files.exists(target, NOFOLLOW_LINKS)) throw ReplayError("Choose a new ZIP name. Existing backups are kept.")
        return paths.acquireWriter().use {
            if (SessionSync.hasLiveRecordingPeer(paths.folder.parent)) throw RecordingBusy()
            val logs = collectLogs(paths.folder)
            if (logs.isEmpty()) throw ReplayError("This project has no recordings yet.")
            val temp = Files.createTempFile(parent, ".code-replay-", ".part")
            try {
                val hashes = linkedMapOf<String, String>()
                ZipOutputStream(Files.newOutputStream(temp, NOFOLLOW_LINKS).buffered()).use { zip ->
                    val buffer = ByteArray(65536)
                    fun put(name: String, data: InputStream, source: Path? = null) {
                        data.use { input ->
                            val entry = ZipEntry(name)
                            if (source != null) entry.lastModifiedTime = Files.getLastModifiedTime(source, NOFOLLOW_LINKS)
                            zip.putNextEntry(entry)
                            val hash = MessageDigest.getInstance("SHA-256")
                            while (true) {
                                val count = input.read(buffer)
                                if (count < 0) break
                                hash.update(buffer, 0, count)
                                zip.write(buffer, 0, count)
                            }
                            zip.closeEntry()
                            if (name != MANIFEST) hashes[name] = HexFormat.of().formatHex(hash.digest())
                        }
                    }
                    put(IGNORE, "*\n".byteInputStream())
                    put("README.txt", instructions.byteInputStream())
                    put("player.html", checkNotNull(javaClass.getResourceAsStream("/player.html")))
                    zip.setLevel(0) // These entries are already gzip-compressed.
                    for (file in logs) {
                        val relative = paths.folder.relativize(file).joinToString("/")
                        if (!isPortableRelativePath(relative)) throw ReplayError("Unsupported recording file name.")
                        put("recordings/$relative", Files.newInputStream(file, NOFOLLOW_LINKS), file)
                    }
                    val manifest = hashes.entries.joinToString("") { (name, hash) -> "$hash  $name\n" }
                    zip.setLevel(6)
                    put(MANIFEST, manifest.byteInputStream())
                }
                FileChannel.open(temp, WRITE, NOFOLLOW_LINKS).use { it.force(true) }
                RecordingRestore.verify(temp, hashes)
                // Never replace a chosen path, even if a different backup appeared during the copy.
                retryFileAccess { Files.move(temp, target) }
                logs.size
            } finally {
                Files.deleteIfExists(temp)
            }
        }
    }

    private fun collectLogs(folder: Path): List<Path> = buildList {
        for (root in roots) {
            val start = folder.resolve(root)
            if (!Files.exists(start, NOFOLLOW_LINKS)) continue
            if (!Files.isDirectory(start, NOFOLLOW_LINKS)) throw ReplayError("Unexpected recording directory. Check links and permissions.")
            Files.walk(start).use { paths ->
                paths.forEach { path ->
                    if (Files.isSymbolicLink(path)) throw ReplayError("Remove symbolic links from recording folders before backup.")
                    if (path.fileName.toString().endsWith(RecorderMetadata.SUFFIX) && Files.isRegularFile(path, NOFOLLOW_LINKS)) add(path)
                }
            }
        }
    }.sorted()

    private val instructions = """
        Code Replay backup v1
        Private, unencrypted archive. Contains source text, deletions and any recorded keys.

        Extract this ZIP in a private folder. Open player.html and drop the files from
        recordings/sessions onto the player. Open fewer files at a time for large projects.
        For a single file, keep recordings/files and any recordings/segments together.
        The plugin can recreate HTML previews. They are intentionally excluded here.
        SHA256SUMS checks for accidental changes. It does not certify authorship.

        To restore in CLion, open a project without a .code-recordings folder.
        Choose Tools → Code Replay → Restore Recordings… and select this ZIP.
        Your project code and any existing history are left alone.

        Архив не зашифрован и может содержать удалённый код и нажатия клавиш.
        Распакуйте его в личную папку, откройте player.html и перетащите туда файлы
        из recordings/sessions. Для просмотра плагин и интернет не нужны.
        Для восстановления откройте проект без папки .code-recordings, выберите
        Tools → Code Replay → Restore Recordings… и укажите этот ZIP.
        Код проекта и уже существующие записи останутся без изменений.
    """.trimIndent() + "\n"
}
