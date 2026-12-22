import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveDependency } from '../src/registries'
import { createResolveRunCache, resolveCacheContext } from '../src/utils/context'
import { fetchJsrPackageMeta, fetchPackage, fetchPackagesBatch, resolveDefaultRegistrySpecs } from '../src/utils/packument'

const { getVersionsMock, getVersionsBatchMock, loadNpmConfigMock } = vi.hoisted(() => ({
  getVersionsMock: vi.fn(),
  getVersionsBatchMock: vi.fn(),
  loadNpmConfigMock: vi.fn(),
}))

const fetchMock = vi.fn()

vi.mock('get-npm-meta', () => ({
  NPM_REGISTRY: 'https://registry.npmjs.org/',
  getVersions: getVersionsMock,
  getVersionsBatch: getVersionsBatchMock,
  loadNpmConfig: loadNpmConfigMock,
}))

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as typeof fetch)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  getVersionsMock.mockReset()
  getVersionsBatchMock.mockReset()
  loadNpmConfigMock.mockReset()
  fetchMock.mockReset()
})

it('aborts npm metadata requests when timeout is exceeded', async () => {
  vi.useFakeTimers()

  let aborted = false

  fetchMock.mockImplementation((_input, init) => new Promise((_, reject) => {
    const signal = init?.signal as AbortSignal | undefined

    signal?.addEventListener('abort', () => {
      aborted = true
      reject(new DOMException('Aborted', 'AbortError'))
    })
  }))

  getVersionsMock.mockImplementation((_spec, options) => options.fetch('https://registry.npmjs.org/drizzle-orm'))

  const promise = fetchPackage('drizzle-orm', false, undefined, 25)
  const rejection = expect(promise).rejects.toThrow('Timeout requesting "drizzle-orm"')

  await vi.advanceTimersByTimeAsync(25)

  await rejection
  expect(aborted).toBe(true)
})

it('times out promptly even when upstream ignores abort settlement', async () => {
  vi.useFakeTimers()

  let aborted = false

  fetchMock.mockImplementation((_input, init) => new Promise(() => {
    const signal = init?.signal as AbortSignal | undefined

    signal?.addEventListener('abort', () => {
      aborted = true
    })
  }))

  getVersionsMock.mockImplementation((_spec, options) => {
    options.fetch('https://registry.npmjs.org/drizzle-orm')
    return new Promise(() => {})
  })

  const promise = fetchPackage('drizzle-orm', false, undefined, 25)
  const rejection = expect(promise).rejects.toThrow('Timeout requesting "drizzle-orm"')

  await vi.advanceTimersByTimeAsync(25)

  await rejection
  expect(aborted).toBe(true)
})

it('clears the timeout after a successful request', async () => {
  vi.useFakeTimers()

  getVersionsMock.mockResolvedValue({
    distTags: { latest: '1.0.0' },
    timeCreated: '2024-01-01T00:00:00.000Z',
    timeModified: '2024-01-01T00:00:00.000Z',
    versionsMeta: {
      '1.0.0': {},
    },
  })

  await expect(fetchPackage('drizzle-orm', false, undefined, 25)).resolves.toMatchObject({
    tags: { latest: '1.0.0' },
    versions: ['1.0.0'],
  })

  expect(vi.getTimerCount()).toBe(0)
})

it('passes the API endpoint to get-npm-meta', async () => {
  getVersionsMock.mockResolvedValue({
    name: 'example',
    distTags: {
      latest: '1.0.0',
    },
    versionsMeta: {
      '1.0.0': {},
    },
    timeCreated: '2026-01-01T00:00:00.000Z',
    timeModified: '2026-01-01T00:00:00.000Z',
    lastSynced: Date.now(),
    specifier: '',
  })

  await fetchPackage('example', false, undefined, undefined, undefined, 'https://npm.example.com/')

  expect(getVersionsMock).toHaveBeenCalledWith('example', expect.objectContaining({
    apiEndpoint: 'https://npm.example.com/',
  }))
})

it('uses the configured API endpoint when resolving a dependency', async () => {
  getVersionsMock.mockResolvedValue({
    name: 'custom-endpoint-example',
    distTags: {
      latest: '1.0.0',
    },
    versionsMeta: {
      '1.0.0': {},
    },
    timeCreated: '2026-01-01T00:00:00.000Z',
    timeModified: '2026-01-01T00:00:00.000Z',
    lastSynced: Date.now(),
    specifier: '',
  })

  await resolveDependency({
    name: 'custom-endpoint-example',
    currentVersion: '^0.1.0',
    source: 'dependencies',
    update: true,
  }, {
    fastNpmMetaApiEndpoint: 'https://npm.example.com/',
    mode: 'major',
  })

  expect(getVersionsMock).toHaveBeenCalledWith('custom-endpoint-example', expect.objectContaining({
    apiEndpoint: 'https://npm.example.com/',
  }))
})

it('throws a clear error when a JSR package is not found', async () => {
  // JSR answers unknown packages with a plain-text `404 - Not Found` body,
  // which must not reach JSON.parse.
  fetchMock.mockResolvedValue({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    json: async () => {
      throw new Error('should never parse a 404 body')
    },
  })

  await expect(fetchJsrPackageMeta('@std/nope')).rejects.toThrow(
    'Failed to fetch JSR package "@std/nope": 404 Not Found',
  )
})

