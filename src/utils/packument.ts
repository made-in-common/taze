import type { NpmConfig, PackageVersionsInfoWithMetadata } from 'get-npm-meta'
import type { JsrPackageMeta, PackageData, RetryOptions } from '../types'
import process from 'node:process'
import { sort } from 'verkit'
import { resolveCacheContext } from './context'

const DEFAULT_REQUEST_TIMEOUT = 5000
const DEFAULT_RETRIES = 4
const JSR_API_REGISTRY = 'https://jsr.io/'
const USER_AGENT = `taze@npm node/${process.version}`

// @types/pacote uses "import = require()" syntax which is not supported by unbuild
// So instead of using @types/pacote, we declare the type definition with only fields we need
export interface PackumentVersion {
  name: string
  deprecated?: string | boolean
  dist: {
    attestations: {
      provenance?: { predicateType: string }
    }
  }
}

export interface Packument {
  'name': string
  /**
   * An object where each key is a version, and each value is the manifest for
   * that version.
   */
  'versions': Record<string, PackumentVersion>
  /**
   * An object mapping dist-tags to version numbers. This is how `foo@latest`
   * gets turned into `foo@1.2.3`.
   */
  'dist-tags': { latest: string } & Record<string, string>
  /**
   * In the full packument, an object mapping version numbers to publication
   * times, for the `opts.before` functionality.
   */
  'time': Record<string, string> & {
    created: string
    modified: string
  }
}

const fetchWithUserAgent: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers)
  headers.set('user-agent', USER_AGENT)
  return globalThis.fetch(input, { ...init, headers })
}

function createTimeoutError(name: string) {
  return new Error(`Timeout requesting "${name}"`)
}

async function withRequestTimeout<T>(name: string, timeout: number, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController()
  const timeoutError = createTimeoutError(name)
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(timeoutError)
      controller.abort(timeoutError)
    }, timeout)
  })

  try {
    return await Promise.race([
      run(controller.signal),
      timeoutPromise,
    ])
  }
  finally {
    if (timeoutId)
      clearTimeout(timeoutId)

    controller.abort(timeoutError)
  }
}

function normalizeRetry(retry: number | false | RetryOptions) {
  // an object without an explicit count should still retry 4 times by default
  return typeof retry === 'object'
    ? { retries: DEFAULT_RETRIES, ...retry }
    : retry
}

async function getCachedNpmConfig(cwd: string): Promise<NpmConfig | undefined> {
  const mod = await import('get-npm-meta')
  if (typeof mod.loadNpmConfig !== 'function')
    return undefined

  const runCache = resolveCacheContext.getStore()
  if (!runCache)
    return mod.loadNpmConfig({ cwd })

  let configPromise = runCache.npmConfigByCwd.get(cwd)
  if (!configPromise) {
    configPromise = mod.loadNpmConfig({ cwd })
    runCache.npmConfigByCwd.set(cwd, configPromise)
  }
  return configPromise
}

/**
 * Partition package names into those resolving to the default npm registry
 * (safe to batch via `fast-npm-meta`) using a per-run cached `loadNpmConfig`.
 */
export async function resolveDefaultRegistrySpecs(specs: string[], cwd?: string): Promise<Set<string>> {
  const result = new Set<string>()
  try {
    const mod = await import('get-npm-meta')
    const defaultRegistry = mod.NPM_REGISTRY
    if (!defaultRegistry)
      return result

    const config = await getCachedNpmConfig(cwd || process.cwd())
    if (!config)
      return result

    for (const spec of specs) {
      const scope = spec.startsWith('@')
        ? spec.slice(0, spec.indexOf('/'))
        : undefined
      const registry = (scope && config.scopeRegistries[scope]) || config.registry
      if (registry === defaultRegistry)
        result.add(spec)
    }
  }
  catch {
    // Fall back to individual fetches if config detection fails.
  }
  return result
}

export async function fetchPackage(
  spec: string,
  force: boolean = false,
  cwd?: string,
  requestTimeout: number = DEFAULT_REQUEST_TIMEOUT,
  retry: number | false | RetryOptions = DEFAULT_RETRIES,
  fastNpmMetaApiEndpoint?: string,
  includeIntegrity: boolean = false,
): Promise<PackageData> {
  const { getVersions } = await import('get-npm-meta')
  const data = await withRequestTimeout(spec, requestTimeout, signal => getVersions(spec, {
    apiEndpoint: fastNpmMetaApiEndpoint,
    // an empty string counts as an explicit directory, which would resolve
    // registry config against `''` instead of the directory being checked
    cwd: cwd || process.cwd(),
    force,
    fetch: (input, init) => fetchWithUserAgent(input, { ...init, signal }),
    metadata: true,
    throw: false,
    retry: normalizeRetry(retry),
  })) as PackageVersionsInfoWithMetadata

  if ('error' in data)
    throw new Error(`Failed to fetch package "${spec}": ${data.error}`)

  return toPackageData(data, includeIntegrity)
}

