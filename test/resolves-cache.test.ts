import type { PackageData } from '../src/types'
import { afterEach, expect, it, vi } from 'vitest'

const { fetchJsrPackageMetaMock, fetchPackageMock, fetchPackagesBatchMock, resolveDefaultRegistrySpecsMock } = vi.hoisted(() => ({
  fetchJsrPackageMetaMock: vi.fn(),
  fetchPackageMock: vi.fn(),
  fetchPackagesBatchMock: vi.fn(),
  resolveDefaultRegistrySpecsMock: vi.fn(),
}))

vi.mock('../src/utils/packument.ts', () => ({
  fetchJsrPackageMeta: fetchJsrPackageMetaMock,
  fetchPackage: fetchPackageMock,
  fetchPackagesBatch: fetchPackagesBatchMock,
  resolveDefaultRegistrySpecs: resolveDefaultRegistrySpecsMock,
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  fetchJsrPackageMetaMock.mockReset()
  fetchPackageMock.mockReset()
  fetchPackagesBatchMock.mockReset()
  resolveDefaultRegistrySpecsMock.mockReset()
})

it('dedupes concurrent requests for the same package', async () => {
  const packageData: PackageData = {
    tags: { latest: '5.8.3' },
    versions: ['5.8.3'],
  }

  let resolveFetch: ((value: PackageData) => void) | undefined
  const pendingFetch = new Promise<PackageData>((resolve) => {
    resolveFetch = resolve
  })

  fetchPackageMock.mockReturnValue(pendingFetch)

  const { getPackageData } = await import('../src/registries')
  const firstRequest = getPackageData('typescript', 'npm', '/tmp', 15000)
  const secondRequest = getPackageData('typescript', 'npm', '/tmp', 15000)

  expect(fetchPackageMock).toHaveBeenCalledTimes(1)
  expect(fetchPackageMock).toHaveBeenCalledWith('typescript', false, '/tmp', 15000, undefined, undefined)

  resolveFetch?.(packageData)

  await expect(Promise.all([firstRequest, secondRequest])).resolves.toStrictEqual([packageData, packageData])
})

it('upgrades a cached entry without integrity when includeIntegrity is requested', async () => {
  const withoutIntegrity: PackageData = {
    tags: { latest: '10.0.0' },
    versions: ['10.0.0'],
  }
  const withIntegrity: PackageData = {
    tags: { latest: '10.0.0' },
    versions: ['10.0.0'],
    integrity: { '10.0.0': 'sha512-abc==' },
  }

  fetchPackageMock
    .mockResolvedValueOnce(withoutIntegrity)
    .mockResolvedValueOnce(withIntegrity)

  const { getPackageData } = await import('../src/registries')
  const first = await getPackageData('pnpm', 'npm', '/tmp')
  expect(first.integrity).toBeUndefined()

  const second = await getPackageData('pnpm', 'npm', '/tmp', undefined, undefined, undefined, true)
  expect(second.integrity).toEqual({ '10.0.0': 'sha512-abc==' })
  expect(fetchPackageMock).toHaveBeenCalledTimes(2)
  expect(fetchPackageMock).toHaveBeenLastCalledWith('pnpm', false, '/tmp', undefined, undefined, undefined, true)
})

it('prefetches unique uncached default-registry npm packages in batches and falls back on batch error', async () => {
  const { prefetchNpmPackages, getPackageData } = await import('../src/registries')
  resolveDefaultRegistrySpecsMock.mockImplementation((specs: string[]) => Promise.resolve(new Set(specs)))

  fetchPackagesBatchMock.mockRejectedValueOnce(new Error('batch timeout'))
  fetchPackageMock.mockImplementation(async (name: string) => ({
    tags: { latest: '2.0.0' },
    versions: ['1.0.0', '2.0.0'],
    ...(name === 'pnpm'
      ? {
          integrity: { '2.0.0': 'sha512-fallback==' },
        }
      : {}),
  }))

  await prefetchNpmPackages([
    {
      name: 'pkg-a',
      private: true,
      version: '1.0.0',
      type: 'package.json',
      relative: 'package.json',
      filepath: '/tmp/package.json',
      raw: {},
      resolved: [],
      deps: [
        {
          name: 'vite',
          currentVersion: '^1.0.0',
          source: 'dependencies',
          update: true,
        },
        {
          name: 'pnpm',
          currentVersion: '^1.0.0',
          source: 'packageManager',
          update: true,
        },
      ],
    },
  ], { cwd: '/tmp', mode: 'major' })

  const [viteData, pnpmData] = await Promise.all([
    getPackageData('vite', 'npm', '/tmp'),
    getPackageData('pnpm', 'npm', '/tmp', undefined, undefined, undefined, true),
  ])

  expect(fetchPackagesBatchMock).toHaveBeenCalledTimes(1)
  expect(fetchPackageMock).toHaveBeenCalledTimes(2)
  expect(viteData.tags.latest).toBe('2.0.0')
  expect(pnpmData.integrity).toEqual({ '2.0.0': 'sha512-fallback==' })
})

it('scopes per-run filteredVersions memoization so separate runs do not leak options', async () => {
  const { createResolveRunCache, resolveCacheContext } = await import('../src/utils/context')
  const { getVersionOfRange } = await import('../src/registries')

  const pkgData: PackageData = {
    tags: { latest: '7.0.0' },
    versions: ['5.0.0', '6.0.0', '7.0.0'],
  }

  const dep1 = {
    name: 'typescript',
    currentVersion: '^5.0.0',
    source: 'devDependencies' as const,
    update: true,
    pkgData,
  } as any
  const dep2 = {
    name: 'typescript',
    currentVersion: '^5.0.0',
    source: 'devDependencies' as const,
    update: true,
    pkgData,
  } as any

  const v1 = resolveCacheContext.run(createResolveRunCache(), () =>
    getVersionOfRange(dep1, 'major', {
      exclude: ['typescript@7'],
    }))
  const v2 = resolveCacheContext.run(createResolveRunCache(), () =>
    getVersionOfRange(dep2, 'major', {}))

  expect(v1).toBe('6.0.0')
  expect(v2).toBe('7.0.0')
})
