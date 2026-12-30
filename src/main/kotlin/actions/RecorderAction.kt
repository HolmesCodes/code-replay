package actions

import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.components.service
import com.intellij.openapi.project.DumbAwareAction
import recorder.EditorRecordingManager
import recorder.View

abstract class RecorderAction(private val requiredState: Boolean? = null) : DumbAwareAction() {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val project = e.project
        e.presentation.isEnabled = project?.basePath != null && (requiredState == null ||
            project.service<EditorRecordingManager>().let { it.isRecording() == requiredState && !it.isTransferring() })
    }

    final override fun actionPerformed(e: AnActionEvent) {
        e.project?.service<EditorRecordingManager>()?.let(::perform)
    }

    protected abstract fun perform(manager: EditorRecordingManager)
}

class OpenFileReplayAction : RecorderAction() {
    override fun perform(manager: EditorRecordingManager) = manager.open(View.CURRENT)
}

class OpenSessionReplayAction : RecorderAction() {
    override fun perform(manager: EditorRecordingManager) = manager.open(View.SESSION)
}

class OpenHistoryAction : RecorderAction() {
    override fun perform(manager: EditorRecordingManager) = manager.open(View.HISTORY)
}

class OpenPlayerAction : RecorderAction() {
    override fun perform(manager: EditorRecordingManager) = manager.open(View.PLAYER)
}

class OpenFolderAction : RecorderAction() {
    override fun perform(manager: EditorRecordingManager) = manager.open(View.FOLDER)
}

class RecordingOptionsAction : RecorderAction(false) {
    override fun perform(manager: EditorRecordingManager) = manager.recordingOptions()
}

class BackUpRecordingsAction : RecorderAction(false) {
    override fun perform(manager: EditorRecordingManager) = manager.backUpRecordings()
}

class RestoreRecordingsAction : RecorderAction(false) {
    override fun perform(manager: EditorRecordingManager) = manager.restoreRecordings()
}
