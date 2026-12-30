package recorder

import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Synthetic upgrade sample shared by the Kotlin writer, Python restore tool and browser player. */
object CompatibilityProbe {
    @JvmStatic
    fun main(args: Array<String>) {
        val output = Path.of(args.single())
        Files.createDirectories(output.parent)
        val work = Files.createTempDirectory(output.parent, "compatibility-")
        val worker = Executors.newSingleThreadScheduledExecutor()
        try {
            val root = Files.createDirectory(work.resolve("project"))
            val paths = RecordingPaths(root)
            val source = Source("src/demo.cpp", "C++", "cpp")
            val file = paths.file(source.relativePath)
            val first = frozen("2.1.0")
            val second = frozen("2.2.0")
            paths.prepare()
            Files.createDirectories(file.parent)
            Files.createDirectories(paths.sessions)
            val oldA = Files.write(paths.sessions.resolve("session-20250310-source.recording.jsonl.gz"), first)
            val oldB = Files.write(paths.sessions.resolve("session-20250311-source.recording.jsonl.gz"), second)
            Files.write(file, first + second)
            val base = Instant.parse("2025-03-12T12:00:00Z")
            var nano = 0L
            val clock = SessionClock("CLion", "2026.2.1", { nano }, { base.plusNanos(nano) })
            val errors = mutableListOf<Exception>()
            val store = RecordingStore(paths, clock, worker, { error(it) }, errors::add)
            store.emit("sessionMeta", fields = mapOf("project" to "Upgrade test", "includeKeys" to true))
            val text = "// код 🙂\nint n = 2;\n"
            val offset = text.indexOf('2')
            store.emit("edit", source, mapOf("isSnapshot" to true, "offset" to 0, "oldFragment" to text,
                "newFragment" to text, "docLength" to text.length, "editKind" to "snapshot"))
            store.emit("fileSwitch", source)
            store.flushNow().get(15, TimeUnit.SECONDS)
            nano = 120_345_678
            store.emit("keystroke", source, mapOf("phase" to "down", "keyChar" to "3", "keyCode" to 51))
            nano += 500_000
            store.emit("edit", source, mapOf("offset" to offset, "oldFragment" to "2", "newFragment" to "3",
                "docLength" to text.length, "isSnapshot" to false, "editKind" to "replace"))
            store.emit("caret", source, mapOf("offset" to offset + 1))
            nano += 50_000_000
            store.emit("keystroke", source, mapOf("phase" to "up", "keyCode" to 51, "holdMs" to 50.5))
            nano += 100_000_000
            store.close().get(15, TimeUnit.SECONDS)
            check(errors.isEmpty())
            check(first.contentEquals(Files.readAllBytes(oldA)) && second.contentEquals(Files.readAllBytes(oldB)))
            check((first + second + Files.readAllBytes(store.sessionPath)).contentEquals(Files.readAllBytes(file)))
            val zip = work.resolve("upgrade.zip")
            check(RecordingBackup.create(paths, zip) == 4)
            val restored = RecordingPaths(Files.createDirectory(work.resolve("restored")))
            check(RecordingRestore.restore(restored, zip) == 4)
            check(Files.mismatch(file, restored.file(source.relativePath)) == -1L)
            check(restored.history().size == 3)
            Files.move(zip, output, REPLACE_EXISTING)
        } finally {
            worker.shutdownNow()
            work.toFile().deleteRecursively()
        }
    }
}
