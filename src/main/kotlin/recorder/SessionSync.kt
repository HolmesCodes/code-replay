package recorder

import java.io.StringWriter
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.WRITE
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.HexFormat
import java.util.Locale
import java.util.UUID

internal data class SyncState(
    val version: Int = 1,
    val projectPath: String,
    val syncGroupId: String,
    val active: Boolean,
    val mode: CaptureMode,
    val fileCopies: Boolean,
    val excludedPaths: List<String>,
    val updatedBy: String,
    val updatedByEditor: String,
    val updatedByIde: String,
    val startedAt: String,
    val updatedAt: String,
    val revision: Int
)

internal data class SyncPeer(
    val version: Int = 1,
    val instanceId: String,
    val editor: String,
    val ideName: String,
    val pid: Long,
    val recording: Boolean,
    val syncGroupId: String?,
    val sessionId: String?,
    val sessionFile: String?,
    val updatedAtMs: Long
)

/**
 * Coordinates cross-IDE recording sessions (CLion <-> VS Code) through a user-private directory
 * outside the project repository. See docs/SYNC_PROTOCOL.md.
 */
internal class SessionSync(
    projectRoot: Path,
    val editor: String = "jetbrains",
    val ideName: String = "CLion",
    syncRoot: Path? = null,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val currentPid: Long = ProcessHandle.current().pid(),
    private val isPidAlive: (Long) -> Boolean = ::defaultPidAlive,
    val instanceId: String = "$editor-$currentPid-${UUID.randomUUID().toString().replace("-", "").take(8)}"
) {
    val canonicalPath: String = canonicalProjectPath(projectRoot)
    val projectKey: String = projectSyncKey(projectRoot)
    val syncRoot: Path = (syncRoot ?: resolveSyncRoot()).toAbsolutePath().normalize()
    val syncDir: Path = this.syncRoot.resolve(projectKey)
    private val stateFile: Path = syncDir.resolve("state.json")
    private val peersDir: Path = syncDir.resolve("peers")
    private val peerFile: Path = peersDir.resolve("$instanceId.json")

    fun readState(): SyncState? {
        val text = readFileSafe(stateFile) ?: return null
        return parseState(text)
    }

    fun listLivePeers(includeSelf: Boolean = false): List<SyncPeer> =
        listLivePeersIn(peersDir, if (includeSelf) null else instanceId, nowMs(), isPidAlive)

    fun hasLiveRecordingPeer(excludeSyncGroupId: String? = null): Boolean =
        listLivePeers(includeSelf = false).any { peer ->
            peer.recording && (excludeSyncGroupId == null || peer.syncGroupId != excludeSyncGroupId)
        }

    fun hasLiveSyncedPeer(syncGroupId: String): Boolean =
        listLivePeers(includeSelf = false).any { peer ->
            peer.recording && peer.syncGroupId == syncGroupId
        }

    fun publishStart(
        mode: CaptureMode,
        fileCopies: Boolean,
        excludedPaths: Collection<String>,
        syncGroupId: String? = null
    ): SyncState {
        val previous = readState()
        val groupId = syncGroupId ?: UUID.randomUUID().toString()
        val now = formatIsoUtc(nowMs())
        val startedAt = if (previous != null && previous.syncGroupId == groupId && previous.active) {
            previous.startedAt
        } else {
            now
        }
        val state = SyncState(
            version = 1,
            projectPath = canonicalPath,
            syncGroupId = groupId,
            active = true,
            mode = mode,
            fileCopies = fileCopies,
            excludedPaths = normalizeExclusions(excludedPaths),
            updatedBy = instanceId,
            updatedByEditor = editor,
            updatedByIde = ideName,
            startedAt = startedAt,
            updatedAt = now,
            revision = (previous?.revision ?: 0) + 1
        )
        writeState(state)
        return state
    }

    fun publishStop(syncGroupId: String, excludedPaths: Collection<String>): SyncState? {
        val previous = readState() ?: return null
        if (previous.syncGroupId != syncGroupId) return null
        if (!previous.active) return previous
        val state = previous.copy(
            active = false,
            excludedPaths = normalizeExclusions(excludedPaths),
            updatedBy = instanceId,
            updatedByEditor = editor,
            updatedByIde = ideName,
            updatedAt = formatIsoUtc(nowMs()),
            revision = previous.revision + 1
        )
        writeState(state)
        return state
    }

    fun publishExclusions(excludedPaths: Collection<String>): SyncState? {
        val normalized = normalizeExclusions(excludedPaths)
        val previous = readState()
        if (previous == null) {
            if (normalized.isEmpty()) return null
            val now = formatIsoUtc(nowMs())
            val state = SyncState(
                version = 1,
                projectPath = canonicalPath,
                syncGroupId = UUID.randomUUID().toString(),
                active = false,
                mode = CaptureMode.EDITS,
                fileCopies = true,
                excludedPaths = normalized,
                updatedBy = instanceId,
                updatedByEditor = editor,
                updatedByIde = ideName,
                startedAt = now,
                updatedAt = now,
                revision = 1
            )
            writeState(state)
            return state
        }
        if (previous.excludedPaths == normalized) return previous
        val state = previous.copy(
            excludedPaths = normalized,
            updatedBy = instanceId,
            updatedByEditor = editor,
            updatedByIde = ideName,
            updatedAt = formatIsoUtc(nowMs()),
            revision = previous.revision + 1
        )
        writeState(state)
        return state
    }

    fun updatePeer(
        recording: Boolean,
        syncGroupId: String?,
        sessionId: String?,
        sessionFile: String?
    ) {
        val peer = SyncPeer(
            version = 1,
            instanceId = instanceId,
            editor = editor,
            ideName = ideName,
            pid = currentPid,
            recording = recording,
            syncGroupId = syncGroupId,
            sessionId = sessionId,
            sessionFile = sessionFile,
            updatedAtMs = nowMs()
        )
        atomicWrite(peerFile, encodePeer(peer))
    }

    fun removePeer() {
        try {
            Files.deleteIfExists(peerFile)
        } catch (_: Exception) {
        }
    }

    private fun writeState(state: SyncState) {
        atomicWrite(stateFile, encodeState(state))
    }

    companion object {
        const val PEER_TTL_MS = 15_000L
        private const val MAX_JSON_BYTES = 1024L * 1024L
        private val isoUtc: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

        @Volatile
        internal var syncRootOverrideForTesting: Path? = null

        fun resolveSyncRoot(envValue: String? = System.getenv("CODE_REPLAY_SYNC_DIR")): Path {
            syncRootOverrideForTesting?.let { return it.toAbsolutePath().normalize() }
            if (!envValue.isNullOrBlank()) return Path.of(envValue).toAbsolutePath().normalize()
            return Path.of(System.getProperty("user.home"), ".code-replay", "sync").toAbsolutePath().normalize()
        }

        fun canonicalProjectPath(root: Path, isWindows: Boolean = isWindowsOs()): String {
            val resolved = try {
                root.toRealPath()
            } catch (_: Exception) {
                root.toAbsolutePath().normalize()
            }
            return normalizeProjectPath(resolved.toString(), isWindows)
        }

        internal fun normalizeProjectPath(raw: String, isWindows: Boolean = isWindowsOs()): String {
            var normalized = raw.replace('\\', '/')
            while (normalized.length > 1 && normalized.endsWith('/') && !isWindowsDriveRoot(normalized)) {
                normalized = normalized.substring(0, normalized.length - 1)
            }
            return if (isWindows) normalized.lowercase(Locale.ROOT) else normalized
        }

        fun projectSyncKey(root: Path, isWindows: Boolean = isWindowsOs()): String =
            sha256Hex(canonicalProjectPath(root, isWindows))

        internal fun sha256Hex(value: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
            return HexFormat.of().formatHex(digest)
        }

        fun hasLiveRecordingPeer(
            projectRoot: Path,
            syncRoot: Path? = null,
            nowMs: Long = System.currentTimeMillis(),
            isPidAlive: (Long) -> Boolean = ::defaultPidAlive
        ): Boolean {
            val root = (syncRoot ?: resolveSyncRoot()).toAbsolutePath().normalize()
            val peersDir = root.resolve(projectSyncKey(projectRoot)).resolve("peers")
            return listLivePeersIn(peersDir, excludeInstanceId = null, nowMs = nowMs, isPidAlive = isPidAlive)
                .any { it.recording }
        }

        internal fun isFreshTimestamp(isoTimestamp: String, ttlMs: Long, nowMs: Long = System.currentTimeMillis()): Boolean {
            return try {
                val then = Instant.parse(isoTimestamp).toEpochMilli()
                nowMs - then <= ttlMs
            } catch (_: Exception) {
                false
            }
        }

        private fun isWindowsOs(): Boolean = System.getProperty("os.name", "").startsWith("Windows")

        private fun isWindowsDriveRoot(path: String): Boolean =
            path.length == 3 && (path[0] in 'A'..'Z' || path[0] in 'a'..'z') && path[1] == ':' && path[2] == '/'

        private fun defaultPidAlive(pid: Long): Boolean =
            pid > 0 && ProcessHandle.of(pid).map { it.isAlive }.orElse(false)

        private fun formatIsoUtc(epochMs: Long): String = isoUtc.format(Instant.ofEpochMilli(epochMs))

        private fun normalizeExclusions(paths: Collection<String>): List<String> =
            paths.map { it.lowercase(Locale.ROOT) }.filter { it.isNotBlank() && isPortableRelativePath(it) }.distinct().sorted()

        private fun listLivePeersIn(
            peersDir: Path,
            excludeInstanceId: String?,
            nowMs: Long,
            isPidAlive: (Long) -> Boolean
        ): List<SyncPeer> {
            if (!Files.exists(peersDir, NOFOLLOW_LINKS) || !Files.isDirectory(peersDir, NOFOLLOW_LINKS)) {
                return emptyList()
            }
            val result = mutableListOf<SyncPeer>()
            try {
                Files.list(peersDir).use { stream ->
                    for (entry in stream) {
                        val name = entry.fileName.toString()
                        if (!name.endsWith(".json") || name.startsWith(".tmp-")) continue
                        if (!Files.isRegularFile(entry, NOFOLLOW_LINKS)) continue
                        val text = readFileSafe(entry)
                        val peer = text?.let(::parsePeer)
                        if (peer == null) {
                            try {
                                val ageMs = nowMs - Files.getLastModifiedTime(entry, NOFOLLOW_LINKS).toMillis()
                                if (ageMs > PEER_TTL_MS) Files.deleteIfExists(entry)
                            } catch (_: Exception) {
                            }
                            continue
                        }
                        val alive = (nowMs - peer.updatedAtMs <= PEER_TTL_MS) && isPidAlive(peer.pid)
                        if (!alive) {
                            try {
                                Files.deleteIfExists(entry)
                            } catch (_: Exception) {
                            }
                            continue
                        }
                        if (excludeInstanceId == null || peer.instanceId != excludeInstanceId) {
                            result.add(peer)
                        }
                    }
                }
            } catch (_: Exception) {
                return emptyList()
            }
            result.sortBy { it.instanceId }
            return result
        }

        private fun ensurePrivateDirectory(dir: Path) {
            if (Files.exists(dir, NOFOLLOW_LINKS)) {
                check(Files.isDirectory(dir, NOFOLLOW_LINKS)) { "Unsafe sync directory: $dir" }
                return
            }
            val parent = dir.parent
            if (parent != null && !Files.exists(parent)) {
                ensurePrivateDirectory(parent)
            }
            try {
                Files.createDirectory(dir, *dir.privateAttributes(directory = true))
            } catch (_: FileAlreadyExistsException) {
                // Another IDE instance may have created the same directory concurrently.
            }
            check(Files.isDirectory(dir, NOFOLLOW_LINKS)) { "Unsafe sync directory: $dir" }
        }

        private fun atomicWrite(target: Path, content: String) {
            val parent = target.parent
            ensurePrivateDirectory(parent)
            if (Files.exists(target, NOFOLLOW_LINKS) && !Files.isRegularFile(target, NOFOLLOW_LINKS)) {
                throw IllegalStateException("Unsafe sync file: $target")
            }
            val temp = parent.resolve(".tmp-${UUID.randomUUID()}.json")
            try {
                val bytes = content.toByteArray(Charsets.UTF_8)
                FileChannel.open(temp, setOf(WRITE, CREATE_NEW, NOFOLLOW_LINKS), *temp.privateAttributes()).use { channel ->
                    val buffer = ByteBuffer.wrap(bytes)
                    while (buffer.hasRemaining()) channel.write(buffer)
                }
                try {
                    retryFileAccess { Files.move(temp, target, ATOMIC_MOVE, REPLACE_EXISTING) }
                } catch (_: AtomicMoveNotSupportedException) {
                    retryFileAccess { Files.move(temp, target, REPLACE_EXISTING) }
                }
            } finally {
                try {
                    Files.deleteIfExists(temp)
                } catch (_: Exception) {
                }
            }
        }

        private fun readFileSafe(path: Path): String? {
            return try {
                if (!Files.isRegularFile(path, NOFOLLOW_LINKS)) return null
                if (Files.size(path) > MAX_JSON_BYTES) return null
                Files.newInputStream(path, NOFOLLOW_LINKS).use { it.readBytes().toString(Charsets.UTF_8) }
            } catch (_: Exception) {
                null
            }
        }

        private fun encodeObject(fields: Map<String, Any?>): String {
            val writer = StringWriter()
            RecordingJson(writer).writeBatch(listOf(fields))
            return writer.toString()
        }

        private fun encodeState(state: SyncState): String = encodeObject(
            linkedMapOf(
                "version" to state.version,
                "projectPath" to state.projectPath,
                "syncGroupId" to state.syncGroupId,
                "active" to state.active,
                "mode" to if (state.mode == CaptureMode.WITH_KEYS) "with_keys" else "edits",
                "fileCopies" to state.fileCopies,
                "excludedPaths" to state.excludedPaths,
                "updatedBy" to state.updatedBy,
                "updatedByEditor" to state.updatedByEditor,
                "updatedByIde" to state.updatedByIde,
                "startedAt" to state.startedAt,
                "updatedAt" to state.updatedAt,
                "revision" to state.revision
            )
        )

        private fun encodePeer(peer: SyncPeer): String = encodeObject(
            linkedMapOf(
                "version" to peer.version,
                "instanceId" to peer.instanceId,
                "editor" to peer.editor,
                "ideName" to peer.ideName,
                "pid" to peer.pid,
                "recording" to peer.recording,
                "syncGroupId" to peer.syncGroupId,
                "sessionId" to peer.sessionId,
                "sessionFile" to peer.sessionFile,
                "updatedAtMs" to peer.updatedAtMs
            )
        )

        internal fun parseState(json: String): SyncState? {
            val map = parseJsonObject(json) ?: return null
            if ((map["version"] as? Number)?.toInt() != 1) return null
            val projectPath = map["projectPath"] as? String ?: return null
            val syncGroupId = (map["syncGroupId"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val active = map["active"] as? Boolean ?: return null
            val mode = when (map["mode"] as? String) {
                "edits" -> CaptureMode.EDITS
                "with_keys" -> CaptureMode.WITH_KEYS
                else -> return null
            }
            val fileCopies = map["fileCopies"] as? Boolean ?: return null
            val excludedRaw = map["excludedPaths"] as? List<*> ?: return null
            val excluded = normalizeExclusions(excludedRaw.mapNotNull { it as? String })
            val updatedBy = (map["updatedBy"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val updatedByEditor = (map["updatedByEditor"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val updatedByIde = (map["updatedByIde"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val startedAt = (map["startedAt"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val updatedAt = (map["updatedAt"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val revision = (map["revision"] as? Number)?.toInt()?.takeIf { it > 0 } ?: return null
            return SyncState(
                version = 1,
                projectPath = projectPath,
                syncGroupId = syncGroupId,
                active = active,
                mode = mode,
                fileCopies = fileCopies,
                excludedPaths = excluded,
                updatedBy = updatedBy,
                updatedByEditor = updatedByEditor,
                updatedByIde = updatedByIde,
                startedAt = startedAt,
                updatedAt = updatedAt,
                revision = revision
            )
        }

        internal fun parsePeer(json: String): SyncPeer? {
            val map = parseJsonObject(json) ?: return null
            if ((map["version"] as? Number)?.toInt() != 1) return null
            val instanceId = (map["instanceId"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val editor = (map["editor"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val ideName = (map["ideName"] as? String)?.takeIf { it.isNotBlank() } ?: return null
            val pid = (map["pid"] as? Number)?.toLong()?.takeIf { it > 0 } ?: return null
            val recording = map["recording"] as? Boolean ?: return null
            val syncGroupId = when (val v = map["syncGroupId"]) {
                null -> null
                is String -> v.takeIf { it.isNotBlank() }
                else -> return null
            }
            val sessionId = when (val v = map["sessionId"]) {
                null -> null
                is String -> v.takeIf { it.isNotBlank() }
                else -> return null
            }
            val sessionFile = when (val v = map["sessionFile"]) {
                null -> null
                is String -> v.takeIf { it.isNotBlank() }
                else -> return null
            }
            val updatedAtMs = (map["updatedAtMs"] as? Number)?.toLong() ?: return null
            return SyncPeer(
                version = 1,
                instanceId = instanceId,
                editor = editor,
                ideName = ideName,
                pid = pid,
                recording = recording,
                syncGroupId = syncGroupId,
                sessionId = sessionId,
                sessionFile = sessionFile,
                updatedAtMs = updatedAtMs
            )
        }

        @Suppress("UNCHECKED_CAST")
        internal fun parseJsonObject(json: String): Map<String, Any?>? {
            return try {
                val parser = LightweightJsonParser(json)
                val value = parser.parseRoot()
                value as? Map<String, Any?>
            } catch (_: Exception) {
                null
            }
        }
    }
}

/**
 * Minimal RFC 8259 JSON parser using only JDK standard library classes.
 * Bounded nesting depth prevents stack overflow on malformed inputs.
 */
private class LightweightJsonParser(private val text: String) {
    private var pos = 0

    fun parseRoot(): Any? {
        skipWhitespace()
        val value = parseValue(0)
        skipWhitespace()
        if (pos != text.length) throw IllegalArgumentException("Trailing JSON content")
        return value
    }

    private fun parseValue(depth: Int): Any? {
        if (depth > 16) throw IllegalArgumentException("JSON nesting too deep")
        skipWhitespace()
        if (pos >= text.length) throw IllegalArgumentException("Unexpected end of JSON")
        return when (text[pos]) {
            '{' -> parseObject(depth + 1)
            '[' -> parseArray(depth + 1)
            '"' -> parseString()
            't' -> { expect("true"); true }
            'f' -> { expect("false"); false }
            'n' -> { expect("null"); null }
            '-', in '0'..'9' -> parseNumber()
            else -> throw IllegalArgumentException("Unexpected character at $pos")
        }
    }

    private fun parseObject(depth: Int): Map<String, Any?> {
        pos++ // '{'
        skipWhitespace()
        val map = linkedMapOf<String, Any?>()
        if (pos < text.length && text[pos] == '}') {
            pos++
            return map
        }
        while (true) {
            skipWhitespace()
            if (pos >= text.length || text[pos] != '"') throw IllegalArgumentException("Expected object key")
            val key = parseString()
            skipWhitespace()
            if (pos >= text.length || text[pos] != ':') throw IllegalArgumentException("Expected ':'")
            pos++
            val value = parseValue(depth)
            map[key] = value
            skipWhitespace()
            if (pos >= text.length) throw IllegalArgumentException("Unterminated object")
            when (text[pos]) {
                ',' -> pos++
                '}' -> { pos++; return map }
                else -> throw IllegalArgumentException("Expected ',' or '}'")
            }
        }
    }

    private fun parseArray(depth: Int): List<Any?> {
        pos++ // '['
        skipWhitespace()
        val list = mutableListOf<Any?>()
        if (pos < text.length && text[pos] == ']') {
            pos++
            return list
        }
        while (true) {
            list.add(parseValue(depth))
            skipWhitespace()
            if (pos >= text.length) throw IllegalArgumentException("Unterminated array")
            when (text[pos]) {
                ',' -> pos++
                ']' -> { pos++; return list }
                else -> throw IllegalArgumentException("Expected ',' or ']'")
            }
        }
    }

    private fun parseString(): String {
        pos++ // opening '"'
        val out = StringBuilder()
        while (pos < text.length) {
            val c = text[pos++]
            when (c) {
                '"' -> return out.toString()
                '\\' -> {
                    if (pos >= text.length) throw IllegalArgumentException("Unterminated escape")
                    when (val esc = text[pos++]) {
                        '"', '\\', '/' -> out.append(esc)
                        'b' -> out.append('\b')
                        'f' -> out.append('\u000C')
                        'n' -> out.append('\n')
                        'r' -> out.append('\r')
                        't' -> out.append('\t')
                        'u' -> {
                            if (pos + 4 > text.length) throw IllegalArgumentException("Truncated unicode escape")
                            val code = text.substring(pos, pos + 4).toInt(16)
                            out.append(code.toChar())
                            pos += 4
                        }
                        else -> throw IllegalArgumentException("Invalid escape '\\$esc'")
                    }
                }
                else -> {
                    if (c.code < 0x20) throw IllegalArgumentException("Unescaped control character")
                    out.append(c)
                }
            }
        }
        throw IllegalArgumentException("Unterminated string")
    }

    private fun parseNumber(): Number {
        val start = pos
        if (text[pos] == '-') pos++
        if (pos >= text.length || text[pos] !in '0'..'9') throw IllegalArgumentException("Invalid number")
        if (text[pos] == '0') {
            pos++
        } else {
            while (pos < text.length && text[pos] in '0'..'9') pos++
        }
        var isFloat = false
        if (pos < text.length && text[pos] == '.') {
            isFloat = true
            pos++
            if (pos >= text.length || text[pos] !in '0'..'9') throw IllegalArgumentException("Invalid fraction")
            while (pos < text.length && text[pos] in '0'..'9') pos++
        }
        if (pos < text.length && (text[pos] == 'e' || text[pos] == 'E')) {
            isFloat = true
            pos++
            if (pos < text.length && (text[pos] == '+' || text[pos] == '-')) pos++
            if (pos >= text.length || text[pos] !in '0'..'9') throw IllegalArgumentException("Invalid exponent")
            while (pos < text.length && text[pos] in '0'..'9') pos++
        }
        val slice = text.substring(start, pos)
        return if (isFloat) slice.toDouble() else slice.toLong()
    }

    private fun expect(literal: String) {
        if (!text.startsWith(literal, pos)) throw IllegalArgumentException("Expected '$literal'")
        pos += literal.length
    }

    private fun skipWhitespace() {
        while (pos < text.length) {
            when (text[pos]) {
                ' ', '\t', '\r', '\n' -> pos++
                else -> return
            }
        }
    }
}
