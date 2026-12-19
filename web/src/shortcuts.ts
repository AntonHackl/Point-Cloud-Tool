import { formatChord, type Command } from './commands'

/** One row of the key overlay. */
export type ShortcutRow = { keys: string; text: string }

/** What the mouse does in the normal view. It isn't in the command registry, so it is listed here. */
const MOUSE: ShortcutRow[] = [
  { keys: 'Drag / middle-drag', text: 'Rotate around the crosshair' },
  { keys: 'Right-drag', text: 'Pan' },
  { keys: 'Scroll', text: 'Zoom' },
  { keys: 'Click', text: 'Select the class or instance under the cursor' },
  { keys: 'Shift / Ctrl+click', text: 'Start a lasso that adds to / removes from the selection' },
]

/**
 * The words the keys use, which a newcomer can't guess from the rows: a tester read
 * "Context: tap to show / hide" without knowing what context was.
 */
export const WORDS: ShortcutRow[] = [
  { keys: 'Area', text: 'The part of the plot you isolated (Shift+H): the rest is hidden, and selections take only points in the area. A goes back to the whole plot.' },
  { keys: 'Context', text: 'The rest of the plot, shown faded around an area so you can see what it borders.' },
  { keys: 'Focus', text: 'In Instances mode: the selected instance with its neighbours within 1 m, or the instance alone.' },
  { keys: 'Review', text: 'In Instances mode: going through the instances one by one and marking each as done.' },
  { keys: 'Peek', text: 'While V is held, the selection shows the label colors under it.' },
  { keys: 'Commit', text: 'Ends the open edit and adds it to the history (Ctrl+Enter); until then it can be discarded.' },
]

/**
 * The overlay's rows: every command with keys, in the order registered, so the list follows
 * the registry. A command's `help` can rename its row or stand for a family, such as the digits.
 */
export function shortcutRows(commands: readonly Command[], mac?: boolean): ShortcutRow[] {
  const rows: ShortcutRow[] = []
  for (const command of commands) {
    if (command.help === false) continue
    const text = command.help?.text ?? command.label
    const keys = command.help?.keys ?? command.keys.map(key => formatChord(key, mac)).join(' / ')
    if (text && keys) rows.push({ keys, text })
  }
  return rows
}

function table(title: string, rows: readonly ShortcutRow[], terms = false) {
  const section = document.createElement('section')
  const heading = document.createElement('h3')
  heading.textContent = title
  const list = document.createElement('dl')
  for (const row of rows) {
    const keys = document.createElement('dt')
    const kbd = document.createElement(terms ? 'strong' : 'kbd')
    kbd.textContent = row.keys
    keys.append(kbd)
    const text = document.createElement('dd')
    text.textContent = row.text
    list.append(keys, text)
  }
  section.append(heading, list)
  return section
}

export type ShortcutOptions = {
  rows: readonly ShortcutRow[]
  /** Shown as a button when the library has the tutorial. */
  startTutorial?: () => void
}

/** Opens the key overlay. Esc, ?, a click outside, or Close closes it. */
export function openShortcuts({ rows, startTutorial }: ShortcutOptions) {
  const dialog = document.createElement('dialog')
  dialog.className = 'shortcuts'
  dialog.setAttribute('aria-label', 'Keys and mouse')
  const title = document.createElement('h2')
  title.textContent = 'Keys and mouse'
  const note = document.createElement('p')
  note.className = 'muted'
  note.textContent = 'Keys only work when they can do something: Enter finishes a polygon only while you draw one, for example. '
    + formatChord('Mod+k') + ' searches every command, also those without a key.'
  const body = document.createElement('div')
  body.className = 'shortcuts-body'
  body.append(table('Mouse', MOUSE), table('Words', WORDS, true), table('Keys', rows))
  const actions = document.createElement('div')
  actions.className = 'dialog-actions'
  const left = document.createElement('div')
  if (startTutorial) {
    const tutorial = document.createElement('button')
    tutorial.type = 'button'
    tutorial.textContent = 'Start the tutorial'
    tutorial.addEventListener('click', () => {
      close()
      startTutorial()
    })
    left.append(tutorial)
  }
  const closeButton = document.createElement('button')
  closeButton.type = 'button'
  closeButton.className = 'primary'
  closeButton.textContent = 'Close'
  closeButton.addEventListener('click', () => close())
  actions.append(left, closeButton)
  dialog.append(title, note, body, actions)

  const close = () => {
    dialog.close()
    dialog.remove()
  }
  dialog.addEventListener('cancel', event => {
    event.preventDefault()
    close()
  })
  dialog.addEventListener('keydown', event => {
    if (event.key === '?') {
      event.preventDefault()
      close()
    }
  })
  dialog.addEventListener('click', event => {
    if (event.target === dialog) close()
  })
  document.body.append(dialog)
  dialog.showModal()
  closeButton.focus()
}
