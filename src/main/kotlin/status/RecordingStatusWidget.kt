package status

import com.intellij.openapi.actionSystem.ActionGroup
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.components.service
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.ui.popup.ListPopup
import com.intellij.openapi.util.IconLoader
import com.intellij.openapi.wm.StatusBar
import com.intellij.openapi.wm.StatusBarWidget
import com.intellij.openapi.wm.StatusBarWidgetFactory
import recorder.EditorRecordingManager
import recorder.RecordingStateListener
import javax.swing.Icon

private const val ID = "code-replay-status"

class RecordingStatusWidgetFactory : StatusBarWidgetFactory {
    override fun getId() = ID
    override fun getDisplayName() = "Code Replay"
    override fun isAvailable(project: Project) = project.basePath != null
    override fun createWidget(project: Project): StatusBarWidget = RecordingStatusWidget(project)
    override fun canBeEnabledOn(statusBar: StatusBar) = true
}

private class RecordingStatusWidget(private val project: Project) :
    StatusBarWidget.Multiframe, StatusBarWidget.MultipleTextValuesPresentation, RecordingStateListener {
    private val manager get() = project.service<EditorRecordingManager>()
    private val activeIcon = IconLoader.getIcon("/icons/recording.svg", javaClass)
    private val idleIcon = IconLoader.getIcon("/icons/recorder.svg", javaClass)
    private var bar: StatusBar? = null

    override fun ID() = ID
    override fun getPresentation() = this
    override fun copy(): StatusBarWidget = RecordingStatusWidget(project)
    override fun getIcon(): Icon = if (!project.isDisposed && manager.isRecording()) activeIcon else idleIcon
    override fun getSelectedValue() = when {
        project.isDisposed -> "Code Replay"
        !manager.isRecording() -> if (manager.remotePeerRecording() != null) "VS Code REC" else "Code Replay"
        manager.skippingCurrentFile() -> "REC · Skipped"
        manager.includesKeys() && manager.isSyncedWithPeer() -> "REC + Keys · Synced"
        manager.includesKeys() -> "REC + Keys"
        manager.isSyncedWithPeer() -> "REC · Synced"
        else -> "REC"
    }

    override fun getTooltipText() = when {
        project.isDisposed -> "Code Replay"
        !manager.isRecording() -> manager.remotePeerRecording()?.let {
            "$it is recording this project. Start recording to join."
        } ?: "Code Replay"
        manager.skippingCurrentFile() -> "This tab is excluded or unsupported. Recording continues for other project files."
        manager.includesKeys() && manager.isSyncedWithPeer() -> "Recording edits and keys in this project (synced with VS Code)"
        manager.includesKeys() -> "Recording edits and keys in this project"
        manager.isSyncedWithPeer() -> "Recording edits without keystrokes in this project (synced with VS Code)"
        else -> "Recording edits without keystrokes in this project"
    }

    override fun getPopup(): ListPopup {
        val group = ActionManager.getInstance().getAction("RecordEditor.Replay.TopMenu") as ActionGroup
        val context = DataContext { id -> if (CommonDataKeys.PROJECT.`is`(id)) project else null }
        return JBPopupFactory.getInstance().createActionGroupPopup(
            "Code Replay", group, context, JBPopupFactory.ActionSelectionAid.SPEEDSEARCH, true
        )
    }

    override fun install(statusBar: StatusBar) {
        bar = statusBar
        project.messageBus.connect(this).subscribe(EditorRecordingManager.RECORDING_STATE_TOPIC, this)
    }

    override fun recordingStateChanged(isRecording: Boolean) {
        bar?.updateWidget(ID)
    }

    override fun dispose() {
        bar = null
    }
}
