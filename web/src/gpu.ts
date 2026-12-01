/**
 * Which GPU the browser renders with. Laptops with two GPUs often run the browser
 * on the integrated one, and without hardware acceleration the browser draws on
 * the CPU, which is far too slow for millions of points.
 */
export type GpuKind = 'discrete' | 'integrated' | 'software' | 'unknown'
export type GpuInfo = { name: string; kind: GpuKind }

/** The renderer string the browser reports, unmasked where the browser allows it. */
export function rendererName(gl: WebGLRenderingContext | WebGL2RenderingContext) {
  const debug = gl.getExtension('WEBGL_debug_renderer_info')
  const name = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
  return typeof name === 'string' ? name : ''
}

/**
 * Shortens Chrome's ANGLE strings, such as
 * `ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Laptop GPU (0x00002560) Direct3D11 vs_5_0 ps_5_0, D3D11)`,
 * to the adapter name.
 */
export function shortGpuName(name: string) {
  // Firefox reports a common model of the same family and adds ", or similar".
  const similar = /,\s*or similar$/i.test(name.trim())
  const trimmed = name.trim().replace(/,\s*or similar$/i, '')
  const angle = /^ANGLE \((?:[^,]*), (.*)\)$/.exec(trimmed)
  const adapter = (angle ? angle[1].replace(/,[^,]*$/, '') : trimmed)
    .replace(/\s*\(0x[0-9a-f]+\)/gi, '')
    .replace(/\s+(?:Direct3D|OpenGL|Vulkan|Metal).*$/i, '')
    .trim() || trimmed
  return similar ? adapter + ' or similar' : adapter
}

export function classifyGpu(name: string): GpuKind {
  if (/swiftshader|llvmpipe|softpipe|basic render|software|warp/i.test(name)) return 'software'
  if (/geforce|quadro|nvidia|rtx|radeon\s*(?:rx|pro|r9|r7)|firepro|intel.*\barc\b/i.test(name)) return 'discrete'
  if (/intel|radeon(?:\(tm\))?\s*(?:graphics|vega)|apple|mali|adreno/i.test(name)) return 'integrated'
  return 'unknown'
}

export function describeGpu(gl: WebGLRenderingContext | WebGL2RenderingContext): GpuInfo {
  const raw = rendererName(gl)
  return { name: raw ? shortGpuName(raw) : 'Unknown GPU', kind: raw ? classifyGpu(raw) : 'unknown' }
}
