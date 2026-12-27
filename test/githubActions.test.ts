import type { Document } from 'yaml'
import type { CheckOptions, GitHubActionMeta, GitHubActionStyle } from '../src/types'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseDocument } from 'yaml'
import { CheckPackages, writePackage } from '../src'
import { fetchCommitDate } from '../src/utils/github'

// capture writes instead of touching the fixture on disk
let output: string | undefined
let writtenPath: string | undefined
let writeError: Error | undefined

vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>()
  return {
    ...actual,
    default: actual,
    writeFile(path: string, data: string) {
      if (writeError)
        return Promise.reject(writeError)
      writtenPath = path
      output = data
      return Promise.resolve()
    },
  }
})

const SHA: Record<string, Record<string, string>> = {
  'actions/checkout': {
    'v3': 'c0ffee00000000000000000000000000000000v3',
    'v3.5.0': 'c0ffee00000000000000000000000000000350v0',
    'v3.6.0': 'c0ffee00000000000000000000000000000360v0',
    'v4': 'c0ffee00000000000000000000000000000000v4',
    'v4.0.0': 'c0ffee00000000000000000000000000000400v0',
    'v4.1.0': 'c0ffee00000000000000000000000000000410v0',
    'v4.1.1': 'c0ffee00000000000000000000000000000411v0',
  },
  'actions/setup-node': {
    'v4': 'dead00000000000000000000000000000000000n4',
    'v4.0.0': 'dead0000000000000000000000000000000400n0',
    'v4.1.0': 'dead0000000000000000000000000000000410n0',
  },
  'actions/cache': {
    'v3': 'aaaa00000000000000000000000000000000000c3',
    'v3.3.1': 'aaaa0000000000000000000000000000000331c0',
    'v3.3.2': 'aaaa0000000000000000000000000000000332c0',
    'v4': 'aaaa00000000000000000000000000000000000c4',
    'v4.0.0': 'aaaa0000000000000000000000000000000400c0',
  },
  'org/repo': {
    'v1': '1111000000000000000000000000000000000v01',
    'v1.0.0': '1111000000000000000000000000000000100v0',
    'v2': '2222000000000000000000000000000000000v02',
    'v2.0.0': '2222000000000000000000000000000000200v0',
  },
}

vi.mock('../src/utils/github.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/utils/github')>()
  return {
    ...actual,
    fetchActionTags: vi.fn((repo: string) => Promise.resolve({
      versions: Object.keys(SHA[repo] ?? {}),
      shaMap: SHA[repo] ?? {},
    })),
    fetchCommitDate: vi.fn(() => Promise.resolve('2020-01-01T00:00:00Z')),
  }
})

const baseOptions: CheckOptions = {
  cwd: `${process.cwd()}/test/fixtures/github-actions`,
  loglevel: 'silent',
  write: false,
}

