import { describe, expect, it } from 'vitest'
import { classifyGpu, shortGpuName } from './gpu'

const cases: [string, string, ReturnType<typeof classifyGpu>][] = [
  ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Laptop GPU (0x00002560) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'NVIDIA GeForce RTX 3060 Laptop GPU', 'discrete'],
  ['ANGLE (Intel, Intel(R) UHD Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Intel(R) UHD Graphics', 'integrated'],
  ['ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics (0x000056A0) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Intel(R) Arc(TM) A770 Graphics', 'discrete'],
  ['ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'AMD Radeon(TM) Graphics', 'integrated'],
  ['ANGLE (AMD, AMD Radeon RX 6700 XT (0x000073DF) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'AMD Radeon RX 6700 XT', 'discrete'],
  ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'Vulkan 1.3.0 (SwiftShader Device (Subzero))', 'software'],
  ['ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Microsoft Basic Render Driver', 'software'],
  ['Mesa Intel(R) UHD Graphics 620 (KBL GT2)', 'Mesa Intel(R) UHD Graphics 620 (KBL GT2)', 'integrated'],
  ['llvmpipe (LLVM 15.0.7, 256 bits)', 'llvmpipe (LLVM 15.0.7, 256 bits)', 'software'],
  ['Apple M2', 'Apple M2', 'integrated'],
  ['WebKit WebGL', 'WebKit WebGL', 'unknown'],
  ['ANGLE (NVIDIA, NVIDIA GeForce GTX 980 Direct3D11 vs_5_0 ps_5_0), or similar', 'NVIDIA GeForce GTX 980 or similar', 'discrete'],
  ['ANGLE (Intel, Intel(R) HD Graphics 400 Direct3D11 vs_5_0 ps_5_0), or similar', 'Intel(R) HD Graphics 400 or similar', 'integrated'],
]

describe('GPU detection', () => {
  it.each(cases)('reads %s', (raw, name, kind) => {
    expect(shortGpuName(raw)).toBe(name)
    expect(classifyGpu(raw)).toBe(kind)
  })
})
