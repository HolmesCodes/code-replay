package recorder

import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.ex.AnActionListener
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.command.CommandProcessor
import com.intellij.openapi.command.undo.UndoManager
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.EditorKind
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.editor.event.EditorFactoryEvent
import com.intellij.openapi.editor.event.EditorFactoryListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VFileProperty
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileManager
import java.awt.Dialog
import java.awt.KeyboardFocusManager
import java.awt.event.KeyEvent
import java.nio.file.InvalidPathException
import java.nio.file.Path
import java.util.Collections
import java.util.Locale
import java.util.WeakHashMap
import javax.swing.JPasswordField
import javax.swing.SwingUtilities

internal fun projectSource(root: Path, file: VirtualFile): Source? {
    if (!file.isValid || !file.isInLocalFileSystem || file.isDirectory) return null
    val path = try {
        Path.of(file.path)
    } catch (_: InvalidPathException) {
        return null
    }
    if (!path.startsWith(root)) return null
    val type = file.fileType
    val source = Source.from(root, path, type.isBinary, file.length, type.name) ?: return null
    var node: VirtualFile? = file
    repeat(path.nameCount - root.nameCount) {
        if (node?.`is`(VFileProperty.SYMLINK) != false) return null
        node = node?.parent
    }
    return source
}

internal class RecordingSession(
    private val project: Project,
    private val root: Path,
    val store: RecordingStore,
    val sessionDisposable: Disposable,
    val includeKeys: Boolean,
    private val excludedPaths: Set<String>,
    private val onVisibilityChanged: () -> Unit = {}
) : DocumentListener {
    private val fileManager = FileEditorManager.getInstance(project)
    private val bindings = mutableMapOf<Editor, EditorCapture>()
    // The global document multicaster can run on a background write thread. Bindings
    // and Swing components stay on the EDT. Weak entries never refer back to the key.
    private val states = Collections.synchronizedMap(WeakHashMap<Document, State>())
    private val sources = Collections.synchronizedMap(WeakHashMap<VirtualFile, CachedSource>())
    private val vfs = VirtualFileManager.getInstance()
    private val onUiThread get() = ApplicationManager.getApplication().isDispatchThread
    private val undo = UndoManager.getInstance(project)
    private var selected: Editor? = null

    @Volatile
    var skippingCurrentFile = false
        private set(value) {
            if (value == field) return
            field = value
            onVisibilityChanged()
        }

    private data class CachedSource(val revision: Long, val type: String, val size: Long, val value: Source?)

    private data class State(
        val source: Source,
        val stamp: Long,
        val bytes: Int,
        val zeros: Int,
        val changing: Boolean = false
    ) {
        val accepted get() = bytes <= RecorderMetadata.LIMIT && zeros == 0
    }

    fun start() {
        val scheme = fileManager.selectedTextEditor?.colorsScheme ?: EditorColorsManager.getInstance().globalScheme
        val background = scheme.defaultBackground
        val metaFields = linkedMapOf<String, Any?>(
            "project" to project.name, "os" to System.getProperty("os.name"),
            "font" to scheme.editorFontName, "fontSize" to scheme.editorFontSize,
            "lineSpacing" to scheme.lineSpacing, "includeKeys" to includeKeys, "fileCopies" to store.fileCopies,
            "theme" to if (background.red + background.green + background.blue < 384) "dark" else "light"
        )
        store.syncGroupId?.let { metaFields["syncGroupId"] = it }
        store.emit("sessionMeta", fields = metaFields)

        val factory = EditorFactory.getInstance()
        factory.eventMulticaster.addDocumentListener(this, sessionDisposable)
        factory.addEditorFactoryListener(object : EditorFactoryListener {
            override fun editorCreated(event: EditorFactoryEvent) = attach(event.editor)
            override fun editorReleased(event: EditorFactoryEvent) {
                val editor = event.editor
                if (!onUiThread || editor.project !== project) return
                if (editor == selected) {
                    selected = null
                    skippingCurrentFile = false
                }
                bindings[editor]?.let { capture ->
                    try {
                        capture.flushPosition()
                    } finally {
                        bindings.remove(editor)
                        Disposer.dispose(capture)
                    }
                }
            }
        }, sessionDisposable)

        project.messageBus.connect(sessionDisposable).subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun selectionChanged(event: FileEditorManagerEvent) = select(fileManager.selectedTextEditor)
                override fun fileOpened(source: FileEditorManager, file: VirtualFile) = select(source.selectedTextEditor)
            }
        )
        ApplicationManager.getApplication().messageBus.connect(sessionDisposable).subscribe(
            AnActionListener.TOPIC,
            object : AnActionListener {
                override fun beforeActionPerformed(action: AnAction, event: AnActionEvent) {
                    if (!onUiThread || event.project !== project) return
                    val id = ActionManager.getInstance().getId(action) ?: return
                    if (!isRelevantAction(id)) return
                    val editor = fileManager.selectedTextEditor ?: return
                    if (!isProjectAction(id) && !hasEditorFocus(editor)) return
                    val source = ensure(editor) ?: return
                    // Use the physical event only if this command came from the same
                    // focused text component. Menu and toolbar actions have no key.
                    if (includeKeys) {
                        val press = event.inputEvent as? KeyEvent
                        if (press?.id == KeyEvent.KEY_PRESSED && press.component === editor.contentComponent) {
                            bindings[editor]?.keyPressed(press)
                        }
                    }
                    store.emit("action", source, mapOf("actionId" to id, "offset" to editor.caretModel.offset))
                }
            }
        )
        factory.allEditors.forEach(::attach)
        select(fileManager.selectedTextEditor)
    }

    private fun attach(editor: Editor) {
        if (!onUiThread || editor.project !== project || editor.isDisposed || editor in bindings || editor.isViewer ||
            editor.isOneLineMode) return
        // Some platform file editors are UNTYPED. Only accept those selected as the project's text tab.
        if (editor.editorKind != EditorKind.MAIN_EDITOR &&
            !(editor.editorKind == EditorKind.UNTYPED && editor === selected)
        ) return
        if (sourceOf(editor.document) == null) return
        val capture = EditorCapture(editor, this)
        Disposer.register(sessionDisposable, capture)
        bindings[editor] = capture
        capture.attach()
    }

    fun select(editor: Editor?) {
        if (!onUiThread || editor == selected) return
        selected?.let { bindings[it]?.flushPosition() }
        selected = editor
        if (editor == null) {
            skippingCurrentFile = false
            return
        }
        attach(editor)
        val source = ensure(editor)
        skippingCurrentFile = source == null
        if (source == null) return
        store.emit("fileSwitch", source)
        bindings[editor]?.capturePosition()
    }

    fun flushPosition() = bindings.values.forEach { it.flushPosition() }

    /** Never infer focus from a selected tab alone. Dialogs, tool windows and search can
     * leave that tab selected while a different component owns keyboard input. */
    fun hasEditorFocus(editor: Editor): Boolean {
        if (editor !== selected || editor.project !== project || editor.isDisposed ||
            editor.isViewer || editor.isOneLineMode || editor !in bindings) return false
        val content = editor.contentComponent
        if (KeyboardFocusManager.getCurrentKeyboardFocusManager().focusOwner !== content ||
            !content.isFocusOwner || content is JPasswordField) return false
        if (SwingUtilities.getWindowAncestor(content) is Dialog ||
            SwingUtilities.getAncestorOfClass(JPasswordField::class.java, content) != null) return false
        return fileManager.selectedTextEditor === editor
    }

    private fun sourceOf(document: Document): Source? {
        val file = FileDocumentManager.getInstance().getFile(document) ?: return null
        if (!file.isValid || !file.isInLocalFileSystem || document.textLength > RecorderMetadata.LIMIT) return null
        val revision = vfs.modificationCount
        val size = file.length
        val type = file.fileType
        if (type.isBinary) return null
        val cache = sources[file]
        if (cache != null && cache.revision == revision && cache.size == size && cache.type == type.name) {
            return cache.value
        }
        val value = projectSource(root, file)?.takeUnless {
            excludedPaths.isNotEmpty() && it.relativePath.lowercase(Locale.ROOT) in excludedPaths
        }
        sources[file] = CachedSource(revision, type.name, size, value)
        return value
    }

    fun ensure(editor: Editor): Source? {
        if (!onUiThread || editor.isDisposed || editor !in bindings) return null
        val doc = editor.document
        val source = sourceOf(doc)
        if (source == null) {
            if (editor === selected) skippingCurrentFile = true
            return null
        }
        val state = states[doc]
        // A cancelled beforeDocumentChange can leave a marker at the same stamp. It must
        // not block the rest of the session or keep a released document alive.
        if (state?.changing == true && state.stamp != doc.modificationStamp) return null
        val accepted = snapshotIfNeeded(doc, editor, source).accepted
        if (editor === selected) skippingCurrentFile = !accepted
        return source.takeIf { accepted }
    }

    /** Track rejected buffers too. A large unsaved UTF-8 file can grow or shrink at each
     * edit without repeatedly scanning the full text for caret, key and scroll events. */
    private fun snapshotIfNeeded(document: Document, editor: Editor?, source: Source): State {
        val state = states[document]
        if (state?.source == source && state.stamp == document.modificationStamp) return state
        val text = document.immutableCharSequence
        val updated = State(source, document.modificationStamp, utf8Size(text), text.count { it == '\u0000' })
        states[document] = updated
        if (updated.accepted) {
            val kind = if (state == null) "snapshot" else "recovery"
            store.emit("edit", source, editFields(document, editor, 0, text, text, kind))
        }
        return updated
    }

    private fun editorFor(document: Document): Editor? {
        if (!onUiThread) return null
        return selected?.takeIf { it.document === document && !it.isDisposed && it in bindings }
            ?: bindings.keys.firstOrNull { it.document === document && !it.isDisposed }
    }

    override fun beforeDocumentChange(event: DocumentEvent) {
        val doc = event.document
        val source = sourceOf(doc) ?: return
        val editor = editorFor(doc)
        if (editor != null) bindings[editor]?.flushSelection()
        val state = snapshotIfNeeded(doc, editor, source)
        states[doc] = state.copy(changing = true)
    }

    override fun documentChanged(event: DocumentEvent) {
        val doc = event.document
        val source = sourceOf(doc)
        if (source == null) {
            states.remove(doc)
            if (onUiThread && selected?.document === doc) skippingCurrentFile = true
            return
        }
        val editor = editorFor(doc)
        val state = states[doc]
        if (state?.changing != true || state.source != source || state.stamp != event.oldTimeStamp) {
            snapshotIfNeeded(doc, editor, source)
            return
        }
        val bytes = state.bytes + utf8Size(event.newFragment) - utf8Size(event.oldFragment)
        val zeros = state.zeros + event.newFragment.count { it == '\u0000' } - event.oldFragment.count { it == '\u0000' }
        val next = State(source, doc.modificationStamp, bytes, zeros)
        if (editor != null && editor === selected) skippingCurrentFile = !next.accepted
        if (next.accepted && !state.accepted) {
            snapshotIfNeeded(doc, editor, source)
            return
        }
        states[doc] = next
        if (!next.accepted) return
        val old = event.oldFragment.toString()
        val new = event.newFragment.toString()
        val kind = editKind(commandName(), onUiThread && undo.isUndoInProgress, onUiThread && undo.isRedoInProgress, old, new)
        store.emit("edit", source, editFields(doc, editor, event.offset, old, new, kind))
    }

    private fun commandName() = if (onUiThread) CommandProcessor.getInstance().currentCommandName else null

    private fun editFields(
        doc: Document, editor: Editor?, offset: Int, old: CharSequence, new: CharSequence, kind: String
    ): Fields {
        val text = doc.charsSequence
        val end = offset + new.length
        val line = doc.getLineNumber(offset)
        val snapshot = kind == "snapshot" || kind == "recovery"
        val fields = linkedMapOf<String, Any?>(
            "offset" to offset, "oldFragment" to old, "newFragment" to new,
            "oldLength" to old.length, "newLength" to new.length, "isSnapshot" to snapshot,
            "line" to line, "column" to offset - doc.getLineStartOffset(line),
            "docLength" to doc.textLength, "lineCount" to doc.lineCount,
            "commandName" to commandName(),
            "isUndo" to (onUiThread && undo.isUndoInProgress), "isRedo" to (onUiThread && undo.isRedoInProgress), "editKind" to kind,
            "contextBefore" to text.subSequence((offset - 128).coerceAtLeast(0), offset).toString(),
            "contextAfter" to text.subSequence(end, (end + 128).coerceAtMost(text.length)).toString()
        )
        if (editor != null && !doc.isInBulkUpdate) {
            if (snapshot) fields["tabSize"] = editor.settings.getTabSize(project)
            fields.putAll(caretLocation(editor))
            bindings[editor]?.let { fields.putAll(it.viewport()) }
        }
        return fields
    }
}

internal fun isProjectAction(id: String): Boolean =
    id == "SaveAll" || id == "Run" || id == "Debug" || id.startsWith("Build") || id.startsWith("Compile") ||
        id.startsWith("CMake") || id.startsWith("RunClass") || id.startsWith("DebugClass")

internal fun isRelevantAction(id: String): Boolean =
    id.startsWith("Editor") || id.startsWith("Goto") || id.startsWith("Find") || id.startsWith("CMake") ||
        id.startsWith("Run") || id.startsWith("Debug") || id.startsWith("Build") || id.startsWith("Compile") ||
        id.endsWith("Completion") || id in setOf("\$Undo", "\$Redo", "\$Paste", "\$Cut", "\$Copy", "ReformatCode",
            "RenameElement", "Replace", "SaveAll", "CommentByLineComment", "OptimizeImports", "ShowIntentionActions")

internal fun utf8Size(text: CharSequence): Int {
    var bytes = 0
    var index = 0
    while (index < text.length) {
        val c = text[index++]
        bytes += when {
            c.code < 128 -> 1
            c.code < 2048 -> 2
            c.isHighSurrogate() && index < text.length && text[index].isLowSurrogate() -> { index++; 4 }
            else -> 3
        }
    }
    return bytes
}
