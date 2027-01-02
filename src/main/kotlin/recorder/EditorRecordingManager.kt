package recorder

import com.intellij.ide.BrowserUtil
import com.intellij.ide.actions.RevealFileAction
import com.intellij.notification.NotificationAction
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
import java.nio.file.Files
import java.nio.file.Path
import java.time.Instant
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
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
    private val syncLock = Any()
    @Volatile private var sync: SessionSync? = null
    private var stopped = CompletableFuture.completedFuture<Void>(null)
    @Volatile private var session: RecordingSession? = null
    @Volatile private var transferring = false
    @Volatile private var latestPath: Path? = null
    @Volatile private var activeSyncGroupId: String? = null
    @Volatile private var syncedWithPeer = false
    @Volatile private var remotePeerIde: String? = null
    @Volatile private var remoteSyncGroupId: String? = null
    @Volatile private var notifiedSyncGroupId: String? = null
    @Volatile private var lastHandledActiveGroup: String? = null
    @Volatile private var lastExclusionRevision = 0
    @Volatile private var heartbeatTask: ScheduledFuture<*>? = null
    @Volatile private var syncPollTask: ScheduledFuture<*>? = null

    init {
        if (project.basePath != null) {
            syncPollTask = worker.scheduleWithFixedDelay(::pollSync, 1, 1, TimeUnit.SECONDS)
        }
    }

    fun isRecording() = session != null
    fun isTransferring() = transferring
    fun includesKeys() = session?.includeKeys == true
    fun skippingCurrentFile() = session?.skippingCurrentFile == true
    fun isSyncedWithPeer() = isRecording() && syncedWithPeer
    fun remotePeerRecording(): String? = if (isRecording()) null else remotePeerIde

    internal fun pollSyncNow(): CompletableFuture<Void> =
        CompletableFuture.runAsync(::pollSync, worker)

    private fun syncClient(): SessionSync? {
        val desiredRoot = SessionSync.resolveSyncRoot()
        sync?.takeIf { it.syncRoot == desiredRoot }?.let { return it }
        val base = project.basePath ?: return null
        val root = Path.of(base).normalize()
        if (!Files.isDirectory(root)) return null
        synchronized(syncLock) {
            sync?.takeIf { it.syncRoot == desiredRoot }?.let { return it }
            lastExclusionRevision = 0
            lastHandledActiveGroup = null
            notifiedSyncGroupId = null
            val ideName = ApplicationNamesInfo.getInstance().fullProductName
            return SessionSync(root, editor = "jetbrains", ideName = ideName, syncRoot = desiredRoot).also { sync = it }
        }
    }

    private inline fun runSyncQuietly(action: () -> Unit) {
        try {
            action()
        } catch (error: Exception) {
            Logger.getInstance(javaClass).debug("Cross-IDE sync operation failed", error)
        }
    }

    private fun submitSyncTask(task: () -> Unit) {
        if (worker.isShutdown) return
        try {
            worker.execute { runSyncQuietly(task) }
        } catch (_: RejectedExecutionException) {
        }
    }

    private fun invokeOnEdt(action: () -> Unit) {
        ApplicationManager.getApplication().invokeLater {
            if (!project.isDisposed) action()
        }
    }

    private fun pollSync() {
        if (project.isDisposed) return
        runSyncQuietly {
            val client = syncClient() ?: return
            val peers = client.listLivePeers(includeSelf = false)
            val state = client.readState()

            val currentGroup = activeSyncGroupId
            if (isRecording()) {
                val hasPeer = currentGroup != null && peers.any { it.recording && it.syncGroupId == currentGroup }
                if (hasPeer != syncedWithPeer) {
                    syncedWithPeer = hasPeer
                    invokeOnEdt { publishState(isRecording()) }
                }
            }

            if (state == null || state.updatedBy == client.instanceId || state.updatedByEditor != "vscode") {
                val liveVsCode = peers.firstOrNull { it.recording && it.editor == "vscode" }
                if (liveVsCode == null && remotePeerIde != null) {
                    remotePeerIde = null
                    remoteSyncGroupId = null
                    lastHandledActiveGroup = null
                    invokeOnEdt { publishState(isRecording()) }
                }
                return
            }

            if (state.revision > lastExclusionRevision && !isRecording() && !transferring && consent.syncSessions()) {
                lastExclusionRevision = state.revision
                consent.setExcludedPaths(state.excludedPaths)
            }

            if (!state.active) {
                if (lastHandledActiveGroup == state.syncGroupId) {
                    lastHandledActiveGroup = null
                }
                if (remotePeerIde != null && (remoteSyncGroupId == state.syncGroupId || peers.none { it.recording && it.editor == "vscode" })) {
                    remotePeerIde = null
                    remoteSyncGroupId = null
                    invokeOnEdt { publishState(isRecording()) }
                }
                if (isRecording() && activeSyncGroupId == state.syncGroupId) {
                    invokeOnEdt {
                        if (isRecording() && activeSyncGroupId == state.syncGroupId) {
                            stopRecording(propagateSync = false)
                        }
                    }
                }
                return
            }

            val hasLiveRemote = peers.any { it.recording && it.syncGroupId == state.syncGroupId }
            val fresh = SessionSync.isFreshTimestamp(state.updatedAt, SessionSync.PEER_TTL_MS)
            if (!hasLiveRemote && !fresh) {
                if (remotePeerIde != null) {
                    remotePeerIde = null
                    remoteSyncGroupId = null
                    lastHandledActiveGroup = null
                    invokeOnEdt { publishState(isRecording()) }
                }
                return
            }

            if (isRecording() || transferring) return
            if (lastHandledActiveGroup == state.syncGroupId) return
            lastHandledActiveGroup = state.syncGroupId

            invokeOnEdt {
                if (isRecording() || transferring) return@invokeOnEdt
                if (consent.syncSessions() && consent.current() != null) {
                    val mergedExcluded = consent.excludedPaths() + state.excludedPaths.map { it.lowercase(Locale.ROOT) }
                    startRecordingInternal(
                        mode = state.mode,
                        fileCopies = state.fileCopies,
                        excludedPaths = mergedExcluded,
                        syncGroupId = state.syncGroupId,
                        joining = true
                    )
                } else {
                    remotePeerIde = state.updatedByIde
                    remoteSyncGroupId = state.syncGroupId
                    publishState(false)
                    if (notifiedSyncGroupId != state.syncGroupId) {
                        notifiedSyncGroupId = state.syncGroupId
                        notifyRemoteRecording(state)
                    }
                }
            }
        }
    }

    private fun notifyRemoteRecording(state: SyncState) {
        val detail = if (state.mode == CaptureMode.WITH_KEYS) " (edits and keys)" else ""
        val notification = NotificationGroupManager.getInstance()
            .getNotificationGroup("CodeReplayRecorder.Notifications")
            .createNotification(
                "Code Replay",
                "${state.updatedByIde} started recording this project$detail.",
                NotificationType.INFORMATION
            )
        notification.addAction(NotificationAction.createSimpleExpiring("Join Session") {
            if (!project.isDisposed && !isRecording() && !transferring && remoteSyncGroupId == state.syncGroupId) {
                val mergedExcluded = consent.excludedPaths() + state.excludedPaths.map { it.lowercase(Locale.ROOT) }
                startRecordingInternal(
                    mode = state.mode,
                    fileCopies = state.fileCopies,
                    excludedPaths = mergedExcluded,
                    syncGroupId = state.syncGroupId,
                    joining = true
                )
            }
        })
        notification.notify(project)
    }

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
        selectedSource()?.let {
            consent.exclude(it.relativePath, value)
            if (consent.syncSessions()) {
                val excluded = consent.excludedPaths()
                submitSyncTask { syncClient()?.publishExclusions(excluded) }
            }
        }
    }

    fun recordingOptions() {
        if (!isRecording() && !transferring && !project.isDisposed) {
            val before = consent.excludedPaths()
            if (consent.choose(start = false) != null) {
                val after = consent.excludedPaths()
                if (consent.syncSessions() && after != before) {
                    submitSyncTask { syncClient()?.publishExclusions(after) }
                }
            }
        }
    }

    fun startRecording() {
        if (isRecording() || transferring || project.isDisposed) return
        if (project.basePath == null) return
        val mode = consent.current() ?: consent.choose(start = true) ?: return
        if (isRecording() || transferring || project.isDisposed) return
        val syncEnabled = consent.syncSessions()
        val remoteState = if (syncEnabled) {
            runCatching {
                val client = syncClient()
                client?.readState()?.takeIf {
                    it.active && it.updatedByEditor == "vscode" && client.hasLiveSyncedPeer(it.syncGroupId)
                }
            }.getOrNull()
        } else null
        if (remoteState != null) {
            val mergedExcluded = consent.excludedPaths() + remoteState.excludedPaths.map { it.lowercase(Locale.ROOT) }
            startRecordingInternal(
                mode = mode,
                fileCopies = consent.fileCopies(),
                excludedPaths = mergedExcluded,
                syncGroupId = remoteState.syncGroupId,
                joining = true
            )
        } else {
            startRecordingInternal(
                mode = mode,
                fileCopies = consent.fileCopies(),
                excludedPaths = consent.excludedPaths(),
                syncGroupId = if (syncEnabled) UUID.randomUUID().toString() else null,
                joining = false
            )
        }
    }

    private fun startRecordingInternal(
        mode: CaptureMode,
        fileCopies: Boolean,
        excludedPaths: Set<String>,
        syncGroupId: String?,
        joining: Boolean
    ) {
        if (isRecording() || transferring || project.isDisposed) return
        val root = project.basePath?.let { Path.of(it).normalize() } ?: return
        val clock = SessionClock(
            ApplicationNamesInfo.getInstance().fullProductName, ApplicationInfo.getInstance().fullVersion,
            fileCopies = fileCopies, syncGroupId = syncGroupId
        )
        val paths = RecordingPaths(root)
        val store = RecordingStore(
            paths = paths,
            clock = clock,
            worker = worker,
            notice = { message ->
                invokeOnEdt { report(message) }
            },
            preferSegments = {
                syncGroupId != null && runCatching { syncClient()?.hasLiveSyncedPeer(syncGroupId) == true }.getOrDefault(false)
            },
            checkBusy = {
                if (runCatching { syncClient()?.hasLiveRecordingPeer(excludeSyncGroupId = syncGroupId) == true }.getOrDefault(false)) {
                    throw RecordingBusy()
                }
            },
            reportFailure = { error ->
                invokeOnEdt {
                    if (session?.store?.sessionPath == paths.sessions.resolve(clock.fileName)) {
                        stopRecording(propagateSync = false)
                    }
                    if (latestPath == paths.sessions.resolve(clock.fileName)) latestPath = null
                    if (error is RecordingBusy || error is QueueFull) report(error.message.orEmpty())
                    else report("Saving stopped. Check disk space and permissions. Earlier sessions are still in the recordings folder.", error)
                }
            }
        )
        val sessionDisposable = Disposer.newDisposable("Code Replay session")
        val created = RecordingSession(project, root, store, sessionDisposable, mode == CaptureMode.WITH_KEYS,
            excludedPaths) { if (isRecording()) publishState(true) }
        session = created
        latestPath = store.sessionPath
        activeSyncGroupId = syncGroupId
        syncedWithPeer = joining
        remotePeerIde = null
        remoteSyncGroupId = null
        try {
            created.start()
            // Reserve the writer lock and persist the initial snapshot without waiting for the timer.
            val initialFlush = store.flushNow()
            submitSyncTask {
                if (session !== created || initialFlush.isCompletedExceptionally) return@submitSyncTask
                val client = syncClient() ?: return@submitSyncTask
                if (syncGroupId != null && !joining) {
                    client.publishStart(mode, fileCopies, excludedPaths, syncGroupId = syncGroupId)
                }
                client.updatePeer(
                    recording = true,
                    syncGroupId = syncGroupId,
                    sessionId = clock.id,
                    sessionFile = clock.fileName
                )
            }
            heartbeatTask?.cancel(false)
            heartbeatTask = worker.scheduleWithFixedDelay({
                if (session !== created || project.isDisposed) return@scheduleWithFixedDelay
                runSyncQuietly {
                    syncClient()?.updatePeer(
                        recording = true,
                        syncGroupId = syncGroupId,
                        sessionId = clock.id,
                        sessionFile = clock.fileName
                    )
                }
            }, 3, 3, TimeUnit.SECONDS)
            publishState(true)
        } catch (error: Exception) {
            stopRecording(propagateSync = false)
            latestPath = null
            report("Could not start recording.", error)
        }
    }

    fun stopRecording() = stopRecording(propagateSync = true)

    internal fun stopRecording(propagateSync: Boolean) {
        val active = session ?: return
        val groupId = activeSyncGroupId
        session = null
        activeSyncGroupId = null
        syncedWithPeer = false
        heartbeatTask?.cancel(false)
        heartbeatTask = null
        try {
            active.flushPosition()
        } finally {
            try {
                Disposer.dispose(active.sessionDisposable)
            } finally {
                val closing = active.store.close()
                val excluded = consent.excludedPaths()
                stopped = finishStopSync(closing, groupId, propagateSync, excluded)
                publishState(false)
            }
        }
    }

    private fun finishStopSync(
        closing: CompletableFuture<Void>,
        groupId: String?,
        propagateSync: Boolean,
        excluded: Set<String>
    ): CompletableFuture<Void> {
        val cleanup = if (!worker.isShutdown) {
            try {
                CompletableFuture.runAsync({
                    runSyncQuietly {
                        val client = syncClient()
                        client?.removePeer()
                        if (propagateSync && groupId != null) {
                            client?.publishStop(groupId, excluded)
                        }
                    }
                }, worker)
            } catch (_: RejectedExecutionException) {
                runSyncQuietly { sync?.removePeer() }
                CompletableFuture.completedFuture(null)
            }
        } else {
            runSyncQuietly { sync?.removePeer() }
            CompletableFuture.completedFuture(null)
        }
        return CompletableFuture.allOf(closing, cleanup)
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
                View.SESSION -> ReplayPage.create(paths, ReplayPage.sessionGroup(paths, latest), "session")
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
        syncPollTask?.cancel(false)
        syncPollTask = null
        heartbeatTask?.cancel(false)
        heartbeatTask = null
        val app = ApplicationManager.getApplication()
        val active = session
        if (active != null && !app.isDispatchThread) {
            // A background unload may own a read lock. Never block waiting for the EDT
            // under that lock. Stop accepting events now and detach Swing on the EDT.
            val groupId = activeSyncGroupId
            session = null
            activeSyncGroupId = null
            syncedWithPeer = false
            stopped = finishStopSync(active.store.close(), groupId, propagateSync = false, excluded = emptySet())
            val detach = Runnable { Disposer.dispose(active.sessionDisposable) }
            if (app.isReadAccessAllowed) app.invokeLater(detach, ModalityState.any())
            else app.invokeAndWait(detach, ModalityState.any())
        } else stopRecording(propagateSync = false)
        val client = sync
        if (client != null && !worker.isShutdown) {
            try {
                worker.execute { runSyncQuietly { client.removePeer() } }
            } catch (_: RejectedExecutionException) {
                runSyncQuietly { client.removePeer() }
            }
        }
        worker.shutdown()
        try {
            if (!worker.awaitTermination(5, TimeUnit.SECONDS) && stopped.isDone) worker.shutdownNow()
        } catch (_: InterruptedException) {
            if (stopped.isDone) worker.shutdownNow()
            Thread.currentThread().interrupt()
        }
    }
}
