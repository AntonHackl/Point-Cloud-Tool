type PackedIndices = Uint32Array | { encoding: 'deltas' | 'ranges'; data: Uint8Array }
type LabelArray = Uint8Array | Uint16Array | Uint32Array
type PackedLabels = number | LabelArray | { palette: Uint32Array; codes: Uint8Array | Uint16Array }

export type PointChange = {
  count: number
  points: PackedIndices
  before: PackedLabels
  after: PackedLabels
}

function unsignedSize(value: number) {
  if (value < 0x80) return 1
  if (value < 0x4000) return 2
  if (value < 0x20_0000) return 3
  if (value < 0x1000_0000) return 4
  return 5
}

function writeUnsigned(data: Uint8Array, offset: number, value: number) {
  while (value >= 128) {
    data[offset++] = (value & 127) | 128
    value >>>= 7
  }
  data[offset++] = value
  return offset
}

function readUnsigned(data: Uint8Array, cursor: { offset: number }) {
  let byte = data[cursor.offset++]
  if (byte < 128) return byte
  let value = byte & 127
  let shift = 7
  do {
    byte = data[cursor.offset++]
    value |= (byte & 127) << shift
    shift += 7
  } while (byte >= 128)
  return value >>> 0
}

function rangeEnd(points: Uint32Array, start: number) {
  let end = start + 1
  while (end < points.length && points[end] === points[end - 1] + 1) end++
  return end
}

function packIndices(points: Uint32Array): PackedIndices {
  let deltaSize = 0
  let previous = 0
  for (const point of points) {
    deltaSize += unsignedSize(point - previous)
    previous = point
  }

  let rangeSize = 0
  previous = 0
  for (let start = 0; start < points.length;) {
    const end = rangeEnd(points, start)
    rangeSize += unsignedSize(points[start] - previous) + unsignedSize(end - start)
    previous = points[end - 1] + 1
    start = end
  }
  if (Math.min(deltaSize, rangeSize) >= points.byteLength) return points

  previous = 0
  let offset = 0
  if (rangeSize < deltaSize) {
    const data = new Uint8Array(rangeSize)
    for (let start = 0; start < points.length;) {
      const end = rangeEnd(points, start)
      offset = writeUnsigned(data, offset, points[start] - previous)
      offset = writeUnsigned(data, offset, end - start)
      previous = points[end - 1] + 1
      start = end
    }
    return { encoding: 'ranges', data }
  }
  const data = new Uint8Array(deltaSize)
  for (const point of points) {
    offset = writeUnsigned(data, offset, point - previous)
    previous = point
  }
  return { encoding: 'deltas', data }
}

function packLabels(labels: number | Uint32Array): PackedLabels {
  if (typeof labels === 'number') return labels
  const first = labels[0]
  let uniform = true
  let max = first
  for (const label of labels) {
    uniform &&= label === first
    if (label > max) max = label
  }
  if (uniform) return first
  if (max <= 255) return new Uint8Array(labels)

  const directWidth = max <= 65_535 ? 2 : 4
  const direct = () => directWidth === 2 ? new Uint16Array(labels) : labels
  const codeByLabel = new Map<number, number>()
  for (const label of labels) {
    if (!codeByLabel.has(label)) codeByLabel.set(label, codeByLabel.size)
    const codeWidth = codeByLabel.size <= 256 ? 1 : 2
    if (codeByLabel.size > 65_536 || codeWidth * labels.length + 4 * codeByLabel.size >= directWidth * labels.length) {
      return direct()
    }
  }
  const codes = codeByLabel.size <= 256 ? new Uint8Array(labels.length) : new Uint16Array(labels.length)
  for (let i = 0; i < labels.length; i++) codes[i] = codeByLabel.get(labels[i])!
  return { palette: Uint32Array.from(codeByLabel.keys()), codes }
}

// Points are unique and sorted in record order. Nonuniform labels use that same order.
export function packPointChange(points: Uint32Array, before: number | Uint32Array, after: number | Uint32Array): PointChange {
  return { count: points.length, points: packIndices(points), before: packLabels(before), after: packLabels(after) }
}

export function applyPointChange(groups: Uint32Array, change: PointChange, direction: 'before' | 'after') {
  const { points } = change
  const labels = change[direction]
  const uniform = typeof labels === 'number' ? labels : undefined
  const palette = typeof labels !== 'number' && 'palette' in labels ? labels.palette : undefined
  const values = typeof labels === 'number' ? undefined : 'codes' in labels ? labels.codes : labels
  const valueAt = (i: number) => {
    if (uniform !== undefined) return uniform
    const value = values![i]
    return palette ? palette[value] : value
  }

  if (points instanceof Uint32Array) {
    for (let i = 0; i < points.length; i++) groups[points[i]] = valueAt(i)
    return
  }
  const { data } = points
  const cursor = { offset: 0 }
  let point = 0
  if (points.encoding === 'deltas') {
    for (let i = 0; i < change.count; i++) {
      point += readUnsigned(data, cursor)
      groups[point] = valueAt(i)
    }
    return
  }

  let i = 0
  while (cursor.offset < data.length) {
    point += readUnsigned(data, cursor)
    const end = point + readUnsigned(data, cursor)
    if (uniform !== undefined) {
      if (end - point >= 32) {
        groups.fill(uniform, point, end)
        point = end
      } else {
        while (point < end) groups[point++] = uniform
      }
    } else if (palette) {
      while (point < end) groups[point++] = palette[values![i++]]
    } else {
      while (point < end) groups[point++] = values![i++]
    }
  }
}

/** Calls `visit` with each point of a change, in increasing order, and its label before or after. */
export function forEachPoint(change: PointChange, direction: 'before' | 'after', visit: (point: number, label: number) => void) {
  const { points } = change
  const labels = change[direction]
  const uniform = typeof labels === 'number' ? labels : undefined
  const palette = typeof labels !== 'number' && 'palette' in labels ? labels.palette : undefined
  const values = typeof labels === 'number' ? undefined : 'codes' in labels ? labels.codes : labels
  const valueAt = (i: number) => {
    if (uniform !== undefined) return uniform
    const value = values![i]
    return palette ? palette[value] : value
  }
  if (points instanceof Uint32Array) {
    for (let i = 0; i < points.length; i++) visit(points[i], valueAt(i))
    return
  }
  const { data } = points
  const cursor = { offset: 0 }
  let point = 0
  let i = 0
  if (points.encoding === 'deltas') {
    for (; i < change.count; i++) {
      point += readUnsigned(data, cursor)
      visit(point, valueAt(i))
    }
    return
  }
  while (cursor.offset < data.length) {
    point += readUnsigned(data, cursor)
    const end = point + readUnsigned(data, cursor)
    while (point < end) visit(point++, valueAt(i++))
  }
}
