/**
 * Keyboard commands. Each command lists its chords, such as `x`, `Space`, or
 * `Mod+Shift+z`, where Mod is Ctrl, or Command on macOS. Buttons, the keyboard
 * handler, and shortcut hints read from the same registry.
 */
export type Command = {
  id: string
  keys: string[]
  /** The name in the command search. Commands without one are left out of it. */
  label?: string
  run(event?: KeyboardEvent): void
  enabled?(): boolean
  /** Runs while a text field has focus. */
  whileTyping?: boolean
  /** Runs again while the key is held. */
  repeat?: boolean
  /**
   * The command's row in the key overlay (?): `text` replaces the label and `keys` the listed
   * keys, such as "1 – 9, 0" for a family of commands. False leaves the command out.
   */
  help?: { text?: string; keys?: string } | false
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

/** Normalizes a key event to a chord such as `Mod+Shift+z`. */
export function chord(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'> & { code?: string }) {
  // Shift+1 types "!" or another character, depending on the keyboard layout, so digits go by the key itself.
  const digit = event.shiftKey ? /^(?:Digit|Numpad)(\d)$/.exec(event.code ?? '')?.[1] : undefined
  const key = digit ?? (event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toLowerCase() : event.key)
  const parts = []
  if (event.ctrlKey || event.metaKey) parts.push('Mod')
  if (event.altKey) parts.push('Alt')
  // Shift changes other printable characters itself, so only record it for letters, digits, and named keys.
  if (event.shiftKey && (key.length > 1 || /[a-z0-9]/.test(key))) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

const ARROWS: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' }

/** Formats a chord for display, such as `Ctrl+Shift+Z` or `⌘⇧Z`. */
export function formatChord(value: string, mac = isMac) {
  const parts = value.split('+').map(part => {
    if (part === 'Mod') return mac ? '⌘' : 'Ctrl'
    if (part === 'Shift') return mac ? '⇧' : 'Shift'
    if (part === 'Alt') return mac ? '⌥' : 'Alt'
    if (part === 'Escape') return 'Esc'
    if (part.startsWith('Arrow')) return ARROWS[part] ?? part
    return part.length === 1 ? part.toUpperCase() : part
  })
  return parts.join(mac ? '' : '+')
}

const typingTarget = 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea, [contenteditable]'
// A slider does nothing with Enter or Space, so the Depth slider doesn't keep Enter from finishing a polygon.
const activatingControl = 'button, a[href], input:not([type="range"]), select, summary, [role="button"]'
// A focused slider moves with these keys, so the arrows nudge the Height or Depth slider instead of stepping the review.
const sliderTarget = 'input[type="range"]'
const sliderKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])

export class Commands {
  private readonly commands = new Map<string, Command>()

  register(...commands: Command[]) {
    for (const command of commands) this.commands.set(command.id, command)
  }

  keys(id: string) {
    return this.commands.get(id)?.keys ?? []
  }

  /** Every command, in the order registered, for the key overlay. */
  all() {
    return [...this.commands.values()]
  }

  /** The labelled commands that can run now, for the command search. */
  available() {
    return [...this.commands.values()].filter(command => command.label && (!command.enabled || command.enabled()))
  }

  /**
   * Runs the matching command. Returns true when the event was handled. `replay` runs an event
   * that was held back, and so already prevented, such as a key pressed while a click was picked.
   */
  handle(event: KeyboardEvent, replay = false) {
    if (!replay && event.defaultPrevented) return false
    for (const command of this.candidates(event)) {
      if (command.enabled && !command.enabled()) continue
      event.preventDefault()
      command.run(event)
      return true
    }
    return false
  }

  /** Whether the key is one of a command's, whether or not that command can run now. */
  matches(event: KeyboardEvent) {
    return !event.defaultPrevented && this.candidates(event).length > 0
  }

  private candidates(event: KeyboardEvent) {
    if (event.isComposing) return []
    const target = typeof Element !== 'undefined' && event.target instanceof Element ? event.target : null
    if (target?.closest('dialog[open]')) return []
    const pressed = chord(event)
    // Space and Enter activate a focused control. Leave that to the browser.
    if ((pressed === 'Space' || pressed === 'Enter') && target?.closest(activatingControl)) return []
    if (sliderKeys.has(pressed) && target?.closest(sliderTarget)) return []
    const typing = !!target?.closest(typingTarget)
    return [...this.commands.values()].filter(command => command.keys.includes(pressed)
      && (!typing || command.whileTyping) && (!event.repeat || command.repeat))
  }
}
