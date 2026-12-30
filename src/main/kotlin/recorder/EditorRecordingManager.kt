package recorder

import com.intellij.ide.BrowserUtil
import com.intellij.ide.actions.RevealFileAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationInfo
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ApplicationNamesInfo
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.fileChooser.FileChooserFactory
import com.intellij.openapi.fileChooser.FileSaverDescriptor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.util.messages.Topic
import java.nio.file.Path
import java.time.Instant
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

enum class View { CURRENT, SESSION, HISTORY, FOLDER, PLAYER }

@Service(Service.Level.PROJECT)
class EditorRecordingManager(private val project: Project) : Disposable {
    companion object {
        val RECORDING_STATE_TOPIC: Topic<RecordingStateListener> =
            Topic.create("Code Replay recording state", RecordingStateListener::class.java)
    }

    private val worker = ScheduledThreadPoolExecutor(1) { task ->
        Thread(task, "Code Replay storage").apply { isDaemon = true }
    }.apply {
        removeOnCancelPolicy = true
        setKeepAliveTime(10, TimeUnit.SECONDS)
        allowCoreThreadTimeOut(true)
    }
    internal val consent = RecordingConsent(project)
    private var stopped = CompletableFuture.completedFuture<Void>(null)
    @Volatile private var session: RecordingSession? = null
    @Volatile private var transferring = false
    @Volatile private var latestPath: Path? = null

    fun isRecording() = session != null
    fun isTransferring() = transferring
    fun includesKeys() = session?.includeKeys == true
    fun skippingCurrentFile() = session?.skippingCurrentFile == true

    private fun selectedSource(): Source? {
        val root = project.basePath?.let { Path.of(it).normalize() } ?: return null
        val editor = FileEditorManager.getInstance(project).selectedTextEditor ?: return null
        val file = FileDocumentManager.getInstance().getFile(editor.document) ?: return null
        return projectSource(root, file)
    }

    fun currentFileExcluded(): Boolean? {
        val source = selectedSource() ?: return null
        return source.relativePath.lowercase(Locale.ROOT) in consent.excludedPaths()
    }

    fun excludeCurrentFile(value: Boolean) {
        if (project.isDisposed || isRecording() || transferring) return
        selectedSource()?.let { consent.exclude(it.relativePath, value) }
    }

    fun recordingOptions() {
        if (!isRecording() && !transferring && !project.isDisposed) consent.choose(start = false)
    }

    fun startRecording() {
        if (isRecording() || transferring || project.isDisposed) return
        val root = project.basePath?.let { Path.of(it).normalize() } ?: return
        val mode = consent.current() ?: consent.choose(start = true) ?: return
        if (isRecording() || transferring || project.isDisposed) return
        val clock = SessionClock(
            ApplicationNamesInfo.getInstance().fullProductName, ApplicationInfo.getInstance().fullVersion,
            fileCopies = consent.fileCopies()
        )
        val paths = RecordingPaths(root)
        val store = RecordingStore(paths, clock, worker, notice = { message ->
            ApplicationManager.getApplication().invokeLater {
                if (!project.isDisposed) report(message)
            }
        }) { error ->
            ApplicationManager.getApplication().invokeLater {
                if (!project.isDisposed) {
                    if (session?.store?.sessionPath == paths.sessions.resolve(clock.fileName)) {
                        stopRecording()
                    }
                    if (latestPath == paths.sessions.resolve(clock.fileName)) latestPath = null
                    if (error is RecordingBusy || error is QueueFull) report(error.message.orEmpty())
                    else report("Saving stopped. Check disk space and permissions. Earlier sessions are still in the recordings folder.", error)
                }
            }
        }
        val sessionDisposable = Disposer.newDisposable("Code Replay session")
        val created = RecordingSession(project, root, store, sessionDisposable, mode == CaptureMode.WITH_KEYS,
            consent.excludedPaths()) { if (isRecording()) publishState(true) }
        session = created
        latestPath = store.sessionPath
        try {
            created.start()
            // Reserve the writer lock and persist the initial snapshot without waiting for the timer.
            store.flushNow()
            publishState(true)
        } catch (error: Exception) {
            stopRecording()
            latestPath = null
            report("Could not start recording.", error)
        }
    }

    fun stopRecording() {
        val active = session ?: return
        session = null
        try {
            active.flushPosition()
        } finally {
            try {
                Disposer.dispose(active.sessionDisposable)
            } finally {
                stopped = active.store.close()
                publishState(false)
            }
        }
    }

    fun flushNow(): CompletableFuture<Void> {
        val active = session ?: return stopped
        active.flushPosition()
        return active.store.flushNow()
    }

    fun backUpRecordings() {
        if (project.isDisposed || isRecording() || transferring) return
        val descriptor = FileSaverDescriptor(
            "Back Up Recordings",
            "Choose a new ZIP outside the project. Includes private code, deletions and any recorded keys. Unencrypted.",
            "zip"
        )
        val picker = FileChooserFactory.getInstance().createSaveFileDialog(descriptor, project)
        val name = "code-replay-backup-" + RecorderMetadata.sessionDate.format(Instant.now()) + ".zip"
        val target = picker.save(Path.of(System.getProperty("user.home")), name)?.file?.toPath() ?: return
        if (project.isDisposed || isRecording() || transferring) return
        notifyTransfer(backUpTo(target), restoring = false)
    }

