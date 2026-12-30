package actions

import recorder.EditorRecordingManager

class StartRecordingAction : RecorderAction(false) {
    override fun perform(manager: EditorRecordingManager) = manager.startRecording()
}