export interface FetchPackagesBatchOptions {
  force?: boolean
  cwd?: string
  requestTimeout?: number
  retry?: number | false | RetryOptions
  fastNpmMetaApiEndpoint?: string
  includeIntegrity?: ReadonlySet<string>
}

export async function fetchPackagesBatch(
  specs: string[],
  options: FetchPackagesBatchOptions = {},
): Promise<Map<string, PackageData>> {
  const {
    force = false,
    cwd,
    requestTimeout = DEFAULT_REQUEST_TIMEOUT,
    retry = DEFAULT_RETRIES,
    fastNpmMetaApiEndpoint,
    includeIntegrity,
  } = options

  const { getVersionsBatch } = await import('get-npm-meta')
  const results = await withRequestTimeout(
    specs.join('+'),
    requestTimeout,
    signal => getVersionsBatch(specs, {
      apiEndpoint: fastNpmMetaApiEndpoint,
      cwd: cwd || process.cwd(),
      force,
      fetch: (input, init) => fetchWithUserAgent(input, { ...init, signal }),
      metadata: true,
      throw: false,
      retry: normalizeRetry(retry),
    }),
  ) as PackageVersionsInfoWithMetadata[]

  if (!Array.isArray(results) || results.length !== specs.length)
    throw new Error(`Unexpected batch response length for ${specs.length} packages`)

  const map = new Map<string, PackageData>()
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]
    const item = results[i] as PackageVersionsInfoWithMetadata & { error?: unknown, status?: number }
    if (!item || 'error' in item) {
      map.set(spec, {
        tags: {},
        versions: [],
        error: item?.status?.toString() || (item?.error as any)?.toString() || `Failed to fetch package "${spec}"`,
        deprecated: {},
      })
    }
    else {
      map.set(spec, toPackageData(item, includeIntegrity?.has(spec) ?? false))
    }
  }
  return map
}

export async function fetchJsrPackageMeta(name: string, requestTimeout: number = DEFAULT_REQUEST_TIMEOUT): Promise<PackageData> {
  const meta = await withRequestTimeout(name, requestTimeout, async (signal) => {
    const res = await fetchWithUserAgent(new URL(`${name}/meta.json`, JSR_API_REGISTRY), {
      signal,
      headers: {
        accept: 'application/json',
      },
    })
    // JSR returns a plain-text `404 - Not Found` body for unknown packages,
    // which would otherwise blow up JSON parsing with an opaque SyntaxError.
    if (!res.ok)
      throw new Error(`Failed to fetch JSR package "${name}": ${res.status} ${res.statusText}`)
    return await res.json() as JsrPackageMeta
  })

  const versions: string[] = []
  const time: Record<string, string> = {}
  for (const [version, info] of Object.entries(meta.versions)) {
    // Yanked versions are unpublished-in-place; never offer them as targets.
    if (info?.yanked)
      continue
    versions.push(version)
    if (info?.createdAt)
      time[version] = info.createdAt
  }

  return {
    // meta.json keys are not in version order; selection expects ascending semver.
    versions: sort(versions),
    tags: { latest: meta.latest },
    time,
  }
}

function toPackageData(data: PackageVersionsInfoWithMetadata, includeIntegrity = false): PackageData {
  const versionsMeta = data.versionsMeta
  const versions: string[] = []
  const deprecated: Record<string, string | boolean> = {}
  const nodeSemver: Record<string, string> = {}
  const provenance: Record<string, boolean | 'trustedPublisher'> = {}
  const integrity: Record<string, string> | undefined = includeIntegrity
    ? {}
    : undefined
  const time: Record<string, string> = {}
  let hasDeprecated = false

  for (const version in versionsMeta) {
    const meta = versionsMeta[version]
    versions.push(version)
    if (meta.deprecated) {
      deprecated[version] = meta.deprecated
      hasDeprecated = true
    }
    if (meta.engines?.node)
      nodeSemver[version] = meta.engines.node
    if (meta.provenance)
      provenance[version] = meta.provenance
    if (integrity && meta.integrity)
      integrity[version] = meta.integrity
    if (meta.time)
      time[version] = meta.time
  }

  time.created = data.timeCreated
  time.modified = data.timeModified

  return {
    tags: data.distTags,
    versions,
    time,
    nodeSemver,
    provenance,
    deprecated: hasDeprecated ? deprecated : undefined,
    ...(integrity
      ? { integrity }
      : {}),
  }
}