it('drops yanked versions from JSR metadata', async () => {
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({
      scope: 'std',
      name: 'cli',
      latest: '1.0.2',
      versions: {
        '1.0.0': {},
        '1.0.1': { yanked: true },
        '1.0.2': {},
      },
    }),
  })

  await expect(fetchJsrPackageMeta('@std/cli')).resolves.toEqual({
    versions: ['1.0.0', '1.0.2'],
    tags: { latest: '1.0.2' },
    time: {},
  })
})

it('applies the maturity period to JSR versions', async () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({
      scope: 'std',
      name: 'cli',
      latest: '1.0.32',
      versions: {
        '1.0.0': {
          createdAt: daysAgo(300),
        },
        '1.0.31': {
          createdAt: daysAgo(30),
        },
        '1.0.32': {
          createdAt: daysAgo(1),
        },
      },
    }),
  })

  const resolved = await resolveDependency({
    name: '@std/cli',
    currentVersion: 'jsr:^1.0.0',
    source: 'dependencies',
    packageType: 'jsr',
    update: true,
  }, { mode: 'default', maturityPeriod: 7, force: true })

  expect(resolved.targetVersion).toBe('^1.0.31')
})

describe('jsr versions out of semver order', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  // jsr.io's meta.json keys are not sorted, e.g. @std/path ends with 0.202.0.
  // Each test uses its own package, since resolved metadata is cached by name.
  const resolve = (name: string, versions: Record<string, number>, latest: string, mode: 'newest' | 'latest', maturityPeriod?: number) => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        latest,
        versions: Object.fromEntries(Object.entries(versions).map(([version, days]) => [
          version,
          {
            createdAt: daysAgo(days),
          },
        ])),
      }),
    })
    return resolveDependency({
      name,
      currentVersion: 'jsr:^1.0.0',
      source: 'dependencies',
      packageType: 'jsr',
      update: true,
    }, { mode, maturityPeriod, force: true })
  }

  it('newest picks the highest version', async () => {
    const resolved = await resolve('@std/path', {
      '1.1.6': 1,
      '1.1.5': 30,
      '1.0.9': 200,
      '0.202.0': 400,
    }, '1.1.6', 'newest')
    expect(resolved.targetVersion).toBe('^1.1.6')
  })

  it('latest picks the highest mature version when latest is too new', async () => {
    const resolved = await resolve('@std/fs', {
      '1.0.24': 1,
      '1.0.23': 30,
      '1.0.9': 200,
      '0.229.2': 400,
    }, '1.0.24', 'latest', 7)
    expect(resolved.targetVersion).toBe('^1.0.23')
  })
})

it('omits integrity hashes by default and preserves them when includeIntegrity is true', async () => {
  getVersionsMock.mockResolvedValue({
    name: 'pnpm',
    distTags: { latest: '10.0.0' },
    timeCreated: '2025-01-01T00:00:00.000Z',
    timeModified: '2025-01-02T00:00:00.000Z',
    versionsMeta: {
      '10.0.0': {
        time: '2025-01-02T00:00:00.000Z',
        integrity: 'sha512-abc123==',
        engines: { node: '>=18' },
      },
    },
  })

  const withoutIntegrity = await fetchPackage('pnpm', false, undefined, undefined, undefined, undefined, false)
  expect(withoutIntegrity.integrity).toBeUndefined()
  expect(withoutIntegrity.nodeSemver).toEqual({ '10.0.0': '>=18' })

  const withIntegrity = await fetchPackage('pnpm', false, undefined, undefined, undefined, undefined, true)
  expect(withIntegrity.integrity).toEqual({ '10.0.0': 'sha512-abc123==' })
})

it('batches npm metadata via getVersionsBatch with per-item errors and selective integrity', async () => {
  getVersionsBatchMock.mockResolvedValue([
    {
      name: 'vite',
      distTags: { latest: '6.0.0' },
      timeCreated: '2025-01-01T00:00:00.000Z',
      timeModified: '2025-01-02T00:00:00.000Z',
      versionsMeta: {
        '6.0.0': { integrity: 'sha512-vite==' },
      },
    },
    {
      name: 'pnpm',
      distTags: { latest: '10.0.0' },
      timeCreated: '2025-01-01T00:00:00.000Z',
      timeModified: '2025-01-02T00:00:00.000Z',
      versionsMeta: {
        '10.0.0': { integrity: 'sha512-pnpm==' },
      },
    },
    {
      name: 'missing-pkg',
      status: 404,
      error: 'Not Found',
    },
  ])

  const map = await fetchPackagesBatch(['vite', 'pnpm', 'missing-pkg'], {
    includeIntegrity: new Set(['pnpm']),
  })

  expect(map.get('vite')?.integrity).toBeUndefined()
  expect(map.get('vite')?.tags).toEqual({ latest: '6.0.0' })
  expect(map.get('pnpm')?.integrity).toEqual({ '10.0.0': 'sha512-pnpm==' })
  expect(map.get('missing-pkg')?.error).toBe('404')
})

it('partitions default-registry specs and caches loadNpmConfig per cwd within a check run', async () => {
  loadNpmConfigMock.mockResolvedValue({
    registry: 'https://registry.npmjs.org/',
    scopeRegistries: {
      '@private': 'https://npm.internal.example/',
    },
  })

  await resolveCacheContext.run(createResolveRunCache(), async () => {
    const first = await resolveDefaultRegistrySpecs(['vite', '@private/secret', '@types/node'], '/tmp/project')
    const second = await resolveDefaultRegistrySpecs(['eslint'], '/tmp/project')

    expect([...first]).toEqual(['vite', '@types/node'])
    expect([...second]).toEqual(['eslint'])
    expect(loadNpmConfigMock).toHaveBeenCalledTimes(1)
  })
})
