package recorder

import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.components.service
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import com.intellij.util.ui.UIUtil
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.Base64
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SessionSyncTest {
    private val tempDir = Files.createTempDirectory("session-sync-test")
    private val projectDir = Files.createDirectory(tempDir.resolve("project"))
    private val syncRoot = tempDir.resolve("sync-root")
    private val worker = Executors.newSingleThreadScheduledExecutor()

    @AfterTest
    fun cleanUp() {
        SessionSync.syncRootOverrideForTesting = null
        worker.shutdownNow()
        worker.awaitTermination(10, TimeUnit.SECONDS)
        tempDir.toFile().deleteRecursively()
    }

    @Test
    fun canonicalProjectPathAndSha256MatchNodeVectors() {
        assertEquals("/Users/dev/project", SessionSync.normalizeProjectPath("/Users/dev/project/", isWindows = false))
        assertEquals("/Users/dev/project", SessionSync.normalizeProjectPath("/Users/dev/project///", isWindows = false))
        assertEquals("/Users/Dev/Project", SessionSync.normalizeProjectPath("/Users/Dev/Project/", isWindows = false))
        assertEquals("/", SessionSync.normalizeProjectPath("/", isWindows = false))
        assertEquals("/", SessionSync.normalizeProjectPath("///", isWindows = false))

        assertEquals("c:/users/dev/project", SessionSync.normalizeProjectPath("C:\\Users\\Dev\\Project\\", isWindows = true))
        assertEquals("c:/users/dev/project", SessionSync.normalizeProjectPath("C:/Users/Dev/Project///", isWindows = true))
        assertEquals("c:/", SessionSync.normalizeProjectPath("C:\\", isWindows = true))
        assertEquals("c:/", SessionSync.normalizeProjectPath("C:\\\\\\", isWindows = true))

        // Exact Node.js crypto.createHash('sha256').update(s, 'utf8').digest('hex') vectors.
        assertEquals(
            "1df36fe937b2b01cf20286fceef17d084f8ae59e84b28e870c7ec55610cc13ec",
            SessionSync.sha256Hex(SessionSync.normalizeProjectPath("/Users/dev/project/", isWindows = false))
        )
        assertEquals(
            "8a5edab282632443219e051e4ade2d1d5bbc671c781051bf1437897cbdfea0f1",
            SessionSync.sha256Hex(SessionSync.normalizeProjectPath("/", isWindows = false))
        )
        assertEquals(
            "88b49a59944589bd4779b7931d127abc4cbec8fae306e13df934cb0c3b0d2fc5",
            SessionSync.sha256Hex(SessionSync.normalizeProjectPath("C:\\Users\\Dev\\Project\\", isWindows = true))
        )
        assertEquals(
            "508e9f1d9b22d5705a4eda7b70c585c6b32dc4d5598ab93de256eb10001e71a1",
            SessionSync.sha256Hex(SessionSync.normalizeProjectPath("C:\\", isWindows = true))
        )
        assertEquals(
            "e7fb749312cac7d5906e221450b31137611dd99f9baa94aad0f2b671d94ece26",
            SessionSync.sha256Hex(SessionSync.normalizeProjectPath("/tmp/проект/", isWindows = false))
        )

        if (!System.getProperty("os.name").startsWith("Windows")) {
            val link = tempDir.resolve("project-link")
            Files.createSymbolicLink(link, projectDir)
            assertEquals(SessionSync.canonicalProjectPath(projectDir), SessionSync.canonicalProjectPath(link))
            assertEquals(SessionSync.projectSyncKey(projectDir), SessionSync.projectSyncKey(link))
        }

        val custom = tempDir.resolve("env-sync")
        assertEquals(custom.toAbsolutePath().normalize(), SessionSync.resolveSyncRoot(custom.toString()))
        assertEquals(
            Path.of(System.getProperty("user.home"), ".code-replay", "sync").toAbsolutePath().normalize(),
            SessionSync.resolveSyncRoot("   ")
        )
        assertEquals(
            Path.of(System.getProperty("user.home"), ".code-replay", "sync").toAbsolutePath().normalize(),
            SessionSync.resolveSyncRoot(null)
        )
    }

    @Test
    fun atomicStateWriteReadExclusionsPermissionsAndNodeJsonInterop() {
        var now = 1_798_893_000_000L
        val clion = SessionSync(
            projectRoot = projectDir,
            editor = "jetbrains",
            ideName = "CLion",
            syncRoot = syncRoot,
            nowMs = { now }
        )
        assertNull(clion.readState())
        assertFalse(Files.exists(clion.syncDir))

        val started = clion.publishStart(
            mode = CaptureMode.WITH_KEYS,
            fileCopies = false,
            excludedPaths = listOf("Src/Secrets.txt", "a/b.cpp", "src/secrets.txt")
        )
        assertEquals(1, started.version)
        assertEquals(1, started.revision)
        assertTrue(started.active)
        assertEquals(CaptureMode.WITH_KEYS, started.mode)
        assertFalse(started.fileCopies)
        assertEquals(listOf("a/b.cpp", "src/secrets.txt"), started.excludedPaths)
        assertEquals("jetbrains", started.updatedByEditor)
        assertEquals("CLion", started.updatedByIde)
        assertEquals(started, clion.readState())

        // No leftover temp files.
        assertTrue(Files.list(clion.syncDir).use { entries ->
            entries.noneMatch { it.fileName.toString().startsWith(".tmp-") }
        })

        // Verify strict POSIX permissions (0700 dirs, 0600 files).
        if (!System.getProperty("os.name").startsWith("Windows") && "posix" in syncRoot.fileSystem.supportedFileAttributeViews()) {
            assertEquals("rwx------", PosixFilePermissions.toString(Files.getPosixFilePermissions(clion.syncDir)))
            assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(clion.syncDir.resolve("state.json"))))
        }

        // Mismatched syncGroupId must not stop the active session.
        assertNull(clion.publishStop("00000000-0000-4000-8000-000000000000", emptyList()))
        assertTrue(checkNotNull(clion.readState()).active)

        now += 5_000L
        val updatedExclusions = checkNotNull(clion.publishExclusions(listOf("docs/private.md")))
        assertEquals(2, updatedExclusions.revision)
        assertEquals(listOf("docs/private.md"), updatedExclusions.excludedPaths)
        assertTrue(updatedExclusions.active)

        now += 5_000L
        val stopped = checkNotNull(clion.publishStop(started.syncGroupId, listOf("docs/private.md")))
        assertEquals(3, stopped.revision)
        assertFalse(stopped.active)
        assertEquals(started.startedAt, stopped.startedAt)

        // Pretty-printed JSON emitted by Node.js / VS Code must parse cleanly.
        val nodeJson = """
            {
              "version": 1,
              "projectPath": "C:\\Users\\Dev\\Project",
              "syncGroupId": "550e8400-e29b-41d4-a716-446655440000",
              "active": true,
              "mode": "edits",
              "fileCopies": true,
              "excludedPaths": ["src/\u043f\u0440\u0438\u043c\u0435\u0440.cpp", "a/b.txt"],
              "updatedBy": "vscode-54321-e5f6a7b8",
              "updatedByEditor": "vscode",
              "updatedByIde": "Visual Studio Code",
              "startedAt": "2027-01-02T12:30:00.000Z",
              "updatedAt": "2027-01-02T12:30:05.500Z",
              "revision": 7
            }
        """.trimIndent()
        val parsed = checkNotNull(SessionSync.parseState(nodeJson))
        assertEquals("C:\\Users\\Dev\\Project", parsed.projectPath)
        assertEquals("550e8400-e29b-41d4-a716-446655440000", parsed.syncGroupId)
        assertTrue(parsed.active)
        assertEquals(CaptureMode.EDITS, parsed.mode)
        assertTrue(parsed.fileCopies)
        assertEquals(listOf("a/b.txt", "src/пример.cpp"), parsed.excludedPaths)
        assertEquals("vscode", parsed.updatedByEditor)
        assertEquals("Visual Studio Code", parsed.updatedByIde)
        assertEquals(7, parsed.revision)
    }

    @Test
    fun peerHeartbeatLivenessAndDeadPidPruning() {
        var now = 1_798_893_000_000L
        val alivePids = mutableSetOf(1001L, 2002L, 3003L)
        val groupA = "550e8400-e29b-41d4-a716-446655440001"
        val groupB = "550e8400-e29b-41d4-a716-446655440002"

        val clion = SessionSync(
            projectRoot = projectDir,
            editor = "jetbrains",
            ideName = "CLion",
            syncRoot = syncRoot,
            nowMs = { now },
            currentPid = 1001L,
            isPidAlive = { it in alivePids },
            instanceId = "jetbrains-1001-aaaaaaaa"
        )
        val vscode = SessionSync(
            projectRoot = projectDir,
            editor = "vscode",
            ideName = "Visual Studio Code",
            syncRoot = syncRoot,
            nowMs = { now },
            currentPid = 2002L,
            isPidAlive = { it in alivePids },
            instanceId = "vscode-2002-bbbbbbbb"
        )
        val deadPeer = SessionSync(
            projectRoot = projectDir,
            editor = "vscode",
            ideName = "Visual Studio Code",
            syncRoot = syncRoot,
            nowMs = { now },
            currentPid = 3003L,
            isPidAlive = { it in alivePids },
            instanceId = "vscode-3003-cccccccc"
        )

        clion.updatePeer(recording = true, syncGroupId = groupA, sessionId = "s1", sessionFile = "session-1.recording.jsonl.gz")
        vscode.updatePeer(recording = true, syncGroupId = groupA, sessionId = "s2", sessionFile = "session-2.recording.jsonl.gz")
        deadPeer.updatePeer(recording = true, syncGroupId = groupB, sessionId = "s3", sessionFile = "session-3.recording.jsonl.gz")

        // All 3 alive initially.
        assertEquals(2, clion.listLivePeers(includeSelf = false).size)
        assertEquals(3, clion.listLivePeers(includeSelf = true).size)
        assertTrue(clion.hasLiveSyncedPeer(groupA))
        assertTrue(clion.hasLiveRecordingPeer(excludeSyncGroupId = groupA)) // deadPeer is on groupB

        // Kill PID 3003 -> deadPeer is ignored and opportunistically pruned.
        alivePids.remove(3003L)
        val afterDead = clion.listLivePeers(includeSelf = false)
        assertEquals(listOf(vscode.instanceId), afterDead.map { it.instanceId })
        assertFalse(Files.exists(clion.syncDir.resolve("peers/${deadPeer.instanceId}.json")))
        assertTrue(clion.hasLiveSyncedPeer(groupA))
        assertFalse(clion.hasLiveRecordingPeer(excludeSyncGroupId = groupA))
        assertTrue(clion.hasLiveRecordingPeer(excludeSyncGroupId = null))

        // Advance time beyond 15s TTL -> vscode peer expires and is pruned.
        now += SessionSync.PEER_TTL_MS + 1L
        clion.updatePeer(recording = true, syncGroupId = groupA, sessionId = "s1", sessionFile = "session-1.recording.jsonl.gz")
        assertTrue(clion.listLivePeers(includeSelf = false).isEmpty())
        assertFalse(Files.exists(clion.syncDir.resolve("peers/${vscode.instanceId}.json")))
        assertFalse(clion.hasLiveSyncedPeer(groupA))

        clion.removePeer()
        assertFalse(Files.exists(clion.syncDir.resolve("peers/${clion.instanceId}.json")))
    }

    @Test
    fun syncDirectoryRefusesSymlinks() {
        if (System.getProperty("os.name").startsWith("Windows")) return
        val outside = Files.createDirectory(tempDir.resolve("outside"))
        val clion = SessionSync(projectRoot = projectDir, syncRoot = syncRoot)
        Files.createDirectories(syncRoot)
        Files.createSymbolicLink(clion.syncDir, outside)
        assertFailsWith<IllegalStateException> {
            clion.publishStart(CaptureMode.EDITS, true, emptyList())
        }
        assertFalse(Files.exists(outside.resolve("state.json")))
    }

    @Test
    fun concurrentRecordingRoutesPerFileMirrorsToSegmentsWithoutWarning() {
        val paths = RecordingPaths(projectDir)
        val source = Source("src/main.cpp", "C++", "cpp")
        val mirror = paths.file(source.relativePath)
        val prior = frozen("2.2.0")
        Files.createDirectories(mirror.parent)
        Files.write(mirror, prior)

        val groupId = "550e8400-e29b-41d4-a716-446655440010"
        val now = System.currentTimeMillis()
        val pid = ProcessHandle.current().pid()
        val clionSync = SessionSync(projectDir, editor = "jetbrains", ideName = "CLion", syncRoot = syncRoot, nowMs = { now }, currentPid = pid)
        val vscodeSync = SessionSync(projectDir, editor = "vscode", ideName = "Visual Studio Code", syncRoot = syncRoot, nowMs = { now }, currentPid = pid)
        vscodeSync.updatePeer(recording = true, syncGroupId = groupId, sessionId = "vs-1", sessionFile = "session-vs.recording.jsonl.gz")

        val warnings = mutableListOf<String>()
        val errors = mutableListOf<Exception>()
        val clock = SessionClock("CLion", "2025.1", fileCopies = true, syncGroupId = groupId)
        val store = RecordingStore(
            paths = paths,
            clock = clock,
            worker = worker,
            notice = warnings::add,
            preferSegments = { clionSync.hasLiveSyncedPeer(groupId) },
            checkBusy = { if (clionSync.hasLiveRecordingPeer(excludeSyncGroupId = groupId)) throw RecordingBusy() },
            reportFailure = errors::add
        )
        store.emit("sessionMeta", fields = mapOf("project" to "Synced", "syncGroupId" to groupId))
        store.emit("edit", source, mapOf("isSnapshot" to true, "offset" to 0, "oldFragment" to "hi", "newFragment" to "hi"))
        store.close().get(10, TimeUnit.SECONDS)

        assertTrue(errors.isEmpty(), "Unexpected errors: $errors")
        assertTrue(warnings.isEmpty(), "Expected zero warnings for concurrent segments, got: $warnings")
        // Original files/ mirror is completely untouched.
        assertContentEquals(prior, Files.readAllBytes(mirror))
        // New edits went directly to segments/src/main.cpp/<sessionFile>.
        val segment = paths.segments(source.relativePath).resolve(clock.fileName)
        assertTrue(Files.isRegularFile(segment))
        assertEquals(listOf(mirror, segment), paths.fileHistory(source.relativePath))
        assertEquals(groupId, ReplayPage.readSyncGroupId(store.sessionPath))

        // Standalone recording (different / null syncGroupId) must fail with RecordingBusy while VS Code peer is live.
        val busyErrors = mutableListOf<Exception>()
        val standalone = RecordingStore(
            paths = paths,
            clock = SessionClock("CLion", "2025.1", fileCopies = true, syncGroupId = null),
            worker = worker,
            notice = {},
            preferSegments = { false },
            checkBusy = { if (clionSync.hasLiveRecordingPeer(excludeSyncGroupId = null)) throw RecordingBusy() },
            reportFailure = busyErrors::add
        )
        standalone.emit("sessionMeta", fields = mapOf("project" to "Conflict"))
        assertFailsWith<ExecutionException> { standalone.close().get(10, TimeUnit.SECONDS) }
        assertIs<RecordingBusy>(busyErrors.single())
        assertFalse(Files.exists(standalone.sessionPath))
    }

    @Test
    fun backupRefusesWhenLiveVsCodePeerIsRecording() {
        SessionSync.syncRootOverrideForTesting = syncRoot
        val paths = RecordingPaths(projectDir)
        Files.createDirectories(paths.sessions)
        Files.write(paths.sessions.resolve("session-20270102-120000-a.recording.jsonl.gz"), frozen("2.2.0"))
        val backupZip = tempDir.resolve("backup.zip")

        val vscodePeer = SessionSync(
            projectRoot = projectDir,
            editor = "vscode",
            ideName = "Visual Studio Code",
            syncRoot = syncRoot,
            currentPid = ProcessHandle.current().pid()
        )
        vscodePeer.updatePeer(
            recording = true,
            syncGroupId = "550e8400-e29b-41d4-a716-446655440099",
            sessionId = "vs-session-1",
            sessionFile = "session-20270102-123000-vs.recording.jsonl.gz"
        )

        assertTrue(SessionSync.hasLiveRecordingPeer(projectDir))
        assertFailsWith<RecordingBusy> { RecordingBackup.create(paths, backupZip) }
        assertFalse(Files.exists(backupZip))

        // Removing the VS Code peer allows backup to proceed.
        vscodePeer.removePeer()
        assertFalse(SessionSync.hasLiveRecordingPeer(projectDir))
        assertEquals(1, RecordingBackup.create(paths, backupZip))
        assertTrue(Files.isRegularFile(backupZip))
    }

    @Test
    fun replayPageSessionGroupBundlesClionAndVsCodeSessions() {
        val paths = RecordingPaths(projectDir)
        Files.createDirectories(paths.sessions)

        fun writeSession(name: String, editor: String, syncGroupId: String?): Path {
            val path = paths.sessions.resolve(name)
            val meta = linkedMapOf<String, Any?>(
                "schemaVersion" to 2,
                "seq" to 1,
                "sessionId" to name,
                "type" to "sessionMeta",
                "editor" to editor,
                "ideName" to if (editor == "vscode") "Visual Studio Code" else "CLion",
                "project" to "Demo"
            )
            if (syncGroupId != null) meta["syncGroupId"] = syncGroupId
            val end = linkedMapOf<String, Any?>(
                "schemaVersion" to 2,
                "seq" to 2,
                "sessionId" to name,
                "type" to "sessionEnd",
                "editor" to editor
            )
            GZIPOutputStream(Files.newOutputStream(path)).bufferedWriter().use { writer ->
                RecordingJson(writer).writeBatch(listOf(meta, end))
            }
            return path
        }

        val standalone = writeSession("session-20270102-100000-1111.recording.jsonl.gz", "jetbrains", null)
        val otherGroup = writeSession("session-20270102-110000-2222.recording.jsonl.gz", "jetbrains", "group-other")
        val clionHalf = writeSession("session-20270102-120000-3333.recording.jsonl.gz", "jetbrains", "group-shared")
        val vscodeHalf = writeSession("session-20270102-120005-4444.recording.jsonl.gz", "vscode", "group-shared")
        val corrupt = Files.writeString(paths.sessions.resolve("session-20270102-090000-0000.recording.jsonl.gz"), "not-gzip")

        assertNull(ReplayPage.readSyncGroupId(standalone))
        assertNull(ReplayPage.readSyncGroupId(corrupt))
        assertEquals("group-other", ReplayPage.readSyncGroupId(otherGroup))
        assertEquals("group-shared", ReplayPage.readSyncGroupId(clionHalf))
        assertEquals("group-shared", ReplayPage.readSyncGroupId(vscodeHalf))

        // Standalone session returns only itself.
        assertEquals(listOf(standalone), ReplayPage.sessionGroup(paths, standalone))

        // Synced session returns both CLion and VS Code halves together.
        val bundled = ReplayPage.sessionGroup(paths, clionHalf)
        assertEquals(listOf(clionHalf, vscodeHalf), bundled)
        assertEquals(listOf(clionHalf, vscodeHalf), ReplayPage.sessionGroup(paths)) // latest is vscodeHalf -> still bundles both!

        val html = Files.readString(ReplayPage.create(paths, bundled, "session"))
        val payloads = html.substringAfter("id=\"data\">").substringBefore("</script>").trim().lines()
        assertEquals(2, payloads.size)
        assertContentEquals(Files.readAllBytes(clionHalf), Base64.getDecoder().decode(payloads[0]))
        assertContentEquals(Files.readAllBytes(vscodeHalf), Base64.getDecoder().decode(payloads[1]))
        assertNotNull(ReplayPage.readSyncGroupId(clionHalf))
    }
}

