package recorder

import java.nio.file.Files
import java.io.StringWriter
import java.nio.file.Path
import java.time.Instant
import java.util.Locale
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

internal fun lines(path: Path) = GZIPInputStream(Files.newInputStream(path)).bufferedReader().use { it.readLines() }

class RecordingStoreTest {
    @Test
    fun projectPathsAreScopedAndFiltered() {
        val root = Path.of("work", "project").toAbsolutePath()
        fun source(path: String, binary: Boolean = false, size: Long = 1) =
            Source.from(root, root.resolve(path), binary, size, "Text")
        for (file in listOf(
            ".git/HEAD", ".idea/a.xml", "build/a.c", "Out/x", "cmake-build-release/main.cpp",
            "x/target/x", "x/node_modules/x", ".code-recordings/test", "test.recording.jsonl.gz",
            "src/.env.local", "src/mYSEcRetFile.cpp", "key.pem", "x.KEY", "../other.cpp", "x/../y",
            "credentials.json", "id_ed25519", "id_rsa", "test.replay.html", ".ssh/config", ".aws/config", ".npmrc",
            ".docker/config.json", "nested/.netrc", "private_key.json", "my.P12", "vault.kdbx", "auth.json",
            "Passwords.txt", "private/credentials.dev.json", "id_ecdsa", ".git-credentials", "local.properties",
            ".replay-restore-123/notes.txt", "client.jks", ".pgpass", ".env.production",
            "docs/code-replay.html", "exports/code-replay-events.jsonl", "code-replay-ml-dataset.jsonl"
        )) assertNull(source(file), file)
        for (file in listOf("README", "CMakeLists.txt", "a.hh", "a.cxx", "a.py", "a.cmake", "code/test.xyz", "тест/a.js")) {
            assertEquals(file, source(file)?.relativePath)
        }
        assertNull(source("bin", true))
        assertNotNull(source("test", size = 5242880))
        assertNull(source("test", size = 5242881))
        assertNull(Source.from(root, root.resolveSibling("project-copy/test.c"), false, 1, ""))
        assertEquals("CMake", source("CMakeLists.txt")?.language)
        assertEquals(9, utf8Size("aб字€"))
        assertEquals(4, utf8Size("🙂"))
    }

    @Test
    fun monotonicClockAndKeyTimingSurviveWallClockJumpsAndRepeats() {
        var t = 0L
        val clock = SessionClock("CLion", "2025.1", { t }, { Instant.ofEpochSecond(-t) })
        val first = clock.event("sessionMeta", null, emptyMap())
        t = 2_500_000
        val second = clock.event("action", null, emptyMap())
        assertEquals(2.5, second["dtMs"])
        assertEquals(2L, second["seq"])
        assertEquals(first["sessionId"], second["sessionId"])
        val timing = KeyTiming()
        assertNull(timing.update(65, 1, true, 0)["flightMs"])
        assertTrue(timing.update(65, 1, true, 10_000_000)["isAutoRepeat"] as Boolean)
        assertEquals(25.0, timing.update(65, 1, false, 25_000_000)["holdMs"])
        assertEquals(2.5, timing.update(66, 1, true, 27_500_000)["flightMs"])
        timing.clear()
        assertNull(timing.update(66, 1, false, 31_000_000)["holdMs"])
    }

    @Test
    fun filtersAndTimingWorkWithNonEnglishLayouts() {
        val root = Path.of("work", "project").toAbsolutePath()
        val previous = Locale.getDefault()
        try {
            Locale.setDefault(Locale.forLanguageTag("tr-TR"))
            for (file in listOf(
                "PRIVATE_KEY.txt", "ID_RSA", "CREDENTIALS.JSON", ".GIT/index", ".IDEA/user.xml",
                "dev.env", "key.p8", "key.PPK", "vault.gpg", "stack.tfvars", "kubeconfig-dev", "my_api_key.txt"
            )) assertNull(Source.from(root, root.resolve(file), false, 1, "Text"), file)
            assertEquals("C++", Source.from(root, root.resolve("main.INL"), false, 1, "Text")?.language)
        } finally {
            Locale.setDefault(previous)
        }
        for (invalid in listOf("CON.cpp", "a/B:1", "aux.h", "a.", "a ", ".git/head", "x/COM2.log", "C:/log", "a/*", "x/LPT9"))
            assertFalse(isPortableRelativePath(invalid), invalid)
        assertTrue(isPortableRelativePath("src/пример.cpp"))
        val timing = KeyTiming()
        timing.update(0, 0, true, 0, 'ф')
        assertEquals(false, timing.update(0, 0, true, 10_000_000, 'ы')["isAutoRepeat"])
        assertEquals(15.0, timing.update(0, 0, false, 15_000_000, 'Ф')["holdMs"])
        assertEquals(14.0, timing.update(0, 0, false, 24_000_000, 'ы')["holdMs"])
    }

    @Test
    fun nonFiniteMeasurementsDoNotBreakJson() {
        val output = StringWriter()
        RecordingJson(output).writeBatch(listOf(mapOf("x" to Double.NaN, "y" to Float.POSITIVE_INFINITY)))
        assertEquals("{\"x\":null,\"y\":null}\n", output.toString())
    }

