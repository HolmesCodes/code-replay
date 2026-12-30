package actions

import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.ToggleAction
import com.intellij.openapi.actionSystem.Toggleable
import com.intellij.openapi.components.service
import com.intellij.openapi.project.DumbAware
import recorder.EditorRecordingManager

class ExcludeFileAction : ToggleAction(), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.EDT

    override fun update(e: AnActionEvent) {
        val manager = e.project?.service<EditorRecordingManager>()
        val excluded = manager?.takeUnless { it.isRecording() || it.isTransferring() }?.currentFileExcluded()
        e.presentation.isEnabled = excluded != null
        Toggleable.setSelected(e.presentation, excluded == true)
    }

    override fun isSelected(e: AnActionEvent) =
        e.project?.service<EditorRecordingManager>()?.currentFileExcluded() == true

    override fun setSelected(e: AnActionEvent, state: Boolean) {
        e.project?.service<EditorRecordingManager>()?.excludeCurrentFile(state)
    }
}
