import { describe, expect, it } from 'vitest'
import { instanceClasses, orphansPerGroup, touchingOrphans } from './orphans'

describe('instanceClasses', () => {
  it('takes the classes most of whose points belong to an instance', () => {
    // Class group 1 (ground): 300 points, none in an instance. Class group 2 (stem): 300
    // points, 280 in instance group 1, 20 unassigned (group 0). Class group 3: 50 points, all
    // in an instance, too few to judge.
    const classes: number[] = []
    const instances: number[] = []
    for (let point = 0; point < 300; point++) { classes.push(1); instances.push(0) }
    for (let point = 0; point < 300; point++) { classes.push(2); instances.push(point < 280 ? 1 : 0) }
    for (let point = 0; point < 50; point++) { classes.push(3); instances.push(2) }
    const unassigned = Uint8Array.of(1, 0, 0)
    expect([...instanceClasses(classes, instances, unassigned)]).toEqual([0, 0, 1, 0])
  })

  it('counts groups past the flags as unassigned', () => {
    const classes = new Array(200).fill(1)
    const instances = new Array(200).fill(5)
    expect([...instanceClasses(classes, instances, Uint8Array.of(1, 0))]).toEqual([0, 0])
  })
})

describe('orphansPerGroup', () => {
  it('gives each part of the orphans to the instance that touches it most', () => {
    const xyz: number[] = []
    const groups: number[] = []
    const orphan: number[] = []
    const add = (x: number, y: number, z: number, group: number, isOrphan = false) => {
      xyz.push(x, y, z)
      groups.push(group)
      orphan.push(isOrphan ? 1 : 0)
    }
    // Two stems 3 m apart (groups 1 and 2); a section of stem 1 with no instance (group 0);
    // a lump of orphans 10 m away from both.
    for (let z = 0; z <= 2; z += 0.1) add(0, 0, z, 1)
    for (let z = 2.1; z <= 3; z += 0.1) add(0, 0, z, 0, true)
    for (let z = 3.1; z <= 5; z += 0.1) add(0, 0, z, 1)
    for (let z = 0; z <= 5; z += 0.1) add(3, 0, z, 2)
    for (let x = 10; x <= 10.3; x += 0.1) add(x, 10, 1, 0, true)
    const unassigned = Uint8Array.of(1, 0, 0)
    const found = orphansPerGroup(new Float32Array(xyz), groups, Uint8Array.from(orphan), unassigned, 0.5)
    expect(found).toEqual([{ group: 1, points: 9, parts: 1 }])
  })

  it('gives a stem section to the instance that continues it, not to a stem that touches it more', () => {
    const xyz: number[] = []
    const groups: number[] = []
    const orphan: number[] = []
    const add = (x: number, y: number, z: number, group: number, isOrphan = false) => {
      xyz.push(x, y, z)
      groups.push(group)
      orphan.push(isOrphan ? 1 : 0)
    }
    // Stem 1 at x = 0, its section from 1 to 3 m with no instance. Stem 2, 0.4 m away and
    // denser, touches the section more.
    for (let z = 0; z <= 5; z += 0.05) {
      const section = z > 0.95 && z < 3.05
      add(0, 0, z, section ? 0 : 1, section)
      for (let ring = 0; ring < 4; ring++) add(0.4 + ring * 0.03, 0, z, 2)
    }
    const unassigned = Uint8Array.of(1, 0, 0)
    const found = orphansPerGroup(new Float32Array(xyz), groups, Uint8Array.from(orphan), unassigned, 0.5)
    expect(found).toEqual([{ group: 1, points: 43, parts: 1 }])
  })

  it('finds nothing without orphans', () => {
    expect(orphansPerGroup(new Float32Array([0, 0, 0]), [1], Uint8Array.of(0), Uint8Array.of(1, 0), 0.5)).toEqual([])
  })
})

describe('touchingOrphans', () => {
  it('takes the orphans connected to the instance, directly or through other orphans', () => {
    const xyz: number[] = []
    // The instance: a stem from 0 to 3 m.
    for (let z = 0; z <= 3; z += 0.1) xyz.push(0, 0, z)
    const instanceCount = xyz.length / 3
    // Orphans: the stem's next metre, which touches it, and a lump 5 m away, which doesn't.
    for (let z = 3.1; z <= 4; z += 0.1) xyz.push(0, 0, z)
    const touching = xyz.length / 3 - instanceCount
    for (let x = 5; x <= 5.5; x += 0.1) xyz.push(x, 0, 1)
    const found = touchingOrphans(new Float32Array(xyz), instanceCount, 0.5)
    expect([...found]).toEqual(Array.from({ length: touching }, (_, index) => index))
  })

  it('finds nothing without orphans or without the instance', () => {
    expect(touchingOrphans(new Float32Array([0, 0, 0, 0, 0, 0.1]), 2, 0.5).length).toBe(0)
    expect(touchingOrphans(new Float32Array([0, 0, 0, 0, 0, 0.1]), 0, 0.5).length).toBe(0)
  })
})
