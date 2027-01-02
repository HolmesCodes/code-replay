package recorder

import java.nio.file.Path
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID

internal object RecorderMetadata {
    const val VERSION = "2.3.0"
    const val SUFFIX = ".recording.jsonl.gz"
    const val FOLDER = ".code-recordings"
    const val LIMIT = 5 * 1024 * 1024

    val sessionDate: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneOffset.UTC)
}

private val deviceName = Regex("""(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])""", RegexOption.IGNORE_CASE)

/** The same relative path must be safe in a Unix project, a Windows project and a ZIP entry. */
internal fun isPortablePart(part: String): Boolean {
    if (part.isBlank() || part.endsWith('.') || part.endsWith(' ') || part.equals(".git", true)) return false
    if (part.any { it.code < 32 || it in "<>:\"/\\|?*" }) return false
    return !deviceName.matches(part.substringBefore('.').trimEnd())
}

internal fun isPortableRelativePath(path: String) = path.split('/').all(::isPortablePart)

internal data class Source(val relativePath: String, val language: String, val extension: String) {
    val fields = mapOf(
        "document" to relativePath,
        "relativePath" to relativePath,
        "language" to language,
        "extension" to extension
    )

    companion object {
        private val hidden = setOf(
            ".git", ".idea", "build", "out", "target", "node_modules", RecorderMetadata.FOLDER,
            ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud", ".config", ".vault"
        )
        private val privateFiles = setOf(
            "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".npmrc", ".netrc", "_netrc", ".pypirc",
            ".git-credentials", ".htpasswd", ".pgpass", ".yarnrc.yml", "auth.json", "local.properties",
            "gradle.properties", "service-account.json", "kubeconfig", "tokens.json", ".envrc",
            "authorized_keys", "code-replay.html", "code-replay-events.jsonl", "code-replay-ml-dataset.jsonl",
            "service_account.json", ".pg_service.conf", ".gitconfig", ".gitconfig.local"
        )
        private val privateExtensions = setOf("pem", "key", "pfx", "p12", "jks", "keystore", "kdbx", "ovpn", "env", "p8", "ppk", "gpg", "tfvars")
        private val languages = mapOf(
            "cpp" to "C++", "cc" to "C++", "cxx" to "C++", "hpp" to "C++", "hxx" to "C++",
            "h" to "C/C++", "inl" to "C++", "c" to "C", "rs" to "Rust", "kt" to "Kotlin", "kts" to "Kotlin",
            "py" to "Python", "java" to "Java", "js" to "JavaScript", "ts" to "TypeScript", "md" to "Markdown",
            "yml" to "YAML", "yaml" to "YAML", "cmake" to "CMake", "json" to "JSON"
        )

        fun from(root: Path, path: Path, binary: Boolean, size: Long, fileType: String): Source? {
            if (binary || size !in 0L..RecorderMetadata.LIMIT.toLong() || !path.startsWith(root) || path == root || path.normalize() != path) return null
            val relative = root.relativize(path)
            for (part in relative) {
                val name = part.toString().lowercase(Locale.ROOT)
                if (name in hidden || !isPortablePart(name) || name.startsWith("kubeconfig") ||
                    name.startsWith("code-replay-backup-") || name.endsWith(".env.local") ||
                    "access_token" in name || "access-token" in name || "api_key" in name || "api-key" in name ||
                    name.startsWith("cmake-build-") || name.startsWith(".replay-restore-") ||
                    name.startsWith(".env") || "secret" in name || "password" in name || "passwd" in name ||
                    "passphrase" in name || "credential" in name || "private_key" in name || "private-key" in name ||
                    name.substringAfterLast('.', "") in privateExtensions || name.contains(".recording.jsonl") ||
                    name.endsWith(".replay.html") || name in privateFiles
                ) return null
            }
            val name = path.fileName.toString()
            val extension = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
            val language = if (name.equals("CMakeLists.txt", true)) "CMake" else languages[extension] ?: fileType
            return Source(relative.joinToString("/"), language, extension)
        }
    }
}

internal typealias Fields = Map<String, Any?>

/** Event order is assigned on the producer side, never when the disk catches up. */
internal class SessionClock @JvmOverloads constructor(
    private val ideName: String,
    private val ideVersion: String,
    private val nanoTime: () -> Long = System::nanoTime,
    private val now: () -> Instant = Instant::now,
    val fileCopies: Boolean = true,
    val syncGroupId: String? = null
) {
    val id = UUID.randomUUID().toString()
    val fileName = "session-${RecorderMetadata.sessionDate.format(now())}-$id" +
        (if (fileCopies) "" else "-compact") + RecorderMetadata.SUFFIX
    private val origin = nanoTime()
    private var last = 0L
    private var sequence = 0L

    fun event(type: String, source: Source?, fields: Fields): Fields {
        val elapsed = (nanoTime() - origin).coerceAtLeast(last)
        val event = linkedMapOf<String, Any?>(
            "schemaVersion" to 2, "seq" to ++sequence, "sessionId" to id, "type" to type,
            "editor" to "jetbrains", "ideName" to ideName, "ideVersion" to ideVersion,
            "recorderVersion" to RecorderMetadata.VERSION, "timestamp" to now().toString(),
            "monoNs" to elapsed, "dtMs" to (elapsed - last) / 1e6
        )
        last = elapsed
        if (source != null) event.putAll(source.fields)
        event.putAll(fields)
        return event
    }
}

/** Preserve the initial key-down across repeats. Clear on focus loss to avoid phantom holds. */
internal class KeyTiming {
    private data class Key(val code: Int, val location: Int, val character: Char?)
    private val pressed = mutableMapOf<Key, Long>()
    private var lastRelease: Long? = null
    private var lastDown: Long? = null

    @JvmOverloads
    fun update(code: Int, location: Int, down: Boolean, now: Long, character: Char? = null): Fields {
        // Some layouts deliver VK_UNDEFINED for multiple simultaneously held characters.
        val id = Key(code, location, character?.lowercaseChar()?.takeIf { code == 0 })
        val first = if (down) pressed.putIfAbsent(id, now) else pressed.remove(id)
        val repeat = down && first != null
        val deltas = mapOf(
            "isAutoRepeat" to repeat,
            "holdMs" to if (down) null else first?.let { (now - it) / 1e6 },
            "flightMs" to if (down && !repeat) lastRelease?.let { (now - it) / 1e6 } else null,
            "interDownMs" to if (down && !repeat) lastDown?.let { (now - it) / 1e6 } else null
        )
        if (!down && first != null) lastRelease = now
        if (down && !repeat) lastDown = now
        return deltas
    }

    fun clear() {
        pressed.clear()
        lastRelease = null
        lastDown = null
    }
}

internal fun editKind(command: String?, undo: Boolean, redo: Boolean, old: String, new: String): String {
    val action = command.orEmpty().lowercase(Locale.ROOT)
    return when {
        undo -> "undo"
        redo -> "redo"
        "paste" in action || "вставить" in action -> "paste"
        "completion" in action || "complete" in action || "дополнени" in action -> "completion"
        "reformat" in action || "переформатир" in action -> "reformat"
        new.isEmpty() -> "delete"
        old.isNotEmpty() -> "replace"
        new.startsWith('\n') && new.drop(1).all { it == ' ' || it == '\t' } -> "newline"
        new.codePointCount(0, new.length) == 1 -> "typing"
        else -> "insert"
    }
}
