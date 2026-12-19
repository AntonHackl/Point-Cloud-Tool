import { describe, expect, it } from 'vitest'
import type { PlotEntry } from './api-types/PlotEntry'
import { ago, formatPoints, groupTree, listLines, matches, recentEntries, statusText, type PlotLine } from './plot-browser'

const entry = (name: string, groups: string[], workspace?: Partial<PlotEntry['workspace'] & object>, description?: string): PlotEntry => ({
  key: groups.join('/') + '/' + name, library: groups[0] !== 'Uploaded', name, groups, collection: groups.join(' / '),
  description: description ?? null, pointCount: 1000, hasRgb: false, instances: true, sameAs: null, tutorial: false,
  workspace: workspace ? { id: workspace.id ?? name, edited: workspace.edited ?? false, updatedAt: workspace.updatedAt ?? 0 } : null,
})

/** A line as text: "# heading", "+ group" (folded), "- group" (open), or the plot name, indented by depth. */
const text = (line: PlotLine) => line.kind === 'heading' ? '# ' + line.title
  : line.kind === 'group' ? ' '.repeat(line.group.depth) + (line.open ? '- ' : '+ ') + line.group.name + ' (' + line.group.count + ')'
    : ' '.repeat(line.depth) + line.entry.name

const entries = [
  entry('plot_2', ['for-instance', 'CULS']),
  entry('dev_plot', ['for-instance', 'NIBIO'], { id: 'same', updatedAt: 9, edited: true }),
  entry('plot_22', ['for-instance', 'NIBIO'], { id: 'same', updatedAt: 9, edited: true }),
  entry('p1', ['LAUTx'], undefined, 'forest · CC BY 4.0'),
  entry('p2', ['LAUTx'], { updatedAt: 5 }),
  entry('upload', ['Uploaded'], { updatedAt: 1 }),
]

describe('groupTree', () => {
  it('nests collections by their groups, counting plots below each', () => {
    const tree = groupTree(entries)
    expect(tree.map(group => [group.name, group.count])).toEqual([['for-instance', 3], ['LAUTx', 2], ['Uploaded', 1]])
    expect(tree[0].groups.map(group => [group.name, group.depth, group.entries.length])).toEqual([['CULS', 1, 1], ['NIBIO', 1, 2]])
    expect(tree[1].description).toBe('forest · CC BY 4.0')
  })
})

describe('listLines', () => {
  it('starts with every group folded, after the recent plots once per workspace', () => {
    expect(listLines(entries, new Set()).map(text)).toEqual([
      '# Recent', 'dev_plot', 'p2', 'upload', '# All plots', '+ for-instance (3)', '+ LAUTx (2)', '+ Uploaded (1)',
    ])
    expect(recentEntries(entries).map(entry => entry.name)).toEqual(['dev_plot', 'p2', 'upload'])
  })

  it('shows the subgroups and plots of open groups only', () => {
    const open = new Set(['for-instance', 'for-instance\u001fNIBIO'])
    expect(listLines(entries.slice(0, 3), open).map(text)).toEqual([
      '# Recent', 'dev_plot', '# All plots', '- for-instance (3)', ' + CULS (1)', ' - NIBIO (2)', '  dev_plot', '  plot_22',
    ])
  })

  it('lists every match flat while searching, every word anywhere', () => {
    expect(listLines(entries, new Set(), 'nibio 22').map(text)).toEqual(['plot_22'])
    expect(listLines(entries, new Set(), 'nibio plot')).toHaveLength(2)
    expect(listLines(entries, new Set(), 'zzz')).toEqual([])
    expect(matches(entries[3], '  LAU  p1 ')).toBe(true)
  })
})

describe('formatting', () => {
  it('shortens point counts', () => {
    expect([950, 820_400, 3_253_665, 54_600_000].map(formatPoints)).toEqual(['950', '820k', '3.3M', '55M'])
  })

  it('says how long ago a workspace changed', () => {
    const now = Date.UTC(2026, 11, 4, 12)
    expect(ago(now - 20_000, now)).toBe('just now')
    expect(ago(now - 5 * 60_000, now)).toBe('5 min ago')
    expect(ago(now - 3 * 3_600_000, now)).toBe('3 h ago')
    expect(ago(now - 24 * 3_600_000, now)).toBe('1 day ago')
    expect(statusText(entry('a', ['X'], { edited: true, updatedAt: now - 2 * 3_600_000 }), now)).toBe('edited 2 h ago')
    expect(statusText(entry('a', ['X']), now)).toBe('')
  })
})