    @Test
    fun eventClassification() {
        assertTrue(isProjectAction("BuildProject"))
        assertFalse(isProjectAction("EditorPaste"))
        assertFalse(isProjectAction("CodeCompletion"))
        assertEquals("newline", editKind(null, false, false, "", "\n    \t"))
        assertEquals("insert", editKind(null, false, false, "", "\n    x"))
        assertEquals("paste", editKind("Вставить", false, false, "", "тест"))
        assertEquals("paste", editKind("Paste", false, false, "", "a"))
        assertEquals("typing", editKind("Typing", false, false, "", "😃"))
        assertEquals("undo", editKind("Typing", true, false, "x", ""))
        assertEquals("redo", editKind("Typing", false, true, "", "x"))
        assertEquals("completion", editKind("Code Completion", false, false, "", "main"))
        assertEquals("delete", editKind(null, false, false, "ab", ""))
        assertEquals("replace", editKind(null, false, false, "a", "b"))
        assertEquals("reformat", editKind("Reformat Code", false, false, "x", "x "))
        assertTrue(listOf("EditorPaste", "EditorBackSpace", "\$Undo", "CMakeReload", "Run", "CodeCompletion").all(::isRelevantAction))
        assertFalse(isRelevantAction("RecordEditor.TopMenu"))
    }

    @Test
    fun jsonEscapesControlCharactersAndSurrogates() {
        val out = StringWriter()
        RecordingJson(out).writeBatch(listOf(mapOf("x" to "a\t\n\r\"\u0000\\\ud800", "c" to listOf(null, 1, true))))
        val line = out.toString()
        assertEquals("{\"x\":\"a\\t\\n\\r\\\"\\u0000\\\\\\ud800\",\"c\":[null,1,true]}\n", line)
    }

    @Test
    fun escapeSequencesCanCrossAnyBufferBoundary() {
        val out = StringWriter()
        val prefix = "A".repeat(8192 - 7)
        val text = prefix + "🙂" + "я".repeat(8192)
        RecordingJson(out).writeBatch(listOf(mapOf("a" to text), mapOf("b" to 0)))
        assertEquals("{\"a\":\"" + prefix + "\\ud83d\\ude42" + "я".repeat(8192) + "\"}\n{\"b\":0}\n", out.toString())
    }

    @Test
    fun flushGzipAppendHistoryAndPortableHtml() {
        val base = Files.createTempDirectory("replay-store")
        val worker = Executors.newSingleThreadScheduledExecutor()
        try {
            val paths = RecordingPaths(base)
            val cpp = Source("src/main.cpp", "C++", "cpp")
            val header = Source("src/main.h", "C/C++", "h")
            val failures = mutableListOf<Exception>()
            repeat(2) {
                val store = RecordingStore(paths, SessionClock("CLion", "2025.1"), worker) { failures.add(it) }
                store.emit("sessionMeta", fields = mapOf("project" to "Example"))
                store.emit("edit", cpp, mapOf("newFragment" to "</script>", "offset" to 0, "oldFragment" to ""))
                store.flushNow().get(10, TimeUnit.SECONDS)
                assertEquals(2, lines(store.sessionPath).size)
                store.emit("scroll", cpp, mapOf("scrollYLines" to 0.125))
                store.emit("fileSwitch", header)
                store.close().get(10, TimeUnit.SECONDS)
                assertEquals(5, lines(store.sessionPath).size)
            }
            assertTrue(failures.isEmpty())
            assertEquals("*\n", Files.readString(paths.folder.resolve(".gitignore")))
            assertEquals(2, paths.history().size)
            assertEquals(8, lines(paths.file(cpp.relativePath)).size)
            assertEquals(6, lines(paths.file(header.relativePath)).size)
            assertTrue(lines(paths.file(header.relativePath)).none { "main.cpp" in it })
            val logs = paths.history()
            val preview = Files.readString(ReplayPage.create(paths, logs, "history"))
            val payload = preview.substringAfter("id=\"data\">").substringBefore("</script>").trim().lines()
            assertEquals(2, payload.size)
            for (i in logs.indices) {
                assertTrue(Base64.getDecoder().decode(payload[i]).contentEquals(Files.readAllBytes(logs[i])))
            }
            assertFalse(preview.contains("<!--RECORDINGS-->"))
            assertFails { paths.file("../outside") }
        } finally {
            worker.shutdownNow()
            base.toFile().deleteRecursively()
        }
    }

    @Test
    fun linkedLogDirectoryCannotWriteOutsideProject() {
        if (System.getProperty("os.name").startsWith("Windows")) return
        val base = Files.createTempDirectory("replay-safe")
        val outside = Files.createTempDirectory("replay-outside")
        try {
            val paths = RecordingPaths(base)
            Files.createSymbolicLink(paths.folder, outside)
            assertFails { paths.prepare() }
            assertFalse(Files.exists(outside.resolve(".gitignore")))
        } finally {
            Files.deleteIfExists(base.resolve(RecorderMetadata.FOLDER))
            base.toFile().deleteRecursively()
            outside.toFile().deleteRecursively()
        }
    }
}
