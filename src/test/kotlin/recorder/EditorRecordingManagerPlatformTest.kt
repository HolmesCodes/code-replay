package recorder

import com.intellij.ide.DataManager
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionUiKind
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.actionSystem.ex.AnActionListener
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.components.service
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.EditorKind
import com.intellij.openapi.editor.LogicalPosition
import com.intellij.openapi.editor.actionSystem.TypedAction
import com.intellij.openapi.editor.event.VisibleAreaEvent
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import java.awt.DefaultKeyboardFocusManager
import java.awt.Component
import java.awt.KeyboardFocusManager
import java.awt.Rectangle
import java.awt.event.FocusEvent
import java.awt.event.KeyEvent
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream
import java.util.zip.ZipFile
import javax.swing.JPasswordField
import javax.swing.JTextField

class EditorRecordingManagerPlatformTest : BasePlatformTestCase() {
    private val manager get() = project.service<EditorRecordingManager>()
    private val root get() = Path.of(requireNotNull(project.basePath))
    private val paths get() = RecordingPaths(root)
    private var dialogAnswer = 1
    private var prompts = 0

    override fun setUp() {
        super.setUp()
        RecordingConsent(project).forget()
        manager.consent.prompt = { options, start ->
            prompts++
            when (dialogAnswer) {
                0 -> options.copy(mode = CaptureMode.EDITS, remember = true)
                1 -> options.copy(mode = CaptureMode.WITH_KEYS, remember = true)
                else -> if (start) null else options.copy(remember = false)
            }
        }
    }

    override fun tearDown() {
        try {
            stopAndFlush()
            RecordingConsent(project).forget()
        } finally {
            super.tearDown()
        }
    }

    private fun stopAndFlush() {
        manager.stopRecording()
        manager.flushNow().get(15, TimeUnit.SECONDS)
    }

