package recorder

import com.intellij.openapi.Disposable
import com.intellij.openapi.editor.Caret
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.colors.EditorFontType
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.editor.event.SelectionEvent
import com.intellij.openapi.editor.event.SelectionListener
import com.intellij.openapi.editor.event.VisibleAreaEvent
import com.intellij.openapi.editor.event.VisibleAreaListener
import java.awt.Font
import java.awt.Rectangle
import java.awt.event.FocusEvent
import java.awt.event.FocusListener
import java.awt.event.InputEvent
import java.awt.event.KeyAdapter
import java.awt.event.KeyEvent
import javax.swing.Timer
import kotlin.math.ceil
import kotlin.math.floor

internal class EditorCapture(private val editor: Editor, private val session: RecordingSession) :
    KeyAdapter(), FocusListener, CaretListener, SelectionListener, VisibleAreaListener, Disposable {
    private companion object {
        const val MAX_CARETS = 64
        const val SAMPLE_MS = 35
    }

    private val component = editor.contentComponent
    private val keys = KeyTiming()
    private var lastPress: KeyEvent? = null
    private var focused: Boolean? = null
    private var previous: Fields? = null
    private var hadSelection = false
    private var lastScroll = 0L
    private var pending: Rectangle? = null
    private var lastSelection = 0L
    private var lastViewport: Fields? = null
    private var measuredFont: Font? = null
    private var charWidth = 1
    private var selectionPending = false
    private var caretPending = false
    private val timer = Timer(SAMPLE_MS) { flushScroll() }.apply { isRepeats = false }
    private val positionTimer = Timer(16) { flushSelection() }.apply { isRepeats = false }

    fun attach() {
        if (session.includeKeys) component.addKeyListener(this)
        component.addFocusListener(this)
        editor.caretModel.addCaretListener(this, this)
        editor.selectionModel.addSelectionListener(this, this)
        editor.scrollingModel.addVisibleAreaListener(this, this)
    }

    override fun dispose() {
        timer.stop()
        positionTimer.stop()
        pending = null
        if (session.includeKeys) component.removeKeyListener(this)
        component.removeFocusListener(this)
        lastPress = null
        keys.clear()
    }

    fun capturePosition() {
        previous = null
        lastViewport = null
        recordFocus(component.isFocusOwner)
        recordCaret()
        pending = Rectangle(editor.scrollingModel.visibleArea)
        flushScroll()
    }

    override fun focusGained(event: FocusEvent) {
        session.select(editor)
        recordFocus(true)
    }

    override fun focusLost(event: FocusEvent) {
        lastPress = null
        keys.clear()
        flushPosition()
        recordFocus(false)
    }

    private fun recordFocus(value: Boolean) {
        if (value == focused) return
        val file = session.ensure(editor) ?: return
        focused = value
        session.store.emit("focusStatus", file, mapOf("focused" to value))
    }

    override fun keyPressed(event: KeyEvent) = recordKey(event, true)
    override fun keyReleased(event: KeyEvent) = recordKey(event, false)

    private fun recordKey(event: KeyEvent, down: Boolean) {
        val now = System.nanoTime()
        if (!session.includeKeys || focused != true || event.component !== component ||
            !session.hasEditorFocus(editor)) return
        // The keymap may consume a press before the component sees it, or deliver
        // the same event through both paths. A repeat is a different AWT event.
        if (down && lastPress === event) return
        val file = session.ensure(editor) ?: return
        lastPress = if (down) event else null
        val character = event.keyChar.takeUnless { it == KeyEvent.CHAR_UNDEFINED }
        val timing = keys.update(event.keyCode, event.keyLocation, down, now, character)
        // The press may have belonged to a different control before focus moved here.
        if (!down && timing["holdMs"] == null) return
        session.store.emit("keystroke", file, mapOf(
            "phase" to if (down) "down" else "up",
            "keyCode" to event.keyCode, "keyName" to KeyEvent.getKeyText(event.keyCode),
            "keyChar" to character?.toString(),
            "keyLocation" to event.keyLocation, "modifiers" to event.modifiersEx,
            "modifierNames" to modifierNames(event.modifiersEx)
        ) + timing + caretLocation(editor))
    }

    override fun caretPositionChanged(event: CaretEvent) = requestCaret()
    override fun caretAdded(event: CaretEvent) = requestCaret()
    override fun caretRemoved(event: CaretEvent) = requestCaret()

    private fun requestCaret() {
        if (editor.caretModel.caretCount <= 1) recordCaret()
        else {
            // Select All Occurrences may produce thousands of callbacks in a single EDT turn.
            caretPending = true
            if (!positionTimer.isRunning) positionTimer.start()
        }
    }

    private fun recordCaret() {
        caretPending = false
        val file = session.ensure(editor) ?: return
        val model = editor.caretModel
        val primary = caretFields(model.primaryCaret)
        val count = model.caretCount
        val state = primary + mapOf(
            "caretCount" to count,
            "carets" to if (count == 1) listOf(primary) else model.allCarets.take(MAX_CARETS).map(::caretFields)
        )
        if (state == previous) return
        previous = state
        session.store.emit("caret", file, state)
    }

    override fun selectionChanged(event: SelectionEvent) {
        selectionPending = true
        if (editor.caretModel.caretCount > 1) {
            if (!positionTimer.isRunning) positionTimer.start()
            return
        }
        if (!editor.selectionModel.hasSelection() || !hadSelection ||
            System.nanoTime() - lastSelection >= 16_000_000L) {
            flushSelection()
        } else if (!positionTimer.isRunning) positionTimer.start()
    }

    fun flushSelection() {
        positionTimer.stop()
        if (selectionPending) {
            selectionPending = false
            lastSelection = System.nanoTime()
            recordSelection()
        }
        if (caretPending) recordCaret()
    }

    private fun recordSelection() {
        val file = session.ensure(editor) ?: return
        val doc = editor.document
        val start = editor.selectionModel.selectionStart.coerceIn(0, doc.textLength)
        val end = editor.selectionModel.selectionEnd.coerceIn(start, doc.textLength)
        val hasSelection = end > start
        if (!hasSelection && !hadSelection) {
            requestCaret()
            return
        }
        hadSelection = hasSelection
        val first = doc.getLineNumber(start)
        val last = doc.getLineNumber(end)
        session.store.emit("selection", file, mapOf(
            "startOffset" to start, "endOffset" to end,
            "startLine" to first, "startColumn" to start - doc.getLineStartOffset(first),
            "endLine" to last, "endColumn" to end - doc.getLineStartOffset(last),
            "selectedLength" to end - start,
            "selectedText" to doc.charsSequence.subSequence(start, minOf(start + 4096, end)).toString()
        ))
        requestCaret()
    }

    override fun visibleAreaChanged(event: VisibleAreaEvent) {
        pending = Rectangle(event.newRectangle)
        val elapsed = (System.nanoTime() - lastScroll) / 1_000_000L
        if (lastScroll == 0L || elapsed >= SAMPLE_MS) flushScroll()
        else if (!timer.isRunning) {
            timer.initialDelay = (SAMPLE_MS - elapsed).toInt().coerceIn(1, SAMPLE_MS)
            timer.start()
        }
    }

    /** Flush the trailing sample on a timer, tab switch, preview request, or stop. */
    fun flushPosition() {
        flushSelection()
        flushScroll()
    }

    private fun flushScroll() {
        timer.stop()
        val rect = pending ?: return
        pending = null
        val file = session.ensure(editor) ?: return
        lastScroll = System.nanoTime()
        val fields = viewport(rect)
        if (fields == lastViewport) return
        lastViewport = fields
        session.store.emit("scroll", file, fields)
    }

    fun viewport(rect: Rectangle = editor.scrollingModel.visibleArea): Fields {
        val h = editor.lineHeight.coerceAtLeast(1)
        val font = editor.colorsScheme.getFont(EditorFontType.PLAIN)
        if (font != measuredFont) {
            charWidth = component.getFontMetrics(font).charWidth('m').coerceAtLeast(1)
            measuredFont = font
        }
        val w = charWidth
        val y = rect.y.toDouble() / h
        val count = editor.document.lineCount
        val first = floor(y).toInt().coerceIn(0, maxOf(0, count - 1))
        val last = (ceil(y + rect.height.toDouble() / h).toInt() - 1).coerceIn(first, maxOf(first, count - 1))
        return mapOf(
            "scrollX" to rect.x, "scrollY" to rect.y, "viewportWidth" to rect.width, "viewportHeight" to rect.height,
            "lineHeight" to h, "charWidth" to w, "scrollYLines" to y, "scrollXChars" to rect.x.toDouble() / w,
            "firstVisibleLine" to first, "lastVisibleLine" to last, "totalLines" to count
        )
    }
}

internal fun modifierNames(modifiersEx: Int): List<String> = buildList(4) {
    if ((modifiersEx and InputEvent.SHIFT_DOWN_MASK) != 0) add("shift")
    if ((modifiersEx and InputEvent.CTRL_DOWN_MASK) != 0) add("ctrl")
    if ((modifiersEx and InputEvent.ALT_DOWN_MASK) != 0) add("alt")
    if ((modifiersEx and InputEvent.META_DOWN_MASK) != 0) add("meta")
}

private fun caretFields(caret: Caret): Fields = mapOf(
    "offset" to caret.offset, "line" to caret.logicalPosition.line, "column" to caret.logicalPosition.column,
    "visualLine" to caret.visualPosition.line, "visualColumn" to caret.visualPosition.column,
    "selectionStart" to caret.selectionStart, "selectionEnd" to caret.selectionEnd
)

internal fun caretLocation(editor: Editor): Fields {
    val caret = editor.caretModel.primaryCaret
    return mapOf(
        "caretOffset" to caret.offset, "caretLine" to caret.logicalPosition.line, "caretColumn" to caret.logicalPosition.column
    )
}
