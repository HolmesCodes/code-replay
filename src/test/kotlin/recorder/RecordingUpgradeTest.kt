package recorder

import java.io.ByteArrayInputStream
import java.nio.file.Files
import java.util.Base64
import java.util.zip.GZIPInputStream
import java.nio.file.Path
import java.nio.file.StandardOpenOption.APPEND
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

internal fun frozen(version: String): ByteArray {
    val resource = "/compatibility/recorder-$version.gz.b64"
    val bytes = requireNotNull(RecordingUpgradeTest::class.java.getResourceAsStream(resource)).use { it.readBytes() }
    return Base64.getMimeDecoder().decode(bytes)
}

class RecordingUpgradeTest {
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val root = Files.createTempDirectory("upgrade")
    private val paths = RecordingPaths(root)
    private val source = Source("src/demo.cpp", "C++", "cpp")
    private val mirror = paths.file(source.relativePath)
    private val warnings = mutableListOf<String>()
    private val errors = mutableListOf<Exception>()

    @AfterTest
    fun finish() {
        worker.shutdownNow()
        worker.awaitTermination(10, TimeUnit.SECONDS)
        root.toFile().deleteRecursively()
    }

    private fun store() = RecordingStore(paths, SessionClock("CLion", "2026.2.1"), worker, warnings::add, errors::add)
    private fun record(store: RecordingStore) {
        store.emit("sessionMeta", fields = mapOf("project" to "Synthetic example"))
        store.emit("edit", source, mapOf("isSnapshot" to true, "offset" to 0, "oldFragment" to "", "newFragment" to ""))
        store.emit("edit", source, mapOf("isSnapshot" to false, "offset" to 0, "oldFragment" to "", "newFragment" to "ok"))
    }

    private fun seed(bytes: ByteArray) {
        Files.createDirectories(mirror.parent)
        Files.write(mirror, bytes)
    }

    @Test
    fun upgradeKeepsAllPreviousSessionBytesAndAppendsToCleanHistory() {
        val first = frozen("2.1.0")
        val second = frozen("2.2.0")
        val prior = first + second
        seed(prior)
        Files.createDirectories(paths.sessions)
        val a = Files.write(paths.sessions.resolve("session-a.recording.jsonl.gz"), first)
        val b = Files.write(paths.sessions.resolve("session-b.recording.jsonl.gz"), second)
        assertTrue(HistoryTail.canAppend(mirror))
        val current = store()
        record(current)
        current.close().get(10, TimeUnit.SECONDS)
        assertContentEquals(first, Files.readAllBytes(a))
        assertContentEquals(second, Files.readAllBytes(b))
        assertContentEquals(prior + Files.readAllBytes(current.sessionPath), Files.readAllBytes(mirror))
        assertEquals(3, paths.history().size)
        assertEquals(3, lines(mirror).count { "\"type\":\"sessionEnd\"" in it })
        assertEquals(listOf(mirror), paths.fileHistory(source.relativePath))
        assertTrue(errors.isEmpty() && warnings.isEmpty())
    }

    @Test
    fun interruptedFileIsPreservedExactlyAndTheNextSessionUsesANewSegment() {
        val old = frozen("2.2.0")
        val prior = old.copyOf(old.size - 2)
        seed(prior)
        assertFalse(HistoryTail.canAppend(mirror))
        val current = store()
        record(current)
        current.close().get(10, TimeUnit.SECONDS)
        val history = paths.fileHistory(source.relativePath)
        assertEquals(2, history.size)
        assertContentEquals(prior, Files.readAllBytes(mirror))
        assertContentEquals(Files.readAllBytes(current.sessionPath), Files.readAllBytes(history.last()))
        assertEquals(1, warnings.size)
        assertTrue(errors.isEmpty())
        val page = Files.readString(ReplayPage.create(paths, history, "current"))
        val embedded = page.substringAfter("id=\"data\">").substringBefore("</script>").trim().lines()
        assertContentEquals(prior, Base64.getDecoder().decode(embedded.first()))
        assertEquals(2, embedded.size)
    }

    @Test
    fun unrecognisedFutureWriterAndIncorrectChecksumStayUntouched() {
        val corrupt = frozen("2.1.0")
        corrupt[corrupt.size - 8] = (corrupt[corrupt.size - 8].toInt() xor 1).toByte()
        seed(corrupt)
        assertFalse(HistoryTail.canAppend(mirror))
        GZIPOutputStream(Files.newOutputStream(mirror)).bufferedWriter().use {
            it.write("{\"schemaVersion\":3,\"type\":\"sessionEnd\",\"seq\":2}\n")
        }
        val original = Files.readAllBytes(mirror)
        assertFalse(HistoryTail.canAppend(mirror))
        val next = store()
        record(next)
        next.close().get(10, TimeUnit.SECONDS)
        assertContentEquals(original, Files.readAllBytes(mirror))
        assertEquals(2, paths.fileHistory(source.relativePath).size)
    }

    @Test
    fun anExistingSessionNameIsNeverOverwrittenOrAppended() {
        val current = store()
        Files.createDirectories(paths.sessions)
        val old = frozen("2.1.0")
        Files.write(current.sessionPath, old)
        record(current)
        assertFailsWith<ExecutionException> { current.close().get(10, TimeUnit.SECONDS) }
        assertContentEquals(old, Files.readAllBytes(current.sessionPath))
        assertFalse(Files.exists(mirror))
        assertEquals(1, errors.size)
        paths.acquireWriter().close()
    }

