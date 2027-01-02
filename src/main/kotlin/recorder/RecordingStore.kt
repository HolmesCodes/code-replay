package recorder

import java.io.ByteArrayOutputStream
import java.io.OutputStreamWriter
import java.nio.channels.Channels
import java.nio.channels.FileChannel
import java.nio.channels.OverlappingFileLockException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.APPEND
import java.nio.file.StandardOpenOption.CREATE
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.WRITE
import java.security.DigestOutputStream
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream

/** No project-controlled symlinks are followed when writing logs or embedding them in HTML. */
internal class RecordingPaths(base: Path) {
    private val project = base.normalize()
    val folder: Path = project.resolve(RecorderMetadata.FOLDER)
    val sessions: Path = folder.resolve("sessions")

    fun file(relative: String): Path {
        val root = folder.resolve("files")
        require(isPortableRelativePath(relative))
        val path = root.resolve(relative + RecorderMetadata.SUFFIX)
        require(path.startsWith(root) && path.normalize() == path)
        return path
    }

    fun segments(relative: String): Path {
        val root = folder.resolve("segments")
        require(isPortableRelativePath(relative))
        val path = root.resolve(relative)
        require(path.startsWith(root) && path.normalize() == path && path != root)
        return path
    }

    fun fileHistory(relative: String): List<Path> {
        val primary = file(relative)
        val extra = segments(relative)
        return buildList {
            if (Files.exists(primary, NOFOLLOW_LINKS)) add(primary)
            if (Files.exists(extra, NOFOLLOW_LINKS)) addAll(listLogs(extra))
        }
    }

    /** Looking for a replay must never create a history that blocks a later restore. */
    fun requireHistory() {
        if (!Files.isDirectory(folder, NOFOLLOW_LINKS)) {
            throw ReplayError("No recordings yet. Start recording or restore a backup from Tools → Code Replay.")
        }
    }

    /** A process lock is automatically released on crash. Never delete or replace its inode. */
    fun acquireWriter(): FileChannel {
        ensureDirectory(folder)
        val path = folder.resolve(".writer.lock")
        val channel = FileChannel.open(path, WRITE, CREATE, NOFOLLOW_LINKS)
        try {
            if (channel.tryLock() == null) throw RecordingBusy()
            return channel
        } catch (e: Exception) {
            channel.close()
            if (e is OverlappingFileLockException) throw RecordingBusy()
            throw e
        }
    }

    fun prepare() {
        ensureDirectory(folder)
        val ignore = folder.resolve(".gitignore")
        if (Files.exists(ignore, NOFOLLOW_LINKS)) {
            check(Files.isRegularFile(ignore, NOFOLLOW_LINKS) && Files.size(ignore) < 65536)
            if (Files.readAllLines(ignore, Charsets.ISO_8859_1).lastOrNull { it.isNotBlank() }?.trim() == "*") return
            Files.writeString(ignore, "\n*\n", APPEND, NOFOLLOW_LINKS)
        } else {
            Files.writeString(ignore, "*\n", java.nio.file.StandardOpenOption.CREATE_NEW, NOFOLLOW_LINKS)
        }
    }

    fun ensureDirectory(path: Path) {
        require(path.startsWith(folder) && path.normalize() == path)
        var current = project
        for (part in project.relativize(path)) {
            current = current.resolve(part)
            if (!Files.exists(current, NOFOLLOW_LINKS)) {
                try {
                    Files.createDirectory(current, *current.privateAttributes(directory = true))
                } catch (_: java.nio.file.FileAlreadyExistsException) {
                    // A second IDE may have arrived here before acquiring the writer lock.
                }
            }
            check(Files.isDirectory(current, NOFOLLOW_LINKS)) { "Unsafe recording directory" }
        }
    }

    @JvmOverloads
    fun latest(preferred: Path? = null): Path? =
        preferred?.takeIf { it.parent == sessions && Files.isRegularFile(it, NOFOLLOW_LINKS) } ?: history().lastOrNull()

    fun history(): List<Path> = listLogs(sessions)