beforeEach(() => {
  output = undefined
  writtenPath = undefined
  writeError = undefined
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('github actions loading & resolving', () => {
  it('discovers the workflow file and parses eligible uses refs', async () => {
    const { packages } = await CheckPackages({ ...baseOptions, mode: 'major' })
    const pkg = packages.find(p => p.type === 'github-action')!

    expect(pkg).toBeTruthy()
    expect(pkg.relative).toBe('.github/workflows/ci.yml')

    const names = pkg.deps.map(d => d.name).sort()
    // local (./), docker:// refs are skipped; reusable workflow call is included
    expect(names).toEqual([
      'actions/cache',
      'actions/checkout',
      'actions/setup-node',
      'org/repo',
    ])
  })

  it('resolves updates honoring granularity and mode (major)', async () => {
    const { packages } = await CheckPackages({ ...baseOptions, mode: 'major' })
    const pkg = packages.find(p => p.type === 'github-action')!
    const byName = Object.fromEntries(pkg.resolved.map(r => [r.name, r]))

    expect(byName['actions/checkout']).toMatchObject({
      currentVersion: 'v3',
      targetVersion: 'v4',
      update: true,
      diff: 'major',
    })
    expect(byName['actions/setup-node']).toMatchObject({
      currentVersion: 'v4.0.0',
      targetVersion: 'v4.1.0',
      update: true,
      diff: 'minor',
    })
    expect(byName['actions/cache']).toMatchObject({
      currentVersion: 'v3.3.1',
      targetVersion: 'v4.0.0',
      update: true,
      diff: 'major',
    })
    expect(byName['org/repo']).toMatchObject({
      currentVersion: 'v1',
      targetVersion: 'v2',
      update: true,
      diff: 'major',
    })
  })

  it('does not bump a floating major tag in default mode', async () => {
    const { packages } = await CheckPackages({ ...baseOptions, mode: 'default' })
    const pkg = packages.find(p => p.type === 'github-action')!
    const checkout = pkg.resolved.find(r => r.name === 'actions/checkout')!
    // `@v3` already floats within the v3 line
    expect(checkout.update).toBe(false)
  })

  it('honors --exclude by owner/repo', async () => {
    const { packages } = await CheckPackages({
      ...baseOptions,
      mode: 'major',
      exclude: ['actions/checkout'],
    })
    const pkg = packages.find(p => p.type === 'github-action')!
    const checkout = pkg.resolved.find(r => r.name === 'actions/checkout')!
    expect(checkout.update).toBe(false)
  })

  it('can be disabled via githubActions: false', async () => {
    const { packages } = await CheckPackages({ ...baseOptions, mode: 'major', githubActions: false })
    expect(packages.find(p => p.type === 'github-action')).toBeUndefined()
  })

  it('pins an up-to-date tag to its sha when style: sha (no version bump)', async () => {
    const { packages } = await CheckPackages({
      ...baseOptions,
      mode: 'default',
      githubActions: { style: 'sha' },
    })
    const pkg = packages.find(p => p.type === 'github-action')!
    const byName = Object.fromEntries(pkg.resolved.map(r => [r.name, r]))

    // `@v3` and `@v1` already float within their line: no version bump, but sha-pinned anyway
    expect(byName['actions/checkout']).toMatchObject({
      currentVersion: 'v3',
      targetVersion: 'v3',
      update: true,
      diff: 'pin',
    })
    expect(byName['actions/checkout'].githubAction?.targetSha).toBe(SHA['actions/checkout'].v3)
    expect(byName['org/repo']).toMatchObject({
      currentVersion: 'v1',
      targetVersion: 'v1',
      update: true,
      diff: 'pin',
    })
  })

  it('leaves up-to-date tags untouched in auto/tag styles', async () => {
    for (const githubActions of [
      undefined,
      { style: 'tag' as const },
    ]) {
      const { packages } = await CheckPackages({ ...baseOptions, mode: 'default', githubActions })
      const pkg = packages.find(p => p.type === 'github-action')!
      const checkout = pkg.resolved.find(r => r.name === 'actions/checkout')!
      expect(checkout.update).toBe(false)
    }
  })

  it('applies the maturityPeriod cool-down using tag commit dates and caches commit lookups', async () => {
    // every candidate release is "brand new" -> all rejected by the cool-down
    vi.mocked(fetchCommitDate).mockResolvedValue(new Date().toISOString())

    const { packages } = await CheckPackages({ ...baseOptions, mode: 'major', maturityPeriod: 30 })
    const pkg = packages.find(p => p.type === 'github-action')!
    const checkout = pkg.resolved.find(r => r.name === 'actions/checkout')!

    expect(fetchCommitDate).toHaveBeenCalled()
    expect(checkout.update).toBe(false)

    // Re-running with the same maturityPeriod reuses cached commit dates without new API calls
    vi.mocked(fetchCommitDate).mockClear()
    const second = await CheckPackages({ ...baseOptions, mode: 'major', maturityPeriod: 30 })
    const checkoutSecond = second.packages.find(p => p.type === 'github-action')!.resolved.find(r => r.name === 'actions/checkout')!
    expect(checkoutSecond.update).toBe(false)
    expect(fetchCommitDate).not.toHaveBeenCalled()
  })
})

describe('github actions writing', () => {
  it('preserves style in auto mode: tags stay tags, sha pins stay pinned', async () => {
    await CheckPackages({ ...baseOptions, mode: 'major', write: true })

    expect(writtenPath).toContain('.github/workflows/ci.yml')
    // tag-style refs updated in place
    expect(output).toContain('uses: actions/checkout@v4')
    expect(output).toContain('uses: actions/setup-node@v4.1.0')
    expect(output).toContain('uses: org/repo/.github/workflows/release.yml@v2')
    // sha-pinned ref stays sha-pinned with a refreshed version comment
    expect(output).toContain(`uses: actions/cache@${SHA['actions/cache']['v4.0.0']} # v4.0.0`)
    // untouched refs are preserved
    expect(output).toContain('uses: ./.github/actions/local')
    expect(output).toContain('uses: docker://alpine:3.18')
  })

  it('forces sha pinning when style: sha', async () => {
    await CheckPackages({
      ...baseOptions,
      mode: 'major',
      write: true,
      githubActions: { style: 'sha' },
    })

    expect(output).toContain(`uses: actions/checkout@${SHA['actions/checkout'].v4} # v4`)
    expect(output).toContain(`uses: org/repo/.github/workflows/release.yml@${SHA['org/repo'].v2} # v2`)
  })

  it('pins up-to-date tag refs to their sha when style: sha (no version bump)', async () => {
    await CheckPackages({
      ...baseOptions,
      mode: 'default',
      write: true,
      githubActions: { style: 'sha' },
    })

    expect(output).toContain(`uses: actions/checkout@${SHA['actions/checkout'].v3} # v3`)
    expect(output).toContain(`uses: org/repo/.github/workflows/release.yml@${SHA['org/repo'].v1} # v1`)
  })

  it('forces tag style (dropping the sha) when style: tag', async () => {
    await CheckPackages({
      ...baseOptions,
      mode: 'major',
      write: true,
      githubActions: { style: 'tag' },
    })

    // the previously sha-pinned cache action becomes a plain tag ref
    expect(output).toContain('uses: actions/cache@v4.0.0')
    expect(output).not.toContain(`actions/cache@${SHA['actions/cache']['v4.0.0']}`)
  })
})

describe('github actions in-place edits', () => {
  const OLD = '1111111111111111111111111111111111111111'
  const NEW = SHA['actions/checkout'].v4

  async function check(content: string, style: GitHubActionStyle, write: boolean, file = '.github/workflows/ci.yml') {
    const cwd = mkdtempSync(join(tmpdir(), 'taze-github-actions-'))
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), content)
    const { packages } = await CheckPackages({
      ...baseOptions,
      cwd,
      mode: 'major',
      write,
      githubActions: { style },
    })
    rmSync(cwd, { recursive: true, force: true })
    return packages[0] as GitHubActionMeta
  }

  async function update(content: string, style: GitHubActionStyle = 'auto', file?: string) {
    await check(content, style, true, file)
    return output
  }

  it('leaves the rest of a workflow as written', async () => {
    const workflow = (ref: string) => `on:
  push:
    branches: [main]
  # manual runs

  workflow_dispatch:

jobs:
    build:
        steps:
        -   uses: actions/checkout@${ref}
        -   run:   echo "hello"
        -   uses: actions/checkout@${ref}`

    expect(await update(workflow('v3'))).toBe(workflow('v4'))
  })

  it('leaves the rest of a composite action as written', async () => {
    const action = (ref: string) => `runs:
  using: composite
  steps: [ {uses: actions/checkout@${ref}} ]
`
    expect(await update(action('v3'), 'auto', 'action.yml')).toBe(action('v4'))
  })

  it('keeps CRLF line endings and a BOM', async () => {
    expect(await update('\uFEFFsteps:\r\n  - uses: actions/checkout@v3\r\n  - run: a\r\n'))
      .toBe('\uFEFFsteps:\r\n  - uses: actions/checkout@v4\r\n  - run: a\r\n')
  })

  it.each([
    ['single quotes', `'actions/checkout@v3'`, `'actions/checkout@v4'`],
    ['double quotes', `"actions/checkout@v3"`, `"actions/checkout@v4"`],
    ['a plain subpath with a comma', 'actions/checkout/a,b@v3', 'actions/checkout/a,b@v4'],
    ['an anchor', '&co actions/checkout@v3\n  - uses: *co', '&co actions/checkout@v4\n  - uses: *co'],
    ['a block scalar', '>\n      actions/checkout@v3\n', '>\n      actions/checkout@v4\n'],
    ['an unrelated comment', 'actions/checkout@v3\t# zizmor: ignore[artipacked]', 'actions/checkout@v4\t# zizmor: ignore[artipacked]'],
    ['a comment mentioning a version', 'actions/checkout@v3 # upstream v1.9.0', 'actions/checkout@v4 # upstream v1.9.0'],
    ['a comment starting with a version', 'actions/checkout@v3 # v3 needs node 16', 'actions/checkout@v4 # v3 needs node 16'],
    ['a version followed by a # without a space', 'actions/checkout@v3 # v3.5.0# note', 'actions/checkout@v4 # v3.5.0# note'],
    ['a comment on the next line', 'actions/checkout@v3\n      # note', 'actions/checkout@v4\n      # note'],
    ['a version on a line of its own', 'actions/checkout@v3\n    # 16.4', 'actions/checkout@v4\n    # 16.4'],
    ['a line separator in a block scalar comment', '>- # v3\u2028x\n      actions/checkout@v3', '>- # v3\u2028x\n      actions/checkout@v4'],
  ])('keeps %s', async (_, before, after) => {
    expect(await update(`steps:\n  - uses: ${before}`)).toBe(`steps:\n  - uses: ${after}`)
  })

  it.each([
    ['a version', 'actions/checkout@v3 # v3.5.0', 'actions/checkout@v4'],
    ['a version without a v', 'actions/checkout@v3 # 3.5.0', 'actions/checkout@v4'],
    ['a version and a non-breaking space', `'actions/checkout@v3' # v3.5.0\u00A0`, `'actions/checkout@v4'`],
    ['two versions', 'actions/checkout@v3 # v3 # v3.5.0', 'actions/checkout@v4'],
    ['only the version', `actions/checkout@${OLD} # v3 # zizmor: ignore[artipacked]`, `actions/checkout@v4 # zizmor: ignore[artipacked]`],
    ['text with the version of a former sha', `actions/checkout@${OLD} # pinned v3 (LTS)`, `actions/checkout@v4`],
  ])('drops %s from the comment of a tag', async (_, before, after) => {
    expect(await update(`steps:\n  - uses: ${before}`, 'tag')).toBe(`steps:\n  - uses: ${after}`)
  })

  it.each([
    ['replaces text with the version', `actions/checkout@${OLD} # pinned v3 (LTS)`, `actions/checkout@${NEW} # v4`],
    ['keeps the spacing of the comment', `actions/checkout@${OLD}  #v3`, `actions/checkout@${NEW}  #v4`],
    ['adds the version before a comment with an old one below', 'actions/checkout@v3 # note\n      # v3.5.0', `actions/checkout@${NEW} # v4 # note`],
    ['refreshes the version before another comment', `actions/checkout@${OLD} # v3 # zizmor: ignore[artipacked]`, `actions/checkout@${NEW} # v4 # zizmor: ignore[artipacked]`],
    ['refreshes the version after another comment', `actions/checkout@${OLD} # since v2 # v3`, `actions/checkout@${NEW} # v4 # since v2`],
    ['refreshes the version of a former tag', 'actions/checkout@v3 # v3.5.0', `actions/checkout@${NEW} # v4`],
    ['adds the version before another comment', 'actions/checkout@v3 # zizmor: ignore[artipacked]', `actions/checkout@${NEW} # v4 # zizmor: ignore[artipacked]`],
    ['refreshes the header of a block scalar', `|- # v3\n      actions/checkout@${OLD}\n`, `|- # v4\n      actions/checkout@${NEW}\n`],
    ['adds the version to the header of a block scalar', '>\n      actions/checkout@v3\n', `> # v4\n      actions/checkout@${NEW}\n`],
  ])('%s of a sha', async (_, before, after) => {
    expect(await update(`steps:\n  - uses: ${before}`, 'sha')).toBe(`steps:\n  - uses: ${after}`)
  })

  it.each([
    ['before the next key', '{ uses: actions/checkout@v3, with: { a: 1 } }', `{ uses: actions/checkout@${NEW} # v4\n      , with: { a: 1 } }`],
    ['before the closing brace', '{ uses: actions/checkout@v3 }', `{ uses: actions/checkout@${NEW} # v4\n      }`],
    ['before a trailing comma', '{ uses: actions/checkout@v3, }', `{ uses: actions/checkout@${NEW} # v4\n      , }`],
    ['before a comma on the next line', '{ uses: actions/checkout@v3\n    , with: { a: 1 } }', `{ uses: actions/checkout@${NEW} # v4\n    , with: { a: 1 } }`],
    ['with a CRLF line break', '{ uses: actions/checkout@v3 }\r', `{ uses: actions/checkout@${NEW} # v4\r\n      }\r`],
    ['in place of one with a line separator', `{ uses: actions/checkout@${OLD}, # v3\u2028x\n      with: { a: 1 } }`, `{ uses: actions/checkout@${NEW}, # v4\n      with: { a: 1 } }`],
    ['in place of an old one', `{ uses: actions/checkout@${OLD}, # v3\n      with: { a: 1 } }`, `{ uses: actions/checkout@${NEW}, # v4\n      with: { a: 1 } }`],
  ])('writes the version comment in a flow mapping %s', async (_, before, after) => {
    expect(await update(`steps:\n  - ${before}\n`, 'sha')).toBe(`steps:\n  - ${after}\n`)
  })

  it.each([
    ['refreshed', 'sha', `actions/checkout@${OLD} # v3`],
    ['added', 'sha', 'actions/checkout@v3'],
    ['added before another one', 'sha', 'actions/checkout@v3 # note\n      # more'],
    ['added to a block scalar', 'sha', '>-\n      actions/checkout@v3'],
    ['dropped', 'tag', `actions/checkout@${OLD} # v3`],
    ['dropped before another one', 'tag', `actions/checkout@${OLD} # v3 # note`],
    ['unrelated', 'tag', 'actions/checkout@v3 # note'],
  ] as const)('has the written comment in the document: %s', async (_, style, before) => {
    const pkg = await check(`steps:\n  - uses: ${before}`, style, true)
    const uses = (doc: Document) => doc.getIn(['steps', 0, 'uses'], true)
    expect(uses(pkg.yamlDocument)).toEqual(uses(parseDocument(output!)))
  })

  describe('writing a package again', () => {
    const steps = (uses: string) => `steps:\n  - uses: ${uses}\n  - uses: actions/setup-node@v4.0.0\n`

    // write only the updates of one action
    async function write(pkg: GitHubActionMeta, style: GitHubActionStyle, name: string) {
      for (const dep of pkg.resolved)
        dep.update = dep.name === name
      await writePackage(pkg, {
        githubActions: { style },
      })
      return output
    }

    it.each([
      ['of the same length', 'tag', 'actions/checkout@v3'],
      ['that got longer', 'sha', 'actions/checkout@v3'],
      ['that got shorter', 'tag', `actions/checkout@${OLD} # v3`],
      ['in a block scalar', 'sha', '>-\n      actions/checkout@v3'],
      ['after a local action', 'tag', './local\n  - uses: actions/checkout@v3'],
      ['of an action used twice', 'tag', 'actions/checkout@v3\n  - uses: actions/checkout@v3'],
    ] as const)('keeps an earlier update %s', async (_, style, uses) => {
      const all = await update(steps(uses), style)
      const pkg = await check(steps(uses), style, false)
      await write(pkg, style, 'actions/checkout')
      expect(await write(pkg, style, 'actions/setup-node')).toBe(all)
    })

    it('keeps an earlier update of a copied package', async () => {
      const pkg = await check(steps('actions/checkout@v3'), 'tag', false)
      const copy = { ...pkg }
      await write(copy, 'tag', 'actions/checkout')
      expect(await write(pkg, 'tag', 'actions/setup-node'))
        .toBe('steps:\n  - uses: actions/checkout@v4\n  - uses: actions/setup-node@v4.1.0\n')
    })

    it.each([
      ['a pinned action', 'sha', 'uses: actions/checkout@v3 # note'],
      ['a former sha', 'tag', `uses: actions/checkout@${OLD} # v3 # note`],
      ['a flow mapping', 'sha', '{ uses: actions/checkout@v3, with: { a: 1 } }'],
      ['a comma without its former comment', 'tag', `{ uses: actions/checkout@${OLD}, # v3\n      with: { a: 1 } }`],
    ] as const)('changes nothing in %s', async (_, style, step) => {
      const pkg = await check(`steps:\n  - ${step}\n`, style, true)
      const first = output
      expect(await write(pkg, style, 'actions/checkout')).toBe(first)
    })

    it('can go back to the original version', async () => {
      const pkg = await check('steps:\n  - uses: actions/checkout@v3\n', 'tag', false)
      await write(pkg, 'tag', 'actions/checkout')
      pkg.resolved[0].targetVersion = 'v3'
      expect(await write(pkg, 'tag', 'actions/checkout')).toBe('steps:\n  - uses: actions/checkout@v3\n')
    })

    it('writes again when the file was restored', async () => {
      const pkg = await check(steps('actions/checkout@v3'), 'tag', true)
      const first = output
      output = undefined
      expect(await write(pkg, 'tag', 'actions/checkout')).toBe(first)
    })

    it('ignores a replaced document without updates', async () => {
      const pkg = await check(steps('actions/checkout@v3'), 'tag', false)
      pkg.yamlDocument = parseDocument(steps('actions/checkout@v3'))
      expect(await write(pkg, 'tag', 'none')).toBeUndefined()
    })

    it('refuses a package with a replaced document', async () => {
      const pkg = await check(steps('actions/checkout@v3'), 'tag', false)
      pkg.yamlDocument = parseDocument(steps('actions/checkout@v3'))
      await expect(write(pkg, 'tag', 'actions/checkout')).rejects.toThrow('not loaded from a file')
    })

    it('leaves out the updates of a failed write', async () => {
      const pkg = await check(steps('actions/checkout@v3'), 'tag', false)
      writeError = new Error('EACCES')
      await expect(write(pkg, 'tag', 'actions/checkout')).rejects.toThrow('EACCES')
      writeError = undefined
      expect(await write(pkg, 'tag', 'actions/setup-node'))
        .toBe('steps:\n  - uses: actions/checkout@v3\n  - uses: actions/setup-node@v4.1.0\n')
    })

    it('leaves the document as it was after a failed write', async () => {
      const pkg = await check(`steps:\n  - uses: actions/checkout@${OLD} # v3\n`, 'sha', false)
      writeError = new Error('EACCES')
      await expect(write(pkg, 'sha', 'actions/checkout')).rejects.toThrow('EACCES')
      expect(pkg.yamlDocument.getIn(['steps', 0, 'uses'], true)).toMatchObject({ value: `actions/checkout@${OLD}`, comment: ' v3' })
    })
  })
})