    @Test
    fun compactSessionsProjectOnlyTheChosenFileWithExactText() {
        val other = Source("src/other.cpp", "C++", "cpp")
        val store = RecordingStore(paths, SessionClock("CLion", "2026.2", fileCopies = false), worker, warnings::add, errors::add)
        store.emit("sessionMeta", fields = mapOf("project" to "Example"))
        val text = "🙂 abc ".repeat(40000)
        store.emit("edit", source, mapOf("isSnapshot" to true, "oldFragment" to text, "newFragment" to text))
        store.emit("edit", other, mapOf("newFragment" to "PRIVATE_SENTINEL src/demo.cpp"))
        repeat(24) {
            store.emit("caret", source, mapOf("offset" to it))
            store.flushNow().get(10, TimeUnit.SECONDS)
        }
        val before = Files.size(store.sessionPath)
        store.close().get(10, TimeUnit.SECONDS)
        assertTrue(errors.isEmpty() && warnings.isEmpty())
        assertFalse(Files.exists(mirror))
        assertTrue(Files.size(store.sessionPath) < before)
        val all = lines(store.sessionPath)
        assertEquals(28, all.size)
        val page = Files.readString(ReplayPage.current(paths, source.relativePath))
        val encoded = page.substringAfter("id=\"data\">").substringBefore("</script>").trim()
        val projected = GZIPInputStream(ByteArrayInputStream(Base64.getDecoder().decode(encoded)))
            .bufferedReader().use { it.readLines() }
        assertEquals(all.filter { "PRIVATE_SENTINEL" !in it }, projected)
        assertEquals(27, projected.size)
        assertFailsWith<ReplayError> { ReplayPage.current(paths, "src/not-found.cpp") }
        assertTrue(Files.list(paths.folder.resolve("player")).use { it.noneMatch { file -> file.toString().endsWith(".part") } })
    }

    @Test
    fun anUnverifiedCompactionNeverReplacesTheSource() {
        val old = frozen("2.2.0")
        Files.createDirectories(paths.sessions)
        val path = Files.write(paths.sessions.resolve("session-source.recording.jsonl.gz"), old)
        SessionCompression.compact(path, old.size.toLong(), ByteArray(32))
        assertContentEquals(old, Files.readAllBytes(path))
        assertEquals(1, Files.list(paths.sessions).use { it.count() })
        assertEquals(path, paths.latest(paths.sessions.resolve("missing.recording.jsonl.gz")))
    }

    @Test
    fun largeFinalSnapshotKeepsASmallVerifiableTail() {
        val store = store()
        val bytes = ByteArray(400000).also { java.util.Random(401).nextBytes(it) }
        val text = Base64.getEncoder().encodeToString(bytes)
        store.emit("sessionMeta")
        store.emit("edit", source, mapOf("isSnapshot" to true, "newFragment" to text))
        store.close().get(10, TimeUnit.SECONDS)
        assertTrue(Files.size(mirror) > 262144)
        assertTrue(HistoryTail.canAppend(mirror))
        assertEquals(3, lines(mirror).size)
    }

    @Test
    fun competingWritersCannotInterleaveAndCloseIsIdempotent() {
        val a = store()
        val b = store()
        record(a)
        a.flushNow().get(10, TimeUnit.SECONDS)
        record(b)
        assertFailsWith<ExecutionException> { b.close().get(10, TimeUnit.SECONDS) }
        assertIs<RecordingBusy>(errors.single())
        assertFalse(Files.exists(b.sessionPath))
        a.close().get(10, TimeUnit.SECONDS)
        a.close().get(10, TimeUnit.SECONDS)
        val c = store()
        record(c)
        c.close().get(10, TimeUnit.SECONDS)
        assertEquals(2, lines(mirror).count { "\"type\":\"sessionEnd\"" in it })
        assertEquals(2, paths.history().size)
    }

    @Test
    fun aBrokenMirrorDoesNotStopTheMainLog() {
        Files.createDirectories(paths.folder)
        val other = Files.writeString(paths.folder.resolve("files"), "not a directory")
        val current = store()
        record(current)
        current.flushNow().get(10, TimeUnit.SECONDS)
        current.emit("caret", source, mapOf("offset" to 2))
        current.close().get(10, TimeUnit.SECONDS)
        assertEquals("not a directory", Files.readString(other))
        assertEquals(1, warnings.size)
        assertTrue(errors.isEmpty())
        assertEquals(5, lines(current.sessionPath).size)
        assertTrue("\"type\":\"sessionEnd\"" in lines(current.sessionPath).last())
    }

    @Test
    fun externalChangeStopsFurtherAppendsAndDoesNotMaskTheFailure() {
        val current = store()
        record(current)
        current.flushNow().get(10, TimeUnit.SECONDS)
        Files.write(current.sessionPath, byteArrayOf(31, -117, 8), APPEND)
        val interrupted = Files.readAllBytes(current.sessionPath)
        current.emit("caret", source)
        assertFailsWith<ExecutionException> { current.flushNow().get(10, TimeUnit.SECONDS) }
        assertFailsWith<ExecutionException> { current.close().get(10, TimeUnit.SECONDS) }
        assertContentEquals(interrupted, Files.readAllBytes(current.sessionPath))
        assertEquals(1, errors.size)
        assertTrue(!HistoryTail.canAppend(mirror))
    }
}
