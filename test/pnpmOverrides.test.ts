import type { CheckOptions, PackageData, PnpmWorkspaceMeta } from '../src'
import process from 'node:process'
import { parsePnpmWorkspaceYaml } from 'pnpm-workspace-yaml'
import { expect, it, vi } from 'vitest'
import { CheckPackages } from '../src'
import { writePnpmWorkspace } from '../src/manifests/pnpm-workspace/manifest'

// Captures the YAML that a write would put on disk.
let output: string | undefined

vi.mock('node:fs/promises', async importActual => ({
  ...await importActual<typeof import('node:fs/promises')>(),
  writeFile(_path: string, data: any) {
    output = data.toString()
    return Promise.resolve()
  },
}))

// `resolveDependency` fetches package metadata over the network. Mock it so
// this suite stays deterministic.
const { fetchPackageMock, fetchPackagesBatchMock } = vi.hoisted(() => ({
  fetchPackageMock: vi.fn(),
  fetchPackagesBatchMock: vi.fn(),
}))

vi.mock('../src/utils/packument.ts', async importActual => ({
  ...await importActual<typeof import('../src/utils/packument')>(),
  fetchPackage: fetchPackageMock,
  fetchPackagesBatch: fetchPackagesBatchMock,
}))

const packageData: Record<string, PackageData> = {
  'vue': {
    tags: { latest: '3.5.0' },
    versions: ['3.4.0', '3.5.0'],
  },
  'react': {
    tags: { latest: '19.0.0' },
    versions: ['18.0.0', '19.0.0'],
  },
  '@types/node': {
    tags: { latest: '24.0.0' },
    versions: ['22.0.0', '24.0.0'],
  },
  'esbuild': {
    tags: { latest: '0.21.0' },
    versions: ['0.20.0', '0.21.0'],
  },
  'stylelint': {
    tags: { latest: '17.0.0' },
    versions: ['16.0.0', '17.0.0'],
  },
}

fetchPackageMock.mockImplementation(async (spec: string) => {
  const data = packageData[spec]
  if (data)
    return data
  throw new Error(`No mock registered for package "${spec}"`)
})

fetchPackagesBatchMock.mockImplementation(async (specs: string[]) => {
  return new Map(await Promise.all(specs.map(async spec => [spec, await fetchPackageMock(spec)] as const)))
})

it('resolves the target package of every pnpm-workspace.yaml overrides key', async () => {
  const options: CheckOptions = {
    cwd: `${process.cwd()}/test/fixtures/pnpm-overrides`,
    loglevel: 'silent',
    mode: 'major',
    write: false,
  }

  const { packages } = await CheckPackages(options, {})
  const overrides = packages.find(p => p.name === 'pnpm-workspace:overrides') as PnpmWorkspaceMeta

  expect(
    Object.fromEntries(overrides.resolved.map(dep => [
      dep.name,
      {
        targetVersion: dep.targetVersion,
        update: dep.update,
        resolveError: dep.resolveError,
      },
    ])),
  ).toStrictEqual({
    'react:peer': { targetVersion: '^18.0.0', update: false, resolveError: undefined },
    '@types/node:prod': { targetVersion: '^24.0.0', update: true, resolveError: undefined },
    'vite@5>esbuild:optional': { targetVersion: '^0.21.0', update: true, resolveError: undefined },
    'vue:peer': { targetVersion: '*', update: false, resolveError: undefined },
    'stylelint:optional': { targetVersion: '-', update: false, resolveError: undefined },
  })
})

it('checks :peer overrides when peer checking is enabled', async () => {
  const options: CheckOptions = {
    cwd: `${process.cwd()}/test/fixtures/pnpm-overrides`,
    loglevel: 'silent',
    mode: 'major',
    write: false,
    force: true,
    peer: true,
  }

  const { packages } = await CheckPackages(options, {})
  const overrides = packages.find(p => p.name === 'pnpm-workspace:overrides') as PnpmWorkspaceMeta
  const react = overrides.resolved.find(dep => dep.name === 'react:peer')!

  expect([react.update, react.targetVersion]).toStrictEqual([true, '^19.0.0'])
})

it('applies dependency filters to the package an overrides key points at', async () => {
  const options: CheckOptions = {
    cwd: `${process.cwd()}/test/fixtures/pnpm-overrides`,
    loglevel: 'silent',
    mode: 'major',
    write: false,
    force: true,
    peer: true,
    exclude: ['react', 'esbuild'],
  }

  const { packages } = await CheckPackages(options, {})
  const overrides = packages.find(p => p.name === 'pnpm-workspace:overrides') as PnpmWorkspaceMeta

  expect(
    Object.fromEntries(overrides.resolved.map(dep => [
      dep.name,
      [dep.update, dep.targetVersion],
    ])),
  ).toStrictEqual({
    'react:peer': [false, '^18.0.0'],
    '@types/node:prod': [true, '^24.0.0'],
    'vite@5>esbuild:optional': [false, '^0.20.0'],
    'vue:peer': [false, '*'],
    'stylelint:optional': [false, '-'],
  })
})

it('keeps overrides keys intact when writing', async () => {
  const context = parsePnpmWorkspaceYaml(`
overrides:
  'react:peer': ^18.0.0
  'vite@5>esbuild:optional': ^0.20.0
`)
  const pkg = {
    name: 'pnpm-workspace:overrides',
    type: 'pnpm-workspace.yaml',
    relative: 'pnpm-workspace.yaml',
    filepath: '/tmp/pnpm-workspace.yaml',
    private: true,
    version: '',
    raw: context.toJSON(),
    context,
    deps: [],
    resolved: [
      {
        name: 'react:peer',
        currentVersion: '^18.0.0',
        targetVersion: '^19.0.0',
        source: 'pnpm-workspace',
        update: true,
      },
      {
        name: 'vite@5>esbuild:optional',
        currentVersion: '^0.20.0',
        targetVersion: '^0.21.0',
        source: 'pnpm-workspace',
        update: true,
      },
    ],
  } as unknown as PnpmWorkspaceMeta

  await writePnpmWorkspace(pkg, {})

  expect(output).toMatchInlineSnapshot(`
    "overrides:
      'react:peer': ^19.0.0
      'vite@5>esbuild:optional': ^0.21.0
    "
  `)
})
