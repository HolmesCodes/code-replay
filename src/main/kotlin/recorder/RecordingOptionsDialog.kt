package recorder

import com.intellij.DynamicBundle
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBRadioButton
import com.intellij.ui.components.JBScrollPane
import com.intellij.util.ui.JBUI
import java.awt.Component
import javax.swing.Box
import javax.swing.BoxLayout
import javax.swing.ButtonGroup
import javax.swing.JComponent
import javax.swing.JPanel

/** Keystroke capture and storage are independent choices. Closing the dialog changes neither. */
internal class RecordingOptionsDialog(project: Project, options: RecordingOptions, private val start: Boolean) :
    DialogWrapper(project) {
    private val russian = DynamicBundle.getLocale().language == "ru"
    private fun text(en: String, ru: String) = if (russian) ru else en

    private val edits = JBRadioButton(text("Edits and editor state", "Правки и состояние редактора"))
    private val keys = JBRadioButton(text("Also record keys and timing", "Также записывать клавиши и интервалы"))
    private val remember = JBCheckBox(text("Remember this choice for this project", "Запомнить выбор для этого проекта"), options.remember)
    private val compact = JBCheckBox(text("Keep only the project log", "Хранить только журнал проекта"), !options.fileCopies)
    private val sync = JBCheckBox(text("Sync sessions with VS Code", "Синхронизировать сессии с VS Code"), options.syncSessions)
    private val excluded = options.excluded.sorted().associateWith { path ->
        JBCheckBox(path, true).apply { putClientProperty("html.disable", true) }
    }

    init {
        title = if (start) text("Record This Project", "Запись проекта") else text("Recording Options", "Настройки записи")
        setOKButtonText(if (start) text("Start Recording", "Начать запись") else text("Save", "Сохранить"))
        ButtonGroup().apply {
            add(edits)
            add(keys)
        }
        keys.isSelected = options.mode == CaptureMode.WITH_KEYS
        edits.isSelected = !keys.isSelected
        init()
    }

    override fun createCenterPanel(): JComponent {
        val panel = JPanel()
        panel.layout = BoxLayout(panel, BoxLayout.Y_AXIS)
        fun row(view: JComponent, gap: Int = 0) {
            view.alignmentX = Component.LEFT_ALIGNMENT
            if (gap > 0) panel.add(Box.createVerticalStrut(JBUI.scale(gap)))
            panel.add(view)
        }
        row(JBLabel(text(
            "<html>Code Replay saves code, deletions, selections, cursor positions,<br>scrolling and commands in <b>.code-recordings</b>. Passwords typed<br>in source files are saved in both modes. Nothing is uploaded.</html>",
            "<html>В <b>.code-recordings</b> сохраняются код, удаления, выделения,<br>курсор, прокрутка и команды. Пароли в коде попадут в запись<br>в обоих режимах. Плагин ничего не отправляет в сеть.</html>"
        )))
        row(edits, 14)
        row(keys, 4)
        row(JBLabel(text("Only in the focused project editor.", "Только в активном редакторе проекта.")).apply {
            border = JBUI.Borders.emptyLeft(23)
        }, 2)
        row(remember, 10)
        row(compact, 14)
        row(JBLabel(text(
            "<html>Uses less disk space. Opening a single file may take longer.</html>",
            "<html>Занимает меньше места. Просмотр одного файла может<br>открываться дольше.</html>"
        )).apply { border = JBUI.Borders.emptyLeft(23) }, 2)
        row(sync, 12)
        row(JBLabel(text(
            "<html>Start and stop together when this project is also open in VS Code.</html>",
            "<html>Начинать и останавливать запись вместе с VS Code для этого проекта.</html>"
        )).apply { border = JBUI.Borders.emptyLeft(23) }, 2)
        if (!start && excluded.isNotEmpty()) {
            row(JBLabel(text("Excluded files", "Исключённые файлы")), 14)
            val list = JPanel()
            list.layout = BoxLayout(list, BoxLayout.Y_AXIS)
            excluded.values.forEach(list::add)
            row(JBScrollPane(list).apply {
                preferredSize = JBUI.size(380, (excluded.size * 28 + 8).coerceAtMost(132))
            }, 4)
        } else {
            row(JBLabel(text(
                "Use Exclude Current File before recording private files.",
                "До записи исключите личные файлы через Exclude Current File."
            )), 14)
        }
        return panel
    }

    fun selection() = RecordingOptions(
        if (keys.isSelected) CaptureMode.WITH_KEYS else CaptureMode.EDITS,
        remember.isSelected, !compact.isSelected, excluded.filterValues { it.isSelected }.keys, sync.isSelected
    )
}
