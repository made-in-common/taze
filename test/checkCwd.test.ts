import type { PackageMeta } from '../src/types'
import { parseNi, parseNup } from '@antfu/ni'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { check } from '../src/commands/check'

const { detectMock, runMock, checkPackagesMock, writePackageMock } = vi.hoisted(() => ({
  detectMock: vi.fn(),
  runMock: vi.fn(),
  checkPackagesMock: vi.fn(),
  writePackageMock: vi.fn(),
}))

vi.mock('@antfu/ni', () => ({
  detect: detectMock,
  parseNi: vi.fn(),
  parseNup: vi.fn(),
  run: runMock,
}))

vi.mock('../src/api/check', () => ({
  CheckPackages: checkPackagesMock,
}))

vi.mock('../src/manifests', () => ({
  writePackage: writePackageMock,
}))

function createUpdatedPackage(): PackageMeta {
  return {
    name: 'test-pkg',
    private: true,
    version: '1.0.0',
    type: 'package.json',
    relative: 'package.json',
    filepath: '/tmp/target-project/package.json',
    raw: {},
    deps: [],
    resolved: [
      {
        name: 'foo',
        currentVersion: '^1.0.0',
        targetVersion: '^1.1.0',
        source: 'dependencies',
        update: true,
        diff: 'minor',
        provenanceDowngraded: false,
        pkgData: { tags: {}, versions: [] },
      },
    ],
  }
}

describe('check command cwd forwarding', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    checkPackagesMock.mockResolvedValue({
      packages: [
        createUpdatedPackage(),
      ],
    })
    writePackageMock.mockResolvedValue(undefined)
    detectMock.mockResolvedValue('pnpm')
    runMock.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes options.cwd to run(parseNi) when installing updates', async () => {
    await check({
      cwd: '/tmp/target-project',
      write: true,
      install: true,
      loglevel: 'silent',
    })

    expect(runMock).toHaveBeenCalledWith(parseNi, [], { cwd: '/tmp/target-project' })
  })

  it('passes options.cwd to detect() and run(parseNup) when updating', async () => {
    await check({
      cwd: '/tmp/target-project',
      write: true,
      update: true,
      loglevel: 'silent',
    })

    expect(detectMock).toHaveBeenCalledWith({ cwd: '/tmp/target-project' })
    expect(runMock).toHaveBeenCalledWith(parseNup, ['--no-save'], { cwd: '/tmp/target-project' })
  })

  it('passes options.cwd to detect() for the post-write install hint', async () => {
    await check({
      cwd: '/tmp/target-project',
      write: true,
      loglevel: 'silent',
    })

    expect(detectMock).toHaveBeenCalledWith({ cwd: '/tmp/target-project' })
    expect(runMock).not.toHaveBeenCalled()
  })

  it('normalizes empty default cwd to undefined', async () => {
    await check({
      cwd: '',
      write: true,
      install: true,
      loglevel: 'silent',
    })

    expect(runMock).toHaveBeenCalledWith(parseNi, [], { cwd: undefined })
  })
})
