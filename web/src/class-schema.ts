/**
 * Class lists give the labels of a semantic field a name, a color, and an optional
 * number key. They are stored per field name in the project file, so one list
 * works for every plot that uses the same field.
 */
export type Rgb = [number, number, number]
export type ClassDefinition = { value: string; name: string; color: Rgb; key?: string }
export type ClassLists = Record<string, ClassDefinition[]>
/** A class as shown in the viewer. `present` is false for listed values missing from this plot. */
export type ResolvedClass = ClassDefinition & { present: boolean }

export const CLASS_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']
const MAX_CLASSES = 256
const MAX_NAME = 64
const MAX_VALUE = 32

const lasClassNames = [
  'Never classified', 'Unclassified', 'Ground', 'Low vegetation', 'Medium vegetation',
  'High vegetation', 'Building', 'Low point', 'Model key point', 'Water', 'Rail',
  'Road surface', 'Overlap', 'Wire guard', 'Wire conductor', 'Transmission tower',
  'Wire structure connector', 'Bridge deck', 'High noise',
]

/** Class names known for a field, such as those from a dataset's manifest, by label. */
export type ClassNames = { [label in string]?: string }

export function defaultClassName(fieldName: string, value: string, names?: ClassNames) {
  const known = names?.[value]
  if (known) return known
  const standard = fieldName.toLowerCase() === 'classification' && /^\d+$/.test(value)
    ? lasClassNames[Number(value)] : undefined
  return standard ?? 'Class ' + value
}

export function compareValues(a: string, b: string) {
  return a.localeCompare(b, undefined, { numeric: true })
}

/**
 * Combines the labels found in the plot with a saved class list. Without a saved
 * list, classes get default names, the plot's colors, and keys 1–9, 0 in order.
 */
export function resolveClasses(
  fieldName: string, labels: readonly { label: string; color: Rgb }[], saved?: readonly ClassDefinition[], names?: ClassNames,
): ResolvedClass[] {
  const sorted = [...labels].sort((a, b) => compareValues(a.label, b.label))
  if (!saved) {
    return sorted.map(({ label, color }, index) => ({
      value: label, name: defaultClassName(fieldName, label, names), color: [...color], key: CLASS_KEYS[index], present: true,
    }))
  }
  const byValue = new Map(saved.map(entry => [entry.value, entry]))
  const present = new Set(sorted.map(entry => entry.label))
  const classes: ResolvedClass[] = sorted.map(({ label, color }) => {
    const entry = byValue.get(label)
    return entry ? { ...entry, color: [...entry.color], present: true }
      : { value: label, name: defaultClassName(fieldName, label, names), color: [...color], present: true }
  })
  for (const entry of saved) {
    if (!present.has(entry.value)) classes.push({ ...entry, color: [...entry.color], present: false })
  }
  return classes.sort((a, b) => compareValues(a.value, b.value))
}

/** Strips viewer-only data and empty keys before saving. */
export function toDefinitions(classes: readonly (ClassDefinition & { present?: boolean })[]): ClassDefinition[] {
  return classes.map(({ value, name, color, key }) => ({
    value, name: name.trim(), color: [...color], ...(key ? { key } : {}),
  }))
}

/** Returns an error message, or undefined when the list is valid. Mirrors the server's checks. */
export function validateClasses(classes: readonly ClassDefinition[]) {
  if (!classes.length) return 'The class list is empty.'
  if (classes.length > MAX_CLASSES) return 'A class list can have at most ' + MAX_CLASSES + ' classes.'
  const values = new Set<string>()
  const keys = new Map<string, string>()
  for (const { value, name, color, key } of classes) {
    const trimmed = name.trim()
    if (!value || value.length > MAX_VALUE) return 'Class values must have 1–' + MAX_VALUE + ' characters.'
    if (!trimmed) return 'Class ' + value + ' needs a name.'
    if ([...trimmed].length > MAX_NAME) return 'Class names can have at most ' + MAX_NAME + ' characters.'
    if (values.has(value)) return 'Class value ' + value + ' appears twice.'
    values.add(value)
    if (color.length !== 3 || color.some(channel => !Number.isInteger(channel) || channel < 0 || channel > 255)) {
      return 'Class ' + value + ' has an invalid color.'
    }
    if (key !== undefined) {
      if (!CLASS_KEYS.includes(key)) return 'Class keys must be digits.'
      const other = keys.get(key)
      if (other) return 'Key ' + key + ' is used by both ' + other + ' and ' + trimmed + '.'
      keys.set(key, trimmed)
    }
  }
}

export function hexColor([red, green, blue]: Rgb) {
  return '#' + [red, green, blue].map(channel => channel.toString(16).padStart(2, '0')).join('')
}

export function parseHexColor(value: string): Rgb | undefined {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value)
  return match ? [1, 2, 3].map(index => parseInt(match[index], 16)) as Rgb : undefined
}

/** Serializes class lists for sharing between projects. */
export function classFile(classes: ClassLists) {
  return JSON.stringify({ version: 1, classes }, null, 2)
}

/** Reads a class list file or a project.json. Throws with a message for the user. */
export function parseClassFile(text: string): ClassLists {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw Error('The file is not valid JSON.')
  }
  const lists = (data as { classes?: unknown })?.classes
  if (!lists || typeof lists !== 'object' || Array.isArray(lists)) throw Error('The file contains no class lists.')
  const result: ClassLists = {}
  for (const [field, entries] of Object.entries(lists)) {
    if (!Array.isArray(entries)) throw Error('The class list for ' + field + ' is invalid.')
    const classes = entries.map(entry => {
      const { value, name, color, key } = entry ?? {}
      if (typeof value !== 'string' || typeof name !== 'string' || !Array.isArray(color)
        || (key !== undefined && typeof key !== 'string')) {
        throw Error('The class list for ' + field + ' is invalid.')
      }
      return { value, name, color: color as Rgb, ...(key ? { key } : {}) }
    })
    const error = validateClasses(classes)
    if (error) throw Error(field + ': ' + error)
    result[field] = toDefinitions(classes)
  }
  return result
}