    private fun file(name: String, contents: String): VirtualFile {
        val path = root.resolve(name)
        Files.createDirectories(path.parent)
        Files.writeString(path, contents)
        return checkNotNull(LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path))
    }

    private fun open(file: VirtualFile): Editor {
        val editors = FileEditorManager.getInstance(project)
        editors.openFile(file, true)
        return checkNotNull(editors.selectedTextEditor)
    }

    fun testMenuAndRecordingState() {
        // A light project may have a virtual base path until a real file is created.
        Files.createDirectories(root)
        val actions = ActionManager.getInstance()
        for (id in listOf("TopMenu", "StartRecording", "StopRecording", "OpenFileReplay",
            "OpenSessionReplay", "OpenPlayer", "OpenFolder", "OpenHistory", "RecordingOptions", "BackUp", "Restore", "ExcludeFile")) {
            assertNotNull(id, actions.getAction("RecordEditor.Replay.$id"))
        }
        assertFalse(manager.isRecording())
        manager.startRecording()
        manager.startRecording()
        assertTrue(manager.isRecording())
        stopAndFlush()
        assertFalse(manager.isRecording())
    }

    fun testBackupImmediatelyAfterStopIncludesTheFinalEditAndEndMarker() {
        val target = Files.createTempDirectory("replay-archive")
        try {
            val editor = open(file("flush.txt", "a"))
            manager.startRecording()
            WriteCommandAction.runWriteCommandAction(project) { editor.document.insertString(1, "b") }
            val zip = target.resolve("private.zip")
            assertThrows(IllegalStateException::class.java) { manager.backUpTo(zip) }
            manager.stopRecording()
            assertTrue(manager.backUpTo(zip).get(15, TimeUnit.SECONDS) >= 2)
            assertFalse(manager.isTransferring())
            ZipFile(zip.toFile()).use { archive ->
                val entry = archive.getEntry("recordings/files/flush.txt.recording.jsonl.gz")
                val records = GZIPInputStream(archive.getInputStream(entry)).bufferedReader().use { it.readLines() }
                assertTrue(records.any { "\"newFragment\":\"b\"" in it })
                assertTrue("\"type\":\"sessionEnd\"" in records.last())
            }
        } finally {
            target.toFile().deleteRecursively()
        }
    }

    fun testProjectServiceDisposalFlushesPendingEditsAndRemovesListeners() {
        val editor = open(file("unload.txt", "before"))
        val before = editor.contentComponent.keyListeners.size
        val service = EditorRecordingManager(project)
        service.consent.prompt = manager.consent.prompt
        try {
            service.startRecording()
            WriteCommandAction.runWriteCommandAction(project) { editor.document.insertString(6, " after") }
        } finally {
            service.dispose()
        }
        assertEquals(before, editor.contentComponent.keyListeners.size)
        val events = lines(paths.file("unload.txt"))
        assertTrue(events.any { "\"newFragment\":\" after\"" in it })
        assertTrue("\"type\":\"sessionEnd\"" in events.last())
        paths.acquireWriter().close()
    }

    fun testPermissionCancelEditsOnlyAndOptIn() {
        val editor = open(file("consent.txt", "a"))
        val listeners = editor.contentComponent.keyListeners.size
        dialogAnswer = 2
        manager.startRecording()
        assertFalse(manager.isRecording())
        assertNull(RecordingConsent(project).current())
        assertEquals(listeners, editor.contentComponent.keyListeners.size)
        assertFalse(Files.exists(paths.file("consent.txt")))

        dialogAnswer = 0
        manager.startRecording()
        assertTrue(manager.isRecording())
        assertFalse(manager.includesKeys())
        assertEquals(listeners, editor.contentComponent.keyListeners.size)
        WriteCommandAction.runWriteCommandAction(project) { editor.document.insertString(1, "b") }
        stopAndFlush()
        val rows = lines(paths.file("consent.txt"))
        assertTrue(rows.first().contains("\"includeKeys\":false"))
        assertTrue(rows.any { "\"newFragment\":\"b\"" in it })
        assertFalse(rows.any { "\"keystroke\"" in it })

        manager.startRecording()
        assertEquals(2, prompts)
        assertFalse(manager.includesKeys())
        stopAndFlush()
        dialogAnswer = 1
        manager.recordingOptions()
        assertFalse(manager.isRecording())
        manager.startRecording()
        assertTrue(manager.includesKeys())
        assertEquals(listeners + 1, editor.contentComponent.keyListeners.size)
        stopAndFlush()
        dialogAnswer = 2
        manager.recordingOptions()
        assertNull(RecordingConsent(project).current())
    }

    fun testSnapshotDeltaContextsSelectionAndStop() {
        val editor = open(file("nested/demo.txt", "alpha\nbeta\n"))
        val doc = editor.document
        val before = editor.contentComponent.keyListeners.size
        manager.startRecording()
        assertEquals("kind=${editor.editorKind}, project=${editor.project === project}, started=${manager.isRecording()}",
            before + 1, editor.contentComponent.keyListeners.size)
        editor.caretModel.moveToOffset(6)
        editor.selectionModel.setSelection(6, 10)
        WriteCommandAction.runWriteCommandAction(project) { doc.replaceString(6, 10, "gamma") }
        manager.flushNow().get(15, TimeUnit.SECONDS)
        val output = paths.file("nested/demo.txt")
        val events = lines(output)
        assertTrue(events.first().contains("\"type\":\"sessionMeta\""))
        assertTrue(events.all { it.contains("\"schemaVersion\":2") && it.contains("\"monoNs\":") && it.contains("\"dtMs\":") })
        assertTrue(events.none { it.contains(root.toString()) })
        assertTrue(events.any { it.contains("\"type\":\"fileSwitch\"") })
        assertTrue(events.any { it.contains("\"type\":\"caret\"") && it.contains("\"offset\":6") })
        assertTrue(events.any { it.contains("\"selectedText\":\"beta\"") })
        assertTrue(events.any { it.contains("\"scrollYLines\":") })
        val edits = events.filter { it.contains("\"type\":\"edit\"") }
        assertTrue(edits.first().contains("\"tabSize\":${editor.settings.getTabSize(project)}"))
        assertEquals(2, edits.size)
        assertTrue(edits.first().contains("\"isSnapshot\":true"))
        // The IntelliJ document trims the common suffix "a" from the actual change.
        assertTrue(edits.last(), edits.last().contains("\"oldFragment\":\"bet\""))
        assertTrue(edits.last(), edits.last().contains("\"newFragment\":\"gamm\""))
        assertTrue(edits.last().contains("\"contextBefore\":\"alpha\\n\""))
        assertTrue(edits.last(), edits.last().contains("\"contextAfter\":\"a\\n\""))
        stopAndFlush()
        assertEquals(before, editor.contentComponent.keyListeners.size)
        val length = Files.size(output)
        WriteCommandAction.runWriteCommandAction(project) { doc.insertString(0, "STOPPED") }
        assertEquals(length, Files.size(output))
    }

    fun testHiddenFileAndRepeatedStartStopAcrossFiles() {
        val a = file("test/main.txt", "one")
        val b = file("test/main.md", "two")
        val c = file("test/.env.local", "never-export-this")
        val editors = listOf(a, b, c)
        val documents = editors.map { checkNotNull(FileDocumentManager.getInstance().getDocument(it)) }
        for (round in 0..1) {
            manager.startRecording()
            for ((i, doc) in documents.withIndex()) {
                WriteCommandAction.runWriteCommandAction(project) { doc.insertString(0, "r$round-$i") }
            }
            stopAndFlush()
        }
        for (name in listOf("test/main.txt", "test/main.md")) {
            val events = lines(paths.file(name))
            assertEquals(2, events.count { it.contains("\"isSnapshot\":false") })
            assertEquals(2, events.count { it.contains("\"isSnapshot\":true") })
        }
        assertFalse(Files.exists(paths.file("test/.env.local")))
        val session = lines(checkNotNull(paths.latest()))
        assertTrue(session.none { ".env" in it || "never-export-this" in it })
        assertTrue(session.any { "test/main.txt" in it })
        assertTrue(session.any { "test/main.md" in it })
    }

    fun testStatusShowsWhenActiveFileIsSkipped() {
        val accepted = file("shown.txt", "a")
        val excluded = file("secrets.txt", "b")
        open(accepted)
        manager.startRecording()
        assertFalse(manager.skippingCurrentFile())
        open(excluded)
        assertTrue(manager.skippingCurrentFile())
        open(accepted)
        assertFalse(manager.skippingCurrentFile())
        stopAndFlush()
        assertFalse(manager.skippingCurrentFile())
        assertFalse(Files.exists(paths.file("secrets.txt")))
    }

    fun testSecretTabsNeverGetAnInputListener() {
        val editor = open(file("private-secret.txt", "sensitive"))
        val before = editor.contentComponent.keyListeners.size
        manager.startRecording()
        assertEquals(before, editor.contentComponent.keyListeners.size)
        editor.caretModel.moveToOffset(2)
        editor.selectionModel.setSelection(0, 5)
        stopAndFlush()
        assertFalse(Files.exists(paths.file("private-secret.txt")))
        assertTrue(lines(checkNotNull(paths.latest())).none { "private-secret" in it || "sensitive" in it })
    }

    fun testExclusionPersistsAcrossSessionsAndAlsoSuppressesDocumentChanges() {
        val editor = open(file("work/config.txt", "PRIVATE_SENTINEL"))
        manager.excludeCurrentFile(true)
        try {
            assertEquals(true, manager.currentFileExcluded())
            repeat(2) {
                manager.startRecording()
                assertTrue(manager.skippingCurrentFile())
                assertTrue(editor.contentComponent.keyListeners.none { it is EditorCapture })
                WriteCommandAction.runWriteCommandAction(project) { editor.document.insertString(0, "VALUE") }
                manager.excludeCurrentFile(false)
                stopAndFlush()
                assertEquals(true, manager.currentFileExcluded())
                assertFalse(Files.exists(paths.file("work/config.txt")))
                assertTrue(lines(checkNotNull(paths.latest())).none { "config.txt" in it || "PRIVATE_SENTINEL" in it || "VALUE" in it })
            }
        } finally {
            manager.excludeCurrentFile(false)
        }
        assertEquals(false, manager.currentFileExcluded())
        manager.startRecording()
        assertTrue(editor.contentComponent.keyListeners.any { it is EditorCapture })
        stopAndFlush()
        assertTrue(lines(paths.file("work/config.txt")).any { "PRIVATE_SENTINEL" in it })
    }

    fun testNoDuplicateSnapshotsAcrossFlushes() {
        val editor = open(file("many.txt", ""))
        manager.startRecording()
        repeat(3) { batch ->
            WriteCommandAction.runWriteCommandAction(project) {
                repeat(100) {
                    editor.document.insertString(editor.document.textLength, "x")
                    editor.caretModel.moveToOffset(editor.document.textLength)
                }
            }
            manager.flushNow().get(15, TimeUnit.SECONDS)
            val events = lines(paths.file("many.txt"))
            assertEquals(1, events.count { it.contains("\"isSnapshot\":true") })
            assertEquals((batch + 1) * 100, events.count { it.contains("\"isSnapshot\":false") })
        }
        stopAndFlush()
    }

    fun testKeyTimingsAreScopedToFocusedEditor() {
        val editor = open(file("input.txt", ""))
        manager.startRecording()
        val component = editor.contentComponent
        val listener = component.keyListeners.filterIsInstance<EditorCapture>().single()
        val down = KeyEvent(component, KeyEvent.KEY_PRESSED, 0, 0, KeyEvent.VK_A, 'a')
        val up = KeyEvent(component, KeyEvent.KEY_RELEASED, 1, 0, KeyEvent.VK_A, 'a')
        // The headless fixture has no native focus owner. Scope the substitution to the test EDT.
        val original = KeyboardFocusManager.getCurrentKeyboardFocusManager()
        try {
            KeyboardFocusManager.setCurrentKeyboardFocusManager(object : DefaultKeyboardFocusManager() {
                override fun getFocusOwner() = component
            })
            listener.focusGained(FocusEvent(component, FocusEvent.FOCUS_GAINED))
            listener.keyPressed(down)
            listener.keyPressed(KeyEvent(component, KeyEvent.KEY_PRESSED, 1, 0, KeyEvent.VK_A, 'a'))
            listener.keyReleased(up)
            listener.keyPressed(down)
            listener.focusLost(FocusEvent(component, FocusEvent.FOCUS_LOST))
            listener.keyReleased(up)
            KeyboardFocusManager.setCurrentKeyboardFocusManager(DefaultKeyboardFocusManager())
            listener.keyPressed(down)
        } finally {
            KeyboardFocusManager.setCurrentKeyboardFocusManager(original)
        }
        stopAndFlush()
        val rows = lines(paths.file("input.txt"))
        assertTrue(rows.any { it.contains("\"focused\":true") })
        assertTrue(rows.any { it.contains("\"focused\":false") })
        val keys = rows.filter { it.contains("\"type\":\"keystroke\"") }
        assertEquals(4, keys.size)
        assertTrue(keys.first().contains("\"keyChar\":\"a\""))
        assertTrue(keys.first().contains("\"modifierNames\":[]"))
        assertTrue(keys[1].contains("\"isAutoRepeat\":true"))
        assertTrue(keys[2].contains("\"phase\":\"up\"") && !keys[2].contains("\"holdMs\":null"))
        assertFalse(keys[3].contains("\"flightMs\":null"))
    }

    fun testEditorKeymapPressCanPairWithReleaseButCannotCrossFocus() {
        val editor = open(file("keymap.txt", "hello"))
        manager.startRecording()
        val component = editor.contentComponent
        val listener = component.keyListeners.filterIsInstance<EditorCapture>().single()
        val focus = KeyboardFocusManager.getCurrentKeyboardFocusManager()
        val password = JPasswordField()
        var owner: Component = component
        val publisher = ApplicationManager.getApplication().messageBus.syncPublisher(AnActionListener.TOPIC)
        val context = DataContext { id -> if (CommonDataKeys.PROJECT.`is`(id)) project else null }
        val action = ActionManager.getInstance().getAction("EditorBackSpace")
        fun dispatch(target: Component): KeyEvent {
            val down = KeyEvent(target, KeyEvent.KEY_PRESSED, 0, 0, KeyEvent.VK_BACK_SPACE, '\b')
            val event = AnActionEvent.createEvent(action, context, null, "KeyboardShortcut", ActionUiKind.NONE, down)
            publisher.beforeActionPerformed(action, event)
            return down
        }
        fun release() = listener.keyReleased(KeyEvent(component, KeyEvent.KEY_RELEASED, 1, 0, KeyEvent.VK_BACK_SPACE, '\b'))
        try {
            KeyboardFocusManager.setCurrentKeyboardFocusManager(object : DefaultKeyboardFocusManager() {
                override fun getFocusOwner() = owner
            })
            listener.focusGained(FocusEvent(component, FocusEvent.FOCUS_GAINED))
            dispatch(component)
            release()
            listener.keyPressed(dispatch(component))
            release()
            dispatch(password)
            release()
            owner = password
            dispatch(component)
            val save = ActionManager.getInstance().getAction("SaveAll")
            val toolbar = AnActionEvent.createEvent(save, context, null, "Toolbar", ActionUiKind.TOOLBAR, null)
            publisher.beforeActionPerformed(save, toolbar)
            owner = component
            release()
        } finally {
            KeyboardFocusManager.setCurrentKeyboardFocusManager(focus)
        }
        stopAndFlush()
        val rows = lines(paths.file("keymap.txt"))
        assertTrue(rows.any { "\"actionId\":\"SaveAll\"" in it })
        val entries = rows.filter { "\"type\":\"keystroke\"" in it }
        assertEquals(4, entries.size)
        assertEquals(2, entries.count { "\"phase\":\"down\"" in it })
        assertEquals(2, entries.count { "\"phase\":\"up\"" in it && "\"holdMs\":null" !in it })
        assertFalse(entries.any { "\"isAutoRepeat\":true" in it })
    }

    fun testPasswordSearchConsoleAndStaleFocusEventsDoNotEnterAnyLog() {
        val main = file("public.txt", "hello")
        val editor = open(main)
        val component = editor.contentComponent
        val password = JPasswordField()
        val search = JTextField()
        val factory = EditorFactory.getInstance()
        val console = factory.createEditor(editor.document, project, main, false, EditorKind.CONSOLE)
        val viewer = factory.createViewer(editor.document, project)
        val original = KeyboardFocusManager.getCurrentKeyboardFocusManager()
        var owner: Component? = component
        try {
            manager.startRecording()
            val listener = component.keyListeners.filterIsInstance<EditorCapture>().single()
            for (field in listOf(password, search, console.contentComponent, viewer.contentComponent)) {
                assertTrue(field.keyListeners.none { it is EditorCapture })
            }
            KeyboardFocusManager.setCurrentKeyboardFocusManager(object : DefaultKeyboardFocusManager() {
                override fun getFocusOwner() = owner
            })
            listener.focusGained(FocusEvent(component, FocusEvent.FOCUS_GAINED))
            fun press(target: Component, char: Char) =
                listener.keyPressed(KeyEvent(target, KeyEvent.KEY_PRESSED, 0, 0, KeyEvent.VK_A, char))
            press(component, 'a')
            for (field in listOf(password, search, console.contentComponent, viewer.contentComponent)) {
                press(field, 'x')
                owner = field
                press(component, 'x') // A delayed editor event while another component owns focus.
                press(field, 'x')
            }
            owner = null
            press(component, 'x')
            listener.focusLost(FocusEvent(component, FocusEvent.FOCUS_LOST))
            owner = component
            press(component, 'x') // No matching focus gain.
            val transient = factory.createDocument("")
            WriteCommandAction.runWriteCommandAction(project) { transient.insertString(0, "SYNTHETIC_PRIVATE_INPUT") }
            stopAndFlush()
            for (log in listOf(checkNotNull(paths.latest()), paths.file("public.txt"))) {
                val rows = lines(log)
                assertTrue(rows.none { "\"keyChar\":\"x\"" in it || "SYNTHETIC_PRIVATE_INPUT" in it })
                assertTrue("\"keyChar\":\"a\"" in rows.single { "\"type\":\"keystroke\"" in it })
            }
        } finally {
            KeyboardFocusManager.setCurrentKeyboardFocusManager(original)
            factory.releaseEditor(viewer)
            factory.releaseEditor(console)
        }
    }

    fun testTrailingScrollMultiCaretAndSelectionBound() {
        val editor = open(file("view.txt", "a\n".repeat(3000)))
        manager.startRecording()
        editor.selectionModel.setSelection(0, 5000)
        editor.selectionModel.removeSelection()
        assertNotNull(editor.caretModel.addCaret(LogicalPosition(1, 1), false))
        val capture = editor.contentComponent.keyListeners.filterIsInstance<EditorCapture>().single()
        fun scroll(y: Int) = capture.visibleAreaChanged(VisibleAreaEvent(editor, null, Rectangle(3, y, 600, 400)))
        scroll(11)
        scroll(27)
        manager.flushNow().get(15, TimeUnit.SECONDS)
        val path = paths.file("view.txt")
        val rows = lines(path)
        val selection = rows.first { it.contains("\"selectedLength\":5000") }
        assertEquals("a\\n".repeat(2048), selection.substringAfter("\"selectedText\":\"").substringBefore('"'))
        assertTrue(rows.any { it.contains("\"caretCount\":2") })
        val last = rows.last { it.contains("\"type\":\"scroll\"") }
        assertTrue(last.contains("\"scrollY\":27"))
        assertTrue(last.contains("\"scrollYLines\":${27.0 / editor.lineHeight}"))
        scroll(43)
        stopAndFlush()
        assertTrue(lines(path).last { it.contains("\"type\":\"scroll\"") }.contains("\"scrollY\":43"))
    }

    fun testMaximumCaretDetailsAndViewportDeduplication() {
        val editor = open(file("carets.txt", "a\n".repeat(120)))
        manager.startRecording()
        for (i in 1..90) assertNotNull(editor.caretModel.addCaret(LogicalPosition(i, 1), false))
        val capture = editor.contentComponent.keyListeners.filterIsInstance<EditorCapture>().single()
        repeat(5) {
            capture.visibleAreaChanged(VisibleAreaEvent(editor, null, Rectangle(2, 77, 800, 600)))
            capture.flushPosition()
        }
        stopAndFlush()
        val rows = lines(paths.file("carets.txt"))
        val last = rows.last { "\"type\":\"caret\"" in it }
        assertTrue("\"caretCount\":91" in last)
        assertEquals(64, last.substringAfter("\"carets\":").split("\"offset\"").size - 1)
        assertEquals(1, rows.count { "\"scrollY\":77" in it })
    }

    fun testInvalidBufferCanRecoverWithoutSavingRejectedText() {
        val editor = open(file("invalid.txt", "safe"))
        manager.startRecording()
        WriteCommandAction.runWriteCommandAction(project) {
            editor.document.setText("\u0000REJECTED")
            repeat(10) { editor.document.insertString(2, "x") }
            editor.document.setText("safe again")
            editor.document.insertString(10, "!")
        }
        stopAndFlush()
        val rows = lines(paths.file("invalid.txt"))
        assertTrue(rows.none { "REJECTED" in it || "\\u0000" in it })
        assertTrue(rows.any { "\"editKind\":\"recovery\"" in it && "safe again" in it })
        assertTrue(rows.any { "\"newFragment\":\"!\"" in it })
    }

    fun testTemporaryConsentAlwaysAsksAgainAndCompactModeIsExplicit() {
        var asked = 0
        val editor = open(file("options.txt", "one"))
        val existing = paths.history().toSet()
        manager.consent.prompt = { options, _ ->
            asked++
            options.copy(mode = CaptureMode.WITH_KEYS, remember = false, fileCopies = false)
        }
        try {
            repeat(2) {
                manager.startRecording()
                assertTrue(manager.includesKeys())
                WriteCommandAction.runWriteCommandAction(project) { editor.document.insertString(0, "x") }
                stopAndFlush()
                assertNull(manager.consent.current())
            }
            assertEquals(2, asked)
            assertFalse(Files.exists(paths.file("options.txt")))
            val created = paths.history().filterNot { it in existing }
            assertEquals(2, created.size)
            assertTrue(created.all { "-compact." in it.fileName.toString() })
            assertTrue(Files.size(ReplayPage.current(paths, "options.txt")) > 1000)
        } finally {
            manager.consent.prompt = { _, _ -> RecordingOptions() }
            manager.recordingOptions()
        }
    }

    fun testTypingAfterOpeningAnotherTab() {
        open(file("start.txt", "original"))
        manager.startRecording()
        val editor = open(file("new.txt", ""))
        val data = DataManager.getInstance().getDataContext(editor.contentComponent)
        for (c in "abc") TypedAction.getInstance().actionPerformed(editor, c, data)
        assertEquals("abc", editor.document.text)
        stopAndFlush()
        val rows = lines(paths.file("new.txt"))
        assertEquals(1, rows.count { "\"isSnapshot\":true" in it })
        assertEquals(3, rows.count { "\"isSnapshot\":false" in it })
        assertTrue(rows.any { "\"type\":\"fileSwitch\"" in it })
        val end = rows.last { "\"type\":\"caret\"" in it || "\"type\":\"edit\"" in it }
        assertTrue(end, "\"offset\":3" in end || "\"caretOffset\":3" in end)
    }
}
