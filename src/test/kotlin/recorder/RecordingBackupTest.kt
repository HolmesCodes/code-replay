package recorder

import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RecordingBackupTest {
    private val dir = Files.createTempDirectory("backups")
    private val project = Files.createDirectory(dir.resolve("project"))
    private val paths = RecordingPaths(project)
    private val backup = dir.resolve("backup.zip")

    @AfterTest
    fun finish() {
        dir.toFile().deleteRecursively()
    }

    private fun seed(): List<Path> {
        val logs = listOf(
            paths.sessions.resolve("session-source.recording.jsonl.gz"),
            paths.file("src/пример.cpp"),
            paths.segments("src/пример.cpp").resolve("session-extra.recording.jsonl.gz")
        )
        for (file in logs) {
            Files.createDirectories(file.parent)
            Files.write(file, frozen("2.2.0"))
        }
        Files.createDirectories(paths.folder.resolve("player"))
        Files.writeString(paths.folder.resolve("player/current.replay.html"), "stale")
        Files.writeString(paths.folder.resolve("notes.txt"), "not a recording")
        return logs
    }

    @Test
    fun backupPreservesOriginalBytesAndIncludesPortablePlayerAndManifest() {
        val logs = seed()
        assertEquals(3, RecordingBackup.create(paths, backup))
        ZipFile(backup.toFile()).use { archive ->
            fun bytes(name: String) = archive.getInputStream(archive.getEntry(name)).use { it.readBytes() }
            val names = archive.entries().asSequence().map { it.name }.toSet()
            assertEquals(7, names.size)
            assertFalse(names.any { it.contains("stale") || it.contains("notes") || it.contains("current.replay") })
            assertEquals("*\n", bytes("recordings/.gitignore").toString(Charsets.UTF_8))
            val bundled = requireNotNull(javaClass.getResourceAsStream("/player.html")).use { it.readBytes() }
            assertContentEquals(bundled, bytes("player.html"))
            for (file in logs) {
                val name = "recordings/" + paths.folder.relativize(file).joinToString("/")
                assertContentEquals(Files.readAllBytes(file), bytes(name))
            }
            val manifest = bytes("SHA256SUMS").toString(Charsets.UTF_8).trim().lines()
            assertEquals(names - "SHA256SUMS", manifest.map { it.substring(66) }.toSet())
            for (row in manifest) {
                val digest = MessageDigest.getInstance("SHA-256").digest(bytes(row.substring(66)))
                assertEquals(row.take(64), HexFormat.of().formatHex(digest))
            }
        }
    }

    @Test
    fun emptyProjectExistingDestinationAndActiveRecordingNeverGetOverwritten() {
        assertFailsWith<ReplayError> { RecordingBackup.create(paths, backup) }
        assertFalse(Files.exists(backup))
        seed()
        assertFailsWith<ReplayError> { RecordingBackup.create(paths, project.resolve("private.zip")) }
        paths.acquireWriter().use {
            assertFailsWith<RecordingBusy> { RecordingBackup.create(paths, backup) }
        }
        Files.writeString(backup, "previous backup")
        assertFailsWith<ReplayError> { RecordingBackup.create(paths, backup) }
        assertEquals("previous backup", Files.readString(backup))
        assertTrue(Files.list(dir).use { files -> files.noneMatch { it.fileName.toString().endsWith(".part") } })
    }

    @Test
    fun backupDoesNotFollowLinksToOtherFiles() {
        if (System.getProperty("os.name").startsWith("Windows")) return
        seed()
        val outside = Files.writeString(dir.resolve("private"), "not part of this project")
        Files.createSymbolicLink(paths.sessions.resolve("session-link.recording.jsonl.gz"), outside)
        assertFailsWith<ReplayError> { RecordingBackup.create(paths, backup) }
        assertFalse(Files.exists(backup))
        assertEquals("not part of this project", Files.readString(outside))
    }

    @Test
    fun backupsThatCannotBeRestoredAreNotMarkedAsSuccessful() {
        seed()
        val unsafe = paths.folder.resolve("files/old/.git/config.recording.jsonl.gz")
        Files.createDirectories(unsafe.parent)
        val contents = frozen("2.1.0")
        Files.write(unsafe, contents)
        assertFailsWith<ReplayError> { RecordingBackup.create(paths, backup) }
        assertFalse(Files.exists(backup))
        assertContentEquals(contents, Files.readAllBytes(unsafe))
        assertTrue(Files.list(dir).use { it.noneMatch { entry -> entry.toString().endsWith(".part") } })
    }

    @Test
    fun lookingForReplaysInAFreshProjectDoesNotBlockRestore() {
        seed()
        RecordingBackup.create(paths, backup)
        val other = RecordingPaths(Files.createDirectory(dir.resolve("other")))
        assertFailsWith<ReplayError> { other.requireHistory() }
        assertTrue(other.history().isEmpty())
        assertTrue(other.fileHistory("main.cpp").isEmpty())
        assertFalse(Files.exists(other.folder))
        assertEquals(3, RecordingRestore.restore(other, backup))
        other.requireHistory()
        assertEquals(1, other.history().size)
    }

    @Test
    fun nativeRestoreCopiesOnlyTheLogsToANewProject() {
        val original = seed()
        RecordingBackup.create(paths, backup)
        val target = RecordingPaths(Files.createDirectory(dir.resolve("other")))
        assertEquals(3, RecordingRestore.restore(target, backup))
        for (file in original) {
            val restored = target.folder.resolve(paths.folder.relativize(file))
            assertContentEquals(Files.readAllBytes(file), Files.readAllBytes(restored))
        }
        assertFalse(Files.exists(target.folder.resolve("player.html")))
        assertFalse(Files.exists(target.folder.resolve("player")))
        assertEquals("*\n", Files.readString(target.folder.resolve(".gitignore")))
        assertFailsWith<ReplayError> { RecordingRestore.restore(target, backup) }
        assertEquals(1, target.history().size)
    }

    @Test
    fun nativeRestoreRejectsUnsafeNamesAndChecksumChangesBeforePublishing() {
        val target = RecordingPaths(Files.createDirectory(dir.resolve("new-project")))
        val file = "recordings/sessions/session-source.recording.jsonl.gz"
        for (name in listOf(file, "recordings/files/../../lost.recording.jsonl.gz",
            "recordings/files/C:/a.recording.jsonl.gz", "recordings/files/..\\lost.recording.jsonl.gz",
            "recordings/player/preview.html", "recordings/segments/.git/file.recording.jsonl.gz")) {
            ZipOutputStream(Files.newOutputStream(backup)).use { zip ->
                val manifest = StringBuilder()
                for (entry in listOf("README.txt", "player.html", "recordings/.gitignore", name)) {
                    val bytes = frozen("2.1.0")
                    val hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
                    manifest.append(hash).append("  ").append(entry).append('\n')
                    zip.putNextEntry(ZipEntry(entry))
                    if (entry == file) bytes[0] = 0 // Corrupt after computing the original hash.
                    zip.write(bytes)
                    zip.closeEntry()
                }
                zip.putNextEntry(ZipEntry("SHA256SUMS"))
                zip.write(manifest.toString().toByteArray())
                zip.closeEntry()
            }
            assertFailsWith<ReplayError>(name) { RecordingRestore.restore(target, backup) }
            assertFalse(Files.exists(target.folder))
            assertTrue(Files.list(target.folder.parent).use { it.count() == 0L })
        }
    }
}
