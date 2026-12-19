import { describe, expect, it } from 'vitest'
import type { Command } from './commands'
import { shortcutRows } from './shortcuts'

const run = () => {}

describe('shortcutRows', () => {
  it('lists commands with keys in registry order, with their help in place of the label', () => {
    const commands: Command[] = [
      { id: 'lasso', keys: ['x'], label: 'Lasso tool on / off', run },
      { id: 'redo', keys: ['Mod+y', 'Mod+Shift+z'], label: 'Redo', run },
      { id: 'export', keys: [], label: 'Export LAZ', run },
      { id: 'corner', keys: ['Backspace'], run },
      { id: 'back', keys: ['Escape'], help: { text: 'Step back' }, run },
      { id: 'class-1', keys: ['1'], label: 'Class 1', help: { keys: '1 – 9, 0', text: 'Assign that class' }, run },
      { id: 'class-2', keys: ['2'], label: 'Class 2', help: false, run },
    ]
    expect(shortcutRows(commands, false)).toEqual([
      { keys: 'X', text: 'Lasso tool on / off' },
      { keys: 'Ctrl+Y / Ctrl+Shift+Z', text: 'Redo' },
      { keys: 'Esc', text: 'Step back' },
      { keys: '1 – 9, 0', text: 'Assign that class' },
    ])
  })
})
