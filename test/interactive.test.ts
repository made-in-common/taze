import type { CheckOptions, PackageMeta, ResolvedDepChange } from '../src/types'
import process from 'node:process'
import { afterEach, expect, it, vi } from 'vitest'
import { promptInteractive } from '../src/commands/check/interactive'
import { updateTargetVersion } from '../src/registries/npm/registry'

afterEach(() => {
  vi.restoreAllMocks()
})

it('keeps the in-range target of a provenance downgrade, unchecked', async () => {
  const dep = {
    name: 'trusted-publisher-package',
    currentVersion: '^1.0.0',
    source: 'dependencies',
    update: false,
    targetVersion: '^1.0.0',
    diff: null,
    provenanceDowngraded: false,
    latestVersionAvailable: '2.0.0',
    pkgData: {
      tags: { latest: '2.0.0' },
      versions: ['1.0.0', '1.1.0', '2.0.0'],
      provenance: { '1.0.0': 'trustedPublisher', '2.0.0': 'trustedPublisher' },
    },
  } as ResolvedDepChange
  updateTargetVersion(dep, '1.1.0')
  expect(dep.provenanceDowngraded).toBe(true)

  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const pkg = {
    resolved: [dep],
  } as unknown as PackageMeta
  const result = promptInteractive([pkg], { timediff: false } as CheckOptions)
  process.stdin.emit('keypress', '', { name: 'return' })
  await result

  expect(dep.targetVersion).toBe('^1.1.0')
  expect(dep.provenanceDowngraded).toBe(true)
  expect(dep.update).toBe(false)
})

it('keeps the target when the version list is empty', async () => {
  const dep = {
    name: 'actions/checkout',
    currentVersion: 'v4',
    source: 'github-actions',
    packageType: 'github-actions',
    update: true,
    targetVersion: 'v5',
    diff: 'major',
    provenanceDowngraded: false,
    pkgData: {
      tags: { latest: 'v5' },
      versions: ['v4', 'v5'],
    },
  } as ResolvedDepChange

  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const pkg = {
    resolved: [dep],
  } as unknown as PackageMeta
  const result = promptInteractive([pkg], { timediff: false } as CheckOptions)
  process.stdin.emit('keypress', '', { name: 'right' })
  process.stdin.emit('keypress', '', { name: 'return' })
  process.stdin.emit('keypress', '', { name: 'return' })
  await result

  expect(dep.targetVersion).toBe('v5')
  expect(dep.update).toBe(true)
})
