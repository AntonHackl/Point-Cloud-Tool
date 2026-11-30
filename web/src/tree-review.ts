export type ReviewProgress = { reviewed: Set<string>; current?: string }
export type SavedReview = { reviewed: string[]; current?: string }
export type ReviewDocument = { version: 1; fields: Record<number, SavedReview>; activeField?: number }
export type ReviewTree = { group: number; label: string; pointCount: number }

function storageKey(fingerprint: string, field: number) {
  return 'point-cloud-review:v1:' + fingerprint + ':' + field
}

export function loadReview(fingerprint: string, field: number): ReviewProgress | undefined {
  try {
    const data = localStorage.getItem(storageKey(fingerprint, field))
    if (!data) return
    const saved = JSON.parse(data)
    if (!Array.isArray(saved?.reviewed) || !saved.reviewed.every((label: unknown) => typeof label === 'string')) return
    return { reviewed: new Set(saved.reviewed), current: typeof saved.current === 'string' ? saved.current : undefined }
  } catch {
    return undefined
  }
}

export function saveReview(fingerprint: string, field: number, progress: ReviewProgress) {
  try {
    localStorage.setItem(storageKey(fingerprint, field), JSON.stringify({
      reviewed: [...progress.reviewed], current: progress.current,
    }))
    return true
  } catch {
    return false
  }
}

export function compareTreeIds(left: ReviewTree, right: ReviewTree) {
  if (/^-?\d+$/.test(left.label) && /^-?\d+$/.test(right.label)) {
    const a = BigInt(left.label)
    const b = BigInt(right.label)
    return a === b ? 0 : a < b ? -1 : 1
  }
  return left.label.localeCompare(right.label, undefined, { numeric: true })
}
