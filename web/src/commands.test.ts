import { describe, expect, it, vi } from 'vitest'
import { chord, Commands, formatChord } from './commands'

const key = (value: string, modifiers: Partial<KeyboardEvent> = {}) => ({
  key: value, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false,
  defaultPrevented: false, target: null, preventDefault: vi.fn(), ...modifiers,
}) as unknown as KeyboardEvent

describe('chord', () => {
  it('normalizes modifiers, letters, and named keys', () => {
    expect(chord(key('X'))).toBe('x')
    expect(chord(key(' '))).toBe('Space')
    expect(chord(key('z', { ctrlKey: true }))).toBe('Mod+z')
    expect(chord(key('Z', { metaKey: true, shiftKey: true }))).toBe('Mod+Shift+z')
    expect(chord(key('Escape'))).toBe('Escape')
    // Shift+1 types "!", so Shift is part of the character.
    expect(chord(key('!', { shiftKey: true }))).toBe('!')
    // Shift with a digit key counts as Shift and the digit, whatever the layout types.
    expect(chord(key('!', { shiftKey: true, code: 'Digit1' }))).toBe('Shift+1')
    expect(chord(key('§', { shiftKey: true, code: 'Digit3' }))).toBe('Shift+3')
    expect(chord(key('1', { code: 'Digit1' }))).toBe('1')
  })

  it('formats chords per platform', () => {
    expect(formatChord('Mod+Shift+z', false)).toBe('Ctrl+Shift+Z')
    expect(formatChord('Mod+Shift+z', true)).toBe('⌘⇧Z')
    expect(formatChord('Escape', false)).toBe('Esc')
    expect(formatChord('ArrowLeft', false)).toBe('←')
  })
})

describe('Commands', () => {
  it('matches a held-back key whatever its command can do now, and replays it once prevented', () => {
    const commands = new Commands()
    let selected = false
    const run = vi.fn()
    commands.register({ id: 'assign', keys: ['1'], enabled: () => selected, run })
    const event = key('1')
    // A click's pick is still running: the key belongs to a command, though it can't run yet.
    expect(commands.matches(event)).toBe(true)
    expect(commands.matches(key('q'))).toBe(false)
    Object.assign(event, { defaultPrevented: true })
    selected = true
    expect(commands.handle(event)).toBe(false)
    expect(commands.handle(event, true)).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('runs the first enabled command for a chord', () => {
    const commands = new Commands()
    const disabled = vi.fn()
    const enabled = vi.fn()
    commands.register(
      { id: 'a', keys: ['1'], enabled: () => false, run: disabled },
      { id: 'b', keys: ['1'], run: enabled },
    )
    const event = key('1')
    expect(commands.handle(event)).toBe(true)
    expect(disabled).not.toHaveBeenCalled()
    expect(enabled).toHaveBeenCalledOnce()
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it('leaves the arrow keys to a focused slider', () => {
    class FakeElement {
      constructor(private readonly selector: string) {}
      closest(selector: string) { return selector === this.selector ? this : null }
    }
    vi.stubGlobal('Element', FakeElement)
    try {
      const commands = new Commands()
      const run = vi.fn()
      commands.register({ id: 'review-next', keys: ['ArrowRight'], run })
      const slider = new FakeElement('input[type="range"]')
      expect(commands.handle(key('ArrowRight', { target: slider } as never))).toBe(false)
      expect(commands.matches(key('ArrowRight', { target: slider } as never))).toBe(false)
      expect(commands.handle(key('ArrowRight', { target: new FakeElement('canvas') } as never))).toBe(true)
      expect(run).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ignores repeats, handled events, and unknown chords', () => {
    const commands = new Commands()
    const run = vi.fn()
    commands.register({ id: 'lasso', keys: ['x'], run })
    expect(commands.handle(key('x', { repeat: true }))).toBe(false)
    expect(commands.handle(key('x', { defaultPrevented: true }))).toBe(false)
    expect(commands.handle(key('x', { altKey: true }))).toBe(false)
    expect(commands.handle(key('y'))).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(commands.keys('lasso')).toEqual(['x'])
  })
})
