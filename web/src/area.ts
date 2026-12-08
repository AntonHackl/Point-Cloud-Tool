/**
 * The area: the points the viewer works on while the rest of the plot is context.
 * The server stores it as ranges, pairs of little-endian `u32` (first point,
 * number of points) that increase and don't touch; see docs/api.md.
 */

/** Encodes sorted, distinct point indices as ranges. */
export function encodeRanges(points: Uint32Array) {
  const pairs: number[] = []
  for (let i = 0; i < points.length;) {
    const start = points[i]
    let end = i + 1
    while (end < points.length && points[end] === start + (end - i)) end++
    pairs.push(start, end - i)
    i = end
  }
  return new Uint8Array(new Uint32Array(pairs).buffer)
}

/** Decodes ranges into sorted point indices. Throws if they don't fit a plot of `pointCount` points. */
export function decodeRanges(bytes: ArrayBuffer, pointCount: number) {
  if (bytes.byteLength % 8) throw Error('The area must be pairs of u32.')
  const view = new DataView(bytes)
  let total = 0
  let end = -1
  for (let offset = 0; offset < bytes.byteLength; offset += 8) {
    const start = view.getUint32(offset, true)
    const count = view.getUint32(offset + 4, true)
    if (!count || start <= end || start + count > pointCount) throw Error('The area does not fit this plot.')
    end = start + count
    total += count
  }
  const points = new Uint32Array(total)
  let next = 0
  for (let offset = 0; offset < bytes.byteLength; offset += 8) {
    const start = view.getUint32(offset, true)
    const count = view.getUint32(offset + 4, true)
    for (let point = start; point < start + count; point++) points[next++] = point
  }
  return points
}