    private fun listLogs(directory: Path): List<Path> {
        if (!Files.exists(directory, NOFOLLOW_LINKS)) return emptyList()
        ensureDirectory(directory)
        return Files.list(directory).use { paths ->
            paths.filter {
                it.fileName.toString().startsWith("session-") &&
                    it.fileName.toString().endsWith(RecorderMetadata.SUFFIX) && Files.isRegularFile(it, NOFOLLOW_LINKS)
            }.sorted(compareBy<Path> { it.fileName.toString().take(23) }
                .thenBy { Files.getLastModifiedTime(it, NOFOLLOW_LINKS) }
                .thenBy { it.fileName }).toList()
        }
    }
}

internal class QueueFull : IllegalStateException("Recording stopped because the disk writer fell behind. Earlier sessions are safe.")

internal class RecordingBusy : IllegalStateException("Another recorder or backup is using this project.")

/**
 * The UI only queues immutable fields. One executor per project serializes flush, preview and
 * stop/start, including back-to-back sessions that append to the same per-file log.
 */
internal class RecordingStore(
    private val paths: RecordingPaths,
    private val clock: SessionClock,
    private val worker: ScheduledExecutorService,
    private val notice: (String) -> Unit,
    private val preferSegments: () -> Boolean,
    private val checkBusy: () -> Unit,
    private val reportFailure: (Exception) -> Unit
) {
    @JvmOverloads
    constructor(
        paths: RecordingPaths,
        clock: SessionClock,
        worker: ScheduledExecutorService,
        notice: (String) -> Unit = {},
        reportFailure: (Exception) -> Unit
    ) : this(paths, clock, worker, notice, { false }, {}, reportFailure)

    val sessionPath: Path = paths.sessions.resolve(clock.fileName)
    val fileCopies get() = clock.fileCopies
    val syncGroupId get() = clock.syncGroupId
    private var pending = ArrayList<Fields>()
    private var queuedChars = 0L
    private var timer: ScheduledFuture<*>? = null
    private var urgent = false
    private var failure: Exception? = null
    private var closed = false
    private var completion: CompletableFuture<Void>? = null

    // Only touched by the writer.
    private val active = mutableMapOf<String, Path>()
    private val lengths = mutableMapOf<Path, Long>()
    private var lease: FileChannel? = null
    private var writeFailed = false
    private val skippedMirrors = mutableSetOf<String>()
    private var segmented = false
    private var meta: Fields? = null
    private var batches = 0
    private val sessionDigest by lazy(LazyThreadSafetyMode.NONE) { MessageDigest.getInstance("SHA-256") }

    @Synchronized
    fun emit(type: String, source: Source? = null, fields: Fields = emptyMap()) {
        if (closed || failure != null) return
        val event = clock.event(type, source, fields)
        val old = fields["oldFragment"] as? CharSequence
        val new = fields["newFragment"] as? CharSequence
        queuedChars += new?.length ?: 0
        if (old !== new) queuedChars += old?.length ?: 0
        queuedChars += (fields["selectedText"] as? CharSequence)?.length ?: 0
        // Include nested maps in the bound. A caret record has eight fields.
        queuedChars += ((fields["carets"] as? List<*>)?.size ?: 0) * 256L
        if (pending.size >= 8192 || queuedChars > 32L * 1024 * 1024) {
            fail(QueueFull())
            return
        }
        pending.add(event)
        if (!urgent && (pending.size >= 256 || queuedChars >= 524288)) {
            urgent = true
            timer?.cancel(false)
            timer = worker.schedule(::writePending, 0, TimeUnit.MILLISECONDS)
        } else if (timer == null) {
            timer = worker.schedule(::writePending, 1000, TimeUnit.MILLISECONDS)
        }
    }

    @Synchronized
    private fun fail(error: Exception) {
        if (failure == null) {
            failure = error
            reportFailure(error)
        }
    }

    fun flushNow(): CompletableFuture<Void> = CompletableFuture.runAsync({
        writePending()
        synchronized(this) { failure?.let { throw it } }
    }, worker)

    @Synchronized
    fun close(): CompletableFuture<Void> {
        completion?.let { return it }
        emit("sessionEnd")
        closed = true
        return CompletableFuture.runAsync({
            try {
                writePending()
                synchronized(this) { failure?.let { throw it } }
                if (batches >= 16) {
                    SessionCompression.compact(sessionPath, lengths.getValue(sessionPath), sessionDigest.digest())
                }
            } finally {
                lease?.close()
                lease = null
            }
        }, worker).also { completion = it }
    }

    private fun writePending() {
        if (writeFailed) return
        val batch = synchronized(this) {
            timer?.cancel(false)
            timer = null
            urgent = false
            queuedChars = 0
            if (pending.isEmpty()) return
            pending.also { pending = ArrayList() }
        }
        try {
            if (lease == null) {
                checkBusy()
                lease = paths.acquireWriter()
                paths.prepare()
            }
            val files = mutableMapOf<String, MutableList<Fields>>()
            if (clock.fileCopies) for (event in batch) {
                if (event["type"] == "sessionMeta") meta = event
                val relative = event["relativePath"] as? String
                if (relative != null) {
                    val lines = files.getOrPut(relative) {
                        mutableListOf<Fields>().also { if (relative !in active) meta?.let(it::add) }
                    }
                    lines.add(event)
                } else if (event["type"] == "sessionEnd") {
                    for (relative in active.keys + files.keys) files.getOrPut(relative) { mutableListOf() }.add(event)
                }
            }
            val member = compress(batch, sessionDigest)
            append(sessionPath, member, sync = true)
            batches++
            // Usual case: all edits in this batch belong to one file. Compress once for both logs.
            for ((relative, lines) in files) {
                if (relative in skippedMirrors) continue
                try {
                    val path = active.getOrPut(relative) { mirrorFor(relative) }
                    val content = if (lines == batch) member else compress(lines)
                    // The project stream is already durable. Sync the redundant mirror on clean close.
                    append(path, content, sync = lines.last()["type"] == "sessionEnd")
                } catch (_: Exception) {
                    // A read-only or broken mirror must not take down the durable session log.
                    skippedMirrors.add(relative)
                    if (skippedMirrors.size == 1) {
                        notice("A file history could not be saved. Project recording continues. Use Open Replay Player (Session).")
                    }
                }
            }
        } catch (error: Exception) {
            // A partial write may have left an unfinished member. Never append beyond it.
            writeFailed = true
            fail(error)
        }
    }

    private fun mirrorFor(relative: String): Path {
        if (preferSegments()) return paths.segments(relative).resolve(clock.fileName)
        val path = paths.file(relative)
        paths.ensureDirectory(path.parent)
        if (!Files.exists(path, NOFOLLOW_LINKS)) return path
        if (Files.isRegularFile(path, NOFOLLOW_LINKS) && HistoryTail.canAppend(path)) {
            lengths[path] = Files.size(path)
            return path
        }
        if (!segmented) {
            segmented = true
            notice("A previous file history could not be safely extended. It was preserved. New edits are in a separate segment.")
        }
        return paths.segments(relative).resolve(clock.fileName)
    }

    private fun compress(lines: List<Fields>, digest: MessageDigest? = null): ByteArrayOutputStream {
        val bytes = ByteArrayOutputStream(8192)
        fun write(part: List<Fields>) {
            val gzip = GZIPOutputStream(bytes, 32768)
            val out = if (digest == null) gzip else DigestOutputStream(gzip, digest)
            OutputStreamWriter(out, Charsets.UTF_8).use { writer -> RecordingJson(writer).writeBatch(part) }
        }
        // Keep the tail independently verifiable even after a multi-megabyte final paste.
        if (lines.size > 1 && lines.last()["type"] == "sessionEnd") {
            write(lines.subList(0, lines.lastIndex))
            write(listOf(lines.last()))
        } else write(lines)
        return bytes
    }

    private fun append(path: Path, member: ByteArrayOutputStream, sync: Boolean) {
        paths.ensureDirectory(path.parent)
        val expected = lengths[path]
        val options = if (expected == null) setOf(WRITE, CREATE_NEW, NOFOLLOW_LINKS)
        else setOf(APPEND, NOFOLLOW_LINKS)
        FileChannel.open(path, options, *path.privateAttributes()).use { channel ->
            check(channel.size() == (expected ?: 0L)) { "Recording changed outside the writer" }
            member.writeTo(Channels.newOutputStream(channel))
            if (sync) channel.force(true)
            lengths[path] = (expected ?: 0L) + member.size()
        }
    }
}
