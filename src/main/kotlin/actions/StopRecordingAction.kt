package actions

import recorder.EditorRecordingManager

class StopRecordingAction : RecorderAction(true) {
    override fun perform(manager: EditorRecordingManager) = manager.stopRecording()
}
