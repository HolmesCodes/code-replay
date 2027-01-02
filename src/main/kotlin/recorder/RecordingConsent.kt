package recorder

import com.intellij.ide.util.PropertiesComponent
import com.intellij.openapi.project.Project
import java.util.Locale

internal enum class CaptureMode { EDITS, WITH_KEYS }

internal data class RecordingOptions(
    val mode: CaptureMode = CaptureMode.EDITS,
    val remember: Boolean = false,
    val fileCopies: Boolean = true,
    val excluded: Set<String> = emptySet(),
    val syncSessions: Boolean = true
)

/** A project cannot opt a user into recording. Only the application's local settings are trusted. */
internal class RecordingConsent(project: Project) {
    private val property = "dev.codereplay.recorder.consent.v1." + project.locationHash
    private val excluded = "dev.codereplay.recorder.exclusions.v1." + project.locationHash
    private val compact = "dev.codereplay.recorder.compact.v1." + project.locationHash
    private val sync = "dev.codereplay.recorder.sync.v1." + project.locationHash
    private val preferences get() = PropertiesComponent.getInstance()

    var prompt: (RecordingOptions, Boolean) -> RecordingOptions? = { options, start ->
        val dialog = RecordingOptionsDialog(project, options, start)
        if (dialog.showAndGet()) dialog.selection() else null
    }

    fun current(): CaptureMode? {
        val selected = preferences.getValue(property) ?: return null
        return CaptureMode.entries.firstOrNull { it.name == selected }
    }

    fun forget() = preferences.unsetValue(property)

    fun fileCopies() = !preferences.getBoolean(compact, false)

    fun syncSessions() = preferences.getBoolean(sync, true)

    fun setSyncSessions(value: Boolean) = preferences.setValue(sync, value, true)

    fun excludedPaths(): Set<String> = preferences.getList(excluded).orEmpty().toSet()

    fun setExcludedPaths(paths: Collection<String>) {
        val normalized = paths.map { it.lowercase(Locale.ROOT) }
            .filter { it.isNotBlank() && isPortableRelativePath(it) }
            .distinct()
            .sorted()
        preferences.setList(excluded, normalized)
    }

    fun exclude(relative: String, value: Boolean) {
        val paths = excludedPaths().toMutableSet()
        val key = relative.lowercase(Locale.ROOT)
        if (value) paths.add(key) else paths.remove(key)
        preferences.setList(excluded, paths)
    }

    fun choose(start: Boolean): CaptureMode? {
        val saved = current()
        val options = RecordingOptions(saved ?: CaptureMode.EDITS, saved != null, fileCopies(), excludedPaths(), syncSessions())
        val result = prompt(options, start) ?: return null
        if (result.remember) preferences.setValue(property, result.mode.name) else forget()
        preferences.setValue(compact, !result.fileCopies, false)
        preferences.setList(excluded, result.excluded)
        preferences.setValue(sync, result.syncSessions, true)
        return result.mode
    }
}