class EditorRecordingManagerSyncPlatformTest : BasePlatformTestCase() {
    private val manager get() = project.service<EditorRecordingManager>()
    private val root get() = Path.of(requireNotNull(project.basePath))
    private val paths get() = RecordingPaths(root)
    private lateinit var syncRoot: Path

    override fun setUp() {
        super.setUp()
        syncRoot = Files.createTempDirectory("clion-sync-platform-test")
        SessionSync.syncRootOverrideForTesting = syncRoot
        Files.createDirectories(root)
        RecordingConsent(project).forget()
        RecordingConsent(project).setExcludedPaths(emptySet())
        RecordingConsent(project).setSyncSessions(true)
        manager.consent.prompt = { options, _ -> options.copy(mode = CaptureMode.EDITS, remember = true) }
    }

    override fun tearDown() {
        try {
            manager.stopRecording(propagateSync = false)
            manager.flushNow().get(15, TimeUnit.SECONDS)
            RecordingConsent(project).forget()
            RecordingConsent(project).setExcludedPaths(emptySet())
            RecordingConsent(project).setSyncSessions(true)
        } finally {
            SessionSync.syncRootOverrideForTesting = null
            syncRoot.toFile().deleteRecursively()
            super.tearDown()
        }
    }

    private fun createAndOpen(name: String, content: String) {
        val path = root.resolve(name)
        Files.createDirectories(path.parent)
        Files.writeString(path, content)
        val vfile = checkNotNull(LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path))
        FileEditorManager.getInstance(project).openFile(vfile, true)
    }

    private fun pollAndDispatch() {
        manager.pollSyncNow().get(10, TimeUnit.SECONDS)
        UIUtil.dispatchAllInvocationEvents()
    }

    fun testAutoJoinMergesExclusionsRoutesToSegmentsAndStopsWithRemoteVsCode() {
        // Remember consent first via one quick local session with src/main.cpp selected.
        createAndOpen("src/private_notes.txt", "TOP_SECRET")
        createAndOpen("src/main.cpp", "int main() {}\n")
        manager.startRecording()
        manager.stopRecording()
        manager.flushNow().get(15, TimeUnit.SECONDS)

        val priorMainBytes = Files.readAllBytes(paths.file("src/main.cpp"))

        // Simulate VS Code starting a synced session excluding src/private_notes.txt.
        val vscode = SessionSync(
            projectRoot = root,
            editor = "vscode",
            ideName = "Visual Studio Code",
            syncRoot = syncRoot,
            currentPid = ProcessHandle.current().pid()
        )
        val groupId = "550e8400-e29b-41d4-a716-446655447777"
        vscode.publishStart(
            mode = CaptureMode.WITH_KEYS,
            fileCopies = true,
            excludedPaths = listOf("src/private_notes.txt"),
            syncGroupId = groupId
        )
        vscode.updatePeer(
            recording = true,
            syncGroupId = groupId,
            sessionId = "vs-session-auto",
            sessionFile = "session-20270102-123000-vs.recording.jsonl.gz"
        )

        pollAndDispatch()
        assertTrue(manager.isRecording())
        assertTrue(manager.includesKeys())
        assertTrue(manager.isSyncedWithPeer())
        assertNull(manager.remotePeerRecording())

        // Edit both main.cpp and VS Code-excluded private_notes.txt.
        val editors = FileEditorManager.getInstance(project)
        val mainFile = checkNotNull(LocalFileSystem.getInstance().refreshAndFindFileByNioFile(root.resolve("src/main.cpp")))
        editors.openFile(mainFile, true)
        val mainEditor = checkNotNull(editors.selectedTextEditor)
        WriteCommandAction.runWriteCommandAction(project) { mainEditor.document.insertString(0, "// hi\n") }

        val privFile = checkNotNull(LocalFileSystem.getInstance().refreshAndFindFileByNioFile(root.resolve("src/private_notes.txt")))
        editors.openFile(privFile, true)
        val privEditor = checkNotNull(editors.selectedTextEditor)
        WriteCommandAction.runWriteCommandAction(project) { privEditor.document.insertString(0, "LEAK?") }

        manager.flushNow().get(15, TimeUnit.SECONDS)

        // Remote VS Code stops -> CLion auto-stops.
        vscode.publishStop(groupId, listOf("src/private_notes.txt"))
        vscode.removePeer()
        pollAndDispatch()
        assertFalse(manager.isRecording())
        assertFalse(manager.isSyncedWithPeer())
        manager.flushNow().get(15, TimeUnit.SECONDS)

        // Verify main.cpp went to segments/ (files/ untouched) and private_notes.txt was excluded.
        assertContentEquals(priorMainBytes, Files.readAllBytes(paths.file("src/main.cpp")))
        assertEquals(2, paths.fileHistory("src/main.cpp").size)
        val latest = checkNotNull(paths.latest())
        assertEquals(groupId, ReplayPage.readSyncGroupId(latest))
        val sessionLines = lines(latest)
        assertTrue(sessionLines.any { "// hi" in it })
        assertTrue(sessionLines.none { "TOP_SECRET" in it || "LEAK?" in it })
    }

    fun testRemoteVsCodeDoesNotAutoJoinWithoutConsentOrSyncEnabled() {
        val vscode = SessionSync(
            projectRoot = root,
            editor = "vscode",
            ideName = "Visual Studio Code",
            syncRoot = syncRoot,
            currentPid = ProcessHandle.current().pid()
        )
        val groupId = "550e8400-e29b-41d4-a716-446655448888"
        vscode.publishStart(
            mode = CaptureMode.EDITS,
            fileCopies = true,
            excludedPaths = emptyList(),
            syncGroupId = groupId
        )
        vscode.updatePeer(
            recording = true,
            syncGroupId = groupId,
            sessionId = "vs-no-join",
            sessionFile = "session-20270102-123100-vs.recording.jsonl.gz"
        )

        // Consent not remembered yet -> must NOT auto-start, must expose remotePeerRecording().
        assertNull(manager.consent.current())
        pollAndDispatch()
        assertFalse(manager.isRecording())
        assertEquals("Visual Studio Code", manager.remotePeerRecording())

        // Remote stops -> remotePeerRecording() clears back to null.
        vscode.publishStop(groupId, emptyList())
        vscode.removePeer()
        pollAndDispatch()
        assertNull(manager.remotePeerRecording())
    }

    fun testIdleVsCodeExclusionChangePropagatesToClionBeforeNextSession() {
        val vscode = SessionSync(
            projectRoot = root,
            editor = "vscode",
            ideName = "Visual Studio Code",
            syncRoot = syncRoot,
            currentPid = ProcessHandle.current().pid()
        )
        createAndOpen("src/keep.cpp", "int ok = 1;\n")
        createAndOpen("src/work_notes.txt", "DO_NOT_RECORD")

        // VS Code publishes exclusions while idle (active == false).
        val first = checkNotNull(vscode.publishExclusions(listOf("Src/Work_Notes.txt")))
        assertFalse(first.active)
        assertEquals(1, first.revision)

        pollAndDispatch()
        assertFalse(manager.isRecording())
        assertEquals(setOf("src/work_notes.txt"), manager.consent.excludedPaths())
        assertEquals(true, manager.currentFileExcluded())

        // Starting a local CLion session respects the exclusion propagated from VS Code.
        manager.startRecording()
        val editors = FileEditorManager.getInstance(project)
        val notesEditor = checkNotNull(editors.selectedTextEditor)
        WriteCommandAction.runWriteCommandAction(project) { notesEditor.document.insertString(0, "HIDDEN_") }
        val keepFile = checkNotNull(LocalFileSystem.getInstance().refreshAndFindFileByNioFile(root.resolve("src/keep.cpp")))
        editors.openFile(keepFile, true)
        val keepEditor = checkNotNull(editors.selectedTextEditor)
        WriteCommandAction.runWriteCommandAction(project) { keepEditor.document.insertString(0, "// ok\n") }
        manager.stopRecording()
        manager.flushNow().get(15, TimeUnit.SECONDS)

        assertFalse(Files.exists(paths.file("src/work_notes.txt")))
        val sessionLines = lines(checkNotNull(paths.latest()))
        assertTrue(sessionLines.any { "// ok" in it })
        assertTrue(sessionLines.none { "DO_NOT_RECORD" in it || "HIDDEN_" in it })

        // VS Code removes the exclusion while idle -> CLion clears it on next poll.
        vscode.publishExclusions(emptyList())
        pollAndDispatch()
        assertEquals(emptySet<String>(), manager.consent.excludedPaths())
        assertEquals(false, manager.currentFileExcluded())
    }
}
