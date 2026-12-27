import type { CheckOptions, PackageMeta, ResolvedDepChange } from '../src/types'
import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'
import c from 'ansis'
import { afterEach, expect, it, vi } from 'vitest'
import { promptInteractive } from '../src/commands/check/interactive'
import { renderChanges } from '../src/commands/check/render'
import { updateTargetVersion } from '../src/registries/npm/registry'
import { FIG_CHECK, FIG_POINTER, FIG_UNCHECK } from '../src/render'

afterEach(() => {
  vi.restoreAllMocks()
})

it.each([true, false])('highlights only the focused dependency, independently of check state (group: %s)', (group) => {
  const resolved = ['first', 'second'].map(name => ({
    name,
    source: 'dependencies',
    currentVersion: '1.0.0',
    targetVersion: '1.1.0',
    diff: 'minor',
    update: true,
  } as ResolvedDepChange))
  const pkg = { name: 'example', resolved } as PackageMeta
  const { lines } = renderChanges(pkg, { group, timediff: false }, {
    isSelected: dep => dep === resolved[1],
    isChecked: dep => dep === resolved[0],
  })

  const checked = lines.find(line => line.includes('first'))!
  const focused = lines.find(line => line.includes('second'))!
  expect(checked).toContain(FIG_CHECK)
  expect(checked).not.toContain(c.inverse.open)
  expect(focused).toContain(c.inverse.open + FIG_POINTER + FIG_UNCHECK)
  expect(focused.endsWith(c.inverse.close)).toBe(true)
  expect(stripVTControlCharacters(focused).indexOf('1.0.0')).toBe(stripVTControlCharacters(checked).indexOf('1.0.0'))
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