    fun restoreRecordings() {
        if (project.isDisposed || isRecording() || transferring) return
        val descriptor = FileChooserDescriptorFactory.createSingleFileDescriptor("zip")
            .withTitle("Restore Code Replay Backup")
            .withDescription("Select a Code Replay backup ZIP. Existing histories and project files will stay unchanged.")
        val source = FileChooser.chooseFile(descriptor, project, null)?.toNioPath() ?: return
        if (project.isDisposed || isRecording() || transferring) return
        notifyTransfer(restoreFrom(source), restoring = true)
    }

    private fun notifyTransfer(task: CompletableFuture<Int>, restoring: Boolean) {
        task.whenComplete { count, error ->
            ApplicationManager.getApplication().invokeLater {
                if (!project.isDisposed) {
                    if (error == null) {
                        val text = if (restoring) "Restored $count recording files. Choose Open Replay Player (All Sessions) to view them."
                        else "Backup saved and verified. Copied $count recording files."
                        NotificationGroupManager.getInstance().getNotificationGroup("CodeReplayRecorder.Notifications")
                            .createNotification("Code Replay", text, NotificationType.INFORMATION).notify(project)
                    } else {
                        val cause = error.cause ?: error
                        when (cause) {
                            is ReplayError, is RecordingBusy -> report(cause.message.orEmpty())
                            else -> report(if (restoring) "Restore failed. Check the backup ZIP, free space and permissions."
                                else "Backup failed. Original recordings are unchanged. Check disk space and permissions.", error)
                        }
                    }
                }
            }
        }
    }

    internal fun backUpTo(destination: Path) = transfer { RecordingBackup.create(it, destination) }

    internal fun restoreFrom(source: Path) = transfer { paths ->
        RecordingRestore.restore(paths, source).also { latestPath = null }
    }

    /** Queue behind any final stop flush, including when a previous write failed. */
    private fun transfer(operation: (RecordingPaths) -> Int): CompletableFuture<Int> {
        check(!isRecording() && !transferring && !project.isDisposed)
        val paths = RecordingPaths(Path.of(checkNotNull(project.basePath)))
        transferring = true
        return CompletableFuture.supplyAsync({ operation(paths) }, worker)
            .whenComplete { _, _ -> transferring = false }
    }

    fun open(view: View) {
        val root = project.basePath?.let { Path.of(it).normalize() } ?: return
        val paths = RecordingPaths(root)
        val current = if (view == View.CURRENT) {
            val editors = FileEditorManager.getInstance(project)
            val file = editors.selectedTextEditor?.let { FileDocumentManager.getInstance().getFile(it.document) }
                ?: editors.selectedFiles.firstOrNull()
            val source = file?.let { projectSource(root, it) }
            if (source == null) {
                report("Select an eligible text file in this project.")
                return
            }
            source.relativePath
        } else null
        val latest = latestPath
        // A failed previous write must not prevent the user opening an older session.
        val ready = if (!isRecording() || view == View.FOLDER) flushNow().handle { _, _ -> null } else flushNow()
        ready.thenApplyAsync({
            if (view != View.PLAYER) paths.requireHistory()
            when (view) {
                View.FOLDER -> null
                View.PLAYER -> ReplayPage.standalone()
                View.CURRENT -> ReplayPage.current(paths, checkNotNull(current))
                View.HISTORY -> ReplayPage.create(paths, paths.history(), "history")
                View.SESSION -> ReplayPage.create(paths, listOfNotNull(paths.latest(latest)), "session")
            }
        }, worker).whenComplete { page, error ->
            ApplicationManager.getApplication().invokeLater {
                if (!project.isDisposed) {
                    if (error != null) {
                        report(error.cause?.let { (it as? ReplayError)?.message }
                            ?: "Could not open the recording. Check the project folder.", error)
                    } else if (view == View.FOLDER) {
                        try {
                            RevealFileAction.openDirectory(paths.folder)
                        } catch (error: Exception) {
                            report("Open .code-recordings in the project folder to view your recordings.", error)
                        }
                    } else if (page != null) {
                        BrowserUtil.browse(page.toUri())
                    }
                }
            }
        }
    }

    private fun report(message: String, error: Throwable? = null) {
        if (error != null) Logger.getInstance(javaClass).warn(message, error)
        NotificationGroupManager.getInstance().getNotificationGroup("CodeReplayRecorder.Notifications")
            .createNotification("Code Replay", message, NotificationType.WARNING).notify(project)
    }

    private fun publishState(active: Boolean) {
        if (!project.isDisposed) project.messageBus.syncPublisher(RECORDING_STATE_TOPIC).recordingStateChanged(active)
    }

    override fun dispose() {
        val app = ApplicationManager.getApplication()
        val active = session
        if (active != null && !app.isDispatchThread) {
            // A background unload may own a read lock. Never block waiting for the EDT
            // under that lock. Stop accepting events now and detach Swing on the EDT.
            session = null
            stopped = active.store.close()
            val detach = Runnable { Disposer.dispose(active.sessionDisposable) }
            if (app.isReadAccessAllowed) app.invokeLater(detach, ModalityState.any())
            else app.invokeAndWait(detach, ModalityState.any())
        } else stopRecording()
        worker.shutdown()
        try {
            if (!worker.awaitTermination(5, TimeUnit.SECONDS) && stopped.isDone) worker.shutdownNow()
        } catch (_: InterruptedException) {
            if (stopped.isDone) worker.shutdownNow()
            Thread.currentThread().interrupt()
        }
    }
}
