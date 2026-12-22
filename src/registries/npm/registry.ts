import type { CheckOptions, DependencyFilter, PackageData, PackageMeta, Protocol, RangeMode, RawDep, ResolvedDepChange, RetryOptions } from '../../types'
import type { OverrideKey } from '../../utils/package'
import process from 'node:process'
import { findMinimumForRange, isGreaterThan, isLessThan, normalize, satisfies } from 'verkit'
import { getExcludeVersionRanges, getMaturityPeriodExcludeRanges, isVersionInExcludedRanges } from '../../utils/config'
import { queueContext, resolveCacheContext } from '../../utils/context'
import { isOverridesSource, parseOverrideKey, parseYarnPackagePath } from '../../utils/package'
import { fetchJsrPackageMeta, fetchPackage, fetchPackagesBatch, resolveDefaultRegistrySpecs } from '../../utils/packument'
import { filterDeprecatedVersions, filterVersionsByMaturityPeriod, getMaxSatisfying, getPrefixedVersion } from '../../utils/versions'
import { cache, cacheTTL, debug, inflightRequests, markCacheChanged, now, ttl } from '../cache'
import { getDiff, mergeMode } from '../shared'

const BATCH_SIZE = 20
const inflightIntegrity = new Set<string>()

function getNpmCacheName(name: string, protocol: Protocol, fastNpmMetaApiEndpoint?: string) {
  return protocol === 'npm' && fastNpmMetaApiEndpoint
    ? `${protocol}:${fastNpmMetaApiEndpoint}:${name}`
    : `${protocol}:${name}`
}

function getCachedNpmEntry(cacheName: string, includeIntegrity: boolean): PackageData | undefined {
  const entry = cache[cacheName]
  if (!entry)
    return undefined
  if (ttl(entry.cacheTime) >= cacheTTL) {
    delete cache[cacheName]
    return undefined
  }
  if (includeIntegrity && entry.data.integrity === undefined)
    return undefined
  return entry.data
}

function toFetchErrorData(error: any): PackageData {
  return {
    tags: {},
    versions: [],
    error: error?.statusCode?.toString() || error,
    deprecated: {},
  }
}

function storeCachedData(cacheName: string, data: PackageData) {
  if (!data.error) {
    cache[cacheName] = {
      data,
      cacheTime: now(),
    }
    markCacheChanged()
  }
}

function fetchSingleNpm(
  name: string,
  cwd: string | undefined,
  requestTimeout: number | undefined,
  retry: number | false | RetryOptions | undefined,
  fastNpmMetaApiEndpoint: string | undefined,
  includeIntegrity: boolean,
) {
  return includeIntegrity
    ? fetchPackage(name, false, cwd, requestTimeout, retry, fastNpmMetaApiEndpoint, true)
    : fetchPackage(name, false, cwd, requestTimeout, retry, fastNpmMetaApiEndpoint)
}

export async function getPackageData(
  name: string,
  protocol: Protocol = 'npm',
  cwd?: string,
  requestTimeout?: number,
  retry?: number | false | RetryOptions,
  fastNpmMetaApiEndpoint?: string,
  includeIntegrity = false,
): Promise<PackageData> {
  const cacheName = getNpmCacheName(name, protocol, fastNpmMetaApiEndpoint)

  const cached = getCachedNpmEntry(cacheName, includeIntegrity)
  if (cached) {
    debug.cache(`cache hit for ${cacheName}`)
    return cached
  }

  const inflightRequest = inflightRequests.get(cacheName)
  if (inflightRequest && (!includeIntegrity || inflightIntegrity.has(cacheName))) {
    debug.cache(`in-flight hit for ${cacheName}`)
    return inflightRequest
  }

  const queue = queueContext.getStore()
  const runFetch = () => protocol === 'jsr'
    ? fetchJsrPackageMeta(name, requestTimeout)
    : fetchSingleNpm(name, cwd, requestTimeout, retry, fastNpmMetaApiEndpoint, includeIntegrity)

  const request = (async () => {
    try {
      debug.resolve(`resolving ${cacheName}`)
      const data = await (queue
        ? queue.add(runFetch)
        : runFetch())

      if (data) {
        storeCachedData(cacheName, data)
        return data
      }
    }
    catch (e) {
      return toFetchErrorData(e)
    }

    return toFetchErrorData(undefined)
  })()

  inflightRequests.set(cacheName, request)
  if (includeIntegrity)
    inflightIntegrity.add(cacheName)

  try {
    return await request
  }
  finally {
    if (inflightRequests.get(cacheName) === request) {
      inflightRequests.delete(cacheName)
      inflightIntegrity.delete(cacheName)
    }
  }
}

/**
 * Prefetch all unique uncached default-registry npm packages across `packages`
 * using `getVersionsBatch` in chunks of 20. Registers each package's promise in
 * `inflightRequests` before returning so `resolveNpmDependency` awaits them
 * seamlessly without duplicate fetches or queue-slot starvation.
 */
export async function prefetchNpmPackages(
  packages: PackageMeta[],
  options: CheckOptions,
  filter: DependencyFilter = () => true,
) {
  const uncachedNames = new Set<string>()
  const integritySpecs = new Set<string>()

  for (const pkg of packages) {
    for (const raw of pkg.deps) {
      if (raw.packageType && raw.packageType !== 'npm')
        continue
      const target = resolveNpmDepTarget(raw, options)
      if (!target || target.protocol !== 'npm' || (target.alias && !target.alias.version))
        continue
      if (!await Promise.resolve(filter(target.filterDep)))
        continue

      const needsIntegrity = raw.source === 'packageManager'
      if (needsIntegrity)
        integritySpecs.add(target.resolvedName)

      const cacheName = getNpmCacheName(target.resolvedName, 'npm', options.fastNpmMetaApiEndpoint)
      if (getCachedNpmEntry(cacheName, needsIntegrity))
        continue
      if (inflightRequests.has(cacheName) && (!needsIntegrity || inflightIntegrity.has(cacheName)))
        continue

      uncachedNames.add(target.resolvedName)
    }
  }

  if (uncachedNames.size <= 1)
    return

  const defaultSpecs = await resolveDefaultRegistrySpecs([...uncachedNames], options.cwd)
  const batchable = [...uncachedNames].filter(name => defaultSpecs.has(name))
  if (batchable.length <= 1)
    return

  const queue = queueContext.getStore()

  for (let i = 0; i < batchable.length; i += BATCH_SIZE) {
    const chunk = batchable.slice(i, i + BATCH_SIZE)
    const resolvers = new Map<string, (data: PackageData) => void>()
    const promises = new Map<string, Promise<PackageData>>()

    for (const name of chunk) {
      const cacheName = getNpmCacheName(name, 'npm', options.fastNpmMetaApiEndpoint)
      let resolveSpec!: (data: PackageData) => void
      const promise = new Promise<PackageData>((resolve) => {
        resolveSpec = resolve
      })
      resolvers.set(name, resolveSpec)
      promises.set(cacheName, promise)
      inflightRequests.set(cacheName, promise)
      if (integritySpecs.has(name))
        inflightIntegrity.add(cacheName)
    }

    // Run batch asynchronously; only the network request itself holds a queue
    // slot so fallback single fetches can never deadlock at concurrency=1.
    void (async () => {
      try {
        const execBatch = () => fetchPackagesBatch(chunk, {
          cwd: options.cwd,
          requestTimeout: options.requestTimeout,
          retry: options.retry,
          fastNpmMetaApiEndpoint: options.fastNpmMetaApiEndpoint,
          includeIntegrity: integritySpecs,
        })
        const batchResults = await (queue
          ? queue.add(execBatch)
          : execBatch())

        for (const name of chunk) {
          const cacheName = getNpmCacheName(name, 'npm', options.fastNpmMetaApiEndpoint)
          const data = batchResults.get(name) ?? toFetchErrorData(new Error(`Missing batch result for "${name}"`))
          storeCachedData(cacheName, data)
          resolvers.get(name)!(data)
        }
      }
      catch {
        // Fall back to individual fetches if the batch request fails (e.g. timeout or transient error)
        await Promise.all(chunk.map(async (name) => {
          const cacheName = getNpmCacheName(name, 'npm', options.fastNpmMetaApiEndpoint)
          const runSingle = () => fetchSingleNpm(
            name,
            options.cwd,
            options.requestTimeout,
            options.retry,
            options.fastNpmMetaApiEndpoint,
            integritySpecs.has(name),
          )
          try {
            const data = await (queue
              ? queue.add(runSingle)
              : runSingle())
            if (data) {
              storeCachedData(cacheName, data)
              resolvers.get(name)!(data)
              return
            }
            resolvers.get(name)!(toFetchErrorData(undefined))
          }
          catch (e) {
            resolvers.get(name)!(toFetchErrorData(e))
          }
        }))
      }
      finally {
        for (const [cacheName, promise] of promises) {
          if (inflightRequests.get(cacheName) === promise) {
            inflightRequests.delete(cacheName)
            inflightIntegrity.delete(cacheName)
          }
        }
      }
    })()
  }
}

function getOverrideKey(dep: Pick<RawDep, 'name' | 'source' | 'overrideKey' | 'parents'>): OverrideKey | undefined {
  return dep.overrideKey || isOverridesSource(dep.source)
    ? parseOverrideKey(dep.name, dep.parents)
    : undefined
}

function getMaxSatisfyingCached(
  dep: ResolvedDepChange,
  filteredVersions: string[],
  range: RangeMode,
): string | undefined {
  const runCache = resolveCacheContext.getStore()
  if (runCache) {
    const packageName = getOverrideKey(dep)?.name ?? dep.name
    const key = `${packageName}\0${dep.currentVersion}\0${range}`
    let byPkg = runCache.maxSatisfying.get(dep.pkgData)
    if (byPkg?.has(key))
      return byPkg.get(key)
    const result = getMaxSatisfying(filteredVersions, dep.currentVersion, range, dep.pkgData.tags)
    if (!byPkg) {
      byPkg = new Map()
      runCache.maxSatisfying.set(dep.pkgData, byPkg)
    }
    byPkg.set(key, result)
    return result
  }

  return getMaxSatisfying(filteredVersions, dep.currentVersion, range, dep.pkgData.tags)
}

export function getVersionOfRange(dep: ResolvedDepChange, range: RangeMode, options: CheckOptions) {
  const filteredVersions = getFilteredVersions(dep, options)

  if (filteredVersions.length === 0) {
    return undefined
  }

  dep.filteredVersions = filteredVersions

  return getMaxSatisfyingCached(dep, filteredVersions, range)
}

function getFilteredVersions(dep: ResolvedDepChange, options: CheckOptions) {
  const packageName = getOverrideKey(dep)?.name ?? dep.name
  const runCache = resolveCacheContext.getStore()
  if (runCache) {
    const cached = runCache.filteredVersions.get(dep.pkgData)?.get(packageName)
    if (cached)
      return cached
  }

  const { versions, deprecated, time } = dep.pkgData
  let filteredVersions = versions

  if (deprecated && Object.keys(deprecated).length > 0) {
    filteredVersions = filterDeprecatedVersions(filteredVersions, deprecated)
  }

  // `--exclude typescript@7` (or `typescript@^7||^8`) excludes only the matching versions,
  // leaving the rest of the package's versions (e.g. v6) available for updates/interactive mode.
  const excludeVersionRanges = getExcludeVersionRanges(packageName, options)
  if (excludeVersionRanges === true) {
    filteredVersions = []
  }
  else if (excludeVersionRanges.length > 0) {
    filteredVersions = filteredVersions.filter(version => !isVersionInExcludedRanges(version, excludeVersionRanges))
  }

  const maturityPeriodExclude = getMaturityPeriodExcludeRanges(packageName, options)
  if (options.maturityPeriod && options.maturityPeriod > 0 && maturityPeriodExclude !== true) {
    const maturityCandidates = filteredVersions
    filteredVersions = filterVersionsByMaturityPeriod(maturityCandidates, time, options.maturityPeriod)

    if (maturityPeriodExclude.length > 0) {
      const filteredVersionSet = new Set(filteredVersions)
      filteredVersions = maturityCandidates.filter(version =>
        filteredVersionSet.has(version)
        || isVersionInExcludedRanges(version, maturityPeriodExclude),
      )
    }
  }

  if (runCache) {
    let byPkg = runCache.filteredVersions.get(dep.pkgData)
    if (!byPkg) {
      byPkg = new Map()
      runCache.filteredVersions.set(dep.pkgData, byPkg)
    }
    byPkg.set(packageName, filteredVersions)
  }

  return filteredVersions
}

export function getVersionOfTag(dep: ResolvedDepChange, tag: string, options: CheckOptions) {
  const version = dep.pkgData.tags[tag]
  if (!version)
    return undefined

  if (tag === 'latest' || tag === 'next')
    return getVersionOfRange(dep, tag, options)

  const filteredVersions = dep.filteredVersions ?? getFilteredVersions(dep, options)
  dep.filteredVersions = filteredVersions

  return filteredVersions.includes(version)
    ? version
    : undefined
}

export function getLatestVersionAvailable(dep: ResolvedDepChange, targetVersion: string, options: CheckOptions) {
  const filteredVersions = dep.filteredVersions ?? getFilteredVersions(dep, options)
  if (filteredVersions.length === 0)
    return undefined
  dep.filteredVersions = filteredVersions
  const version = getMaxSatisfyingCached(dep, filteredVersions, 'latest')
  return version && isGreaterThan(version, targetVersion)
    ? version
    : undefined
}

function getNormalizedMinForRange(range: string): string | null {
  const runCache = resolveCacheContext.getStore()
  if (runCache) {
    const cached = runCache.minForRange.get(range)
    if (cached !== undefined)
      return cached
  }
  const min = findMinimumForRange(range)
  const result = min
    ? normalize(min)
    : null
  runCache?.minForRange.set(range, result)
  return result
}

function getDiffCached(current: string, target: string) {
  const runCache = resolveCacheContext.getStore()
  if (!runCache)
    return getDiff(current, target)
  const key = `${current}\0${target}`
  const cached = runCache.semverDiff.get(key)
  if (cached !== undefined)
    return cached
  const diff = getDiff(current, target)
  runCache.semverDiff.set(key, diff)
  return diff
}

export function updateTargetVersion(
  dep: ResolvedDepChange,
  version: string,
  forgiving = true,
  includeLocked = false,
) {
  const versionLocked = /^\d+/.test(dep.currentVersion)
  if (versionLocked && !includeLocked) {
    dep.targetVersion = dep.currentVersion
    dep.targetVersionTime = dep.currentVersionTime
    dep.diff = null
    dep.update = false
    return
  }

  dep.targetVersion = getPrefixedVersion(dep.currentVersion, version) || dep.currentVersion
  dep.targetVersionTime = dep.pkgData.time?.[version]
  dep.targetProvenance = dep.pkgData.provenance?.[version]

  try {
    const current = getNormalizedMinForRange(dep.currentVersion)
    const target = getNormalizedMinForRange(dep.targetVersion)
    if (!current || !target)
      throw new Error('invalid_range')

    dep.currentVersionTime = dep.pkgData.time?.[current]
    dep.currentProvenance = dep.pkgData.provenance?.[current]
    dep.diff = getDiffCached(current, target)
    dep.update = dep.diff !== null && isLessThan(current, target)
    dep.provenanceDowngraded
      = !!(dep.currentProvenance && !dep.targetProvenance) // trusted -> none, provenance -> none
        || (dep.currentProvenance === 'trustedPublisher' && dep.targetProvenance === true) // trusted -> provenance
  }
  catch (e) {
    if (!forgiving)
      throw e
    dep.targetVersion = dep.currentVersion
    dep.diff = 'error'
    dep.update = false
    dep.provenanceDowngraded = false
  }
}

export function isUrlPackage(currentVersion: string) {
  return /^(?:https?:|git\+|github:)/.test(currentVersion)
}

export function isLocalPackage(currentVersion: string) {
  return /^(?:link|file|workspace|catalog):/.test(currentVersion)
}

function isAliasedPackage(currentVersion: string) {
  return /^(?:npm|jsr):/.test(currentVersion)
}

export function parseAliasedPackage(currentVersion: string): { protocol: Protocol, name: string, version: string } {
  const [protocol, rest] = currentVersion.split(':', 2) as [Protocol, string]

  if (protocol === 'npm') {
    const lastAtIndex = rest.lastIndexOf('@')
    if (lastAtIndex > 0) {
      return {
        protocol,
        name: rest.substring(0, lastAtIndex),
        version: rest.substring(lastAtIndex + 1),
      }
    }
    return {
      protocol,
      name: rest,
      version: '',
    }
  }

  return {
    protocol,
    name: '',
    version: rest,
  }
}

interface ResolvedNpmDepTarget {
  resolvedName: string
  protocol: Protocol
  mergedMode: RangeMode | undefined
  filterDep: RawDep
  alias?: { name: string, version: string, protocol: Protocol }
}

function resolveNpmDepTarget(raw: RawDep, options: CheckOptions): ResolvedNpmDepTarget | undefined {
  const overrideKey = getOverrideKey(raw)
  const mergedMode = mergeMode(overrideKey?.name ?? raw.name, options)
  // `-` removes an entry in pnpm overrides; it is not a version range
  const isRemovalOverride = Boolean(overrideKey) && raw.currentVersion.trim() === '-'
  // A `:peer` override replaces the range another package declares, so raising
  // its floor can only narrow what that override accepts. `--peer` opts them
  // in, the same way it opts in the peerDependencies field.
  const isPeerOverride = overrideKey?.dependencyType === 'peer' && !options.peer
  if (isLocalPackage(raw.currentVersion) || isUrlPackage(raw.currentVersion) || isRemovalOverride || isPeerOverride || !raw.update || mergedMode === 'ignore')
    return undefined

  let name = raw.name
  let protocol: Protocol = raw.protocol ?? 'npm'
  let alias: ResolvedNpmDepTarget['alias']
  if (isAliasedPackage(raw.currentVersion)) {
    alias = parseAliasedPackage(raw.currentVersion)
    name = alias.name || raw.name
    protocol = alias.protocol
  }

  let resolvedName = name
  // manage Yarn resolutions (e.g. "foo@1/bar")
  if (raw.source === 'resolutions') {
    const packages = parseYarnPackagePath(name)
    resolvedName = packages.pop() ?? name
  }
  // manage overrides keys (e.g. "foo@1>bar", "bar:peer")
  else if (overrideKey) {
    resolvedName = name === raw.name
      ? overrideKey.name
      : name
  }

  return {
    resolvedName,
    protocol,
    mergedMode,
    filterDep: overrideKey
      ? { ...raw, name: overrideKey.name }
      : raw,
    alias,
  }
}

async function resolveNpmDependency(
  raw: RawDep,
  options: CheckOptions,
  filter: DependencyFilter = () => true,
): Promise<ResolvedDepChange> {
  const dep = { ...raw } as ResolvedDepChange
  const targetInfo = resolveNpmDepTarget(raw, options)

  if (!targetInfo || !await Promise.resolve(filter(targetInfo.filterDep))) {
    return {
      ...raw,
      diff: null,
      targetVersion: raw.currentVersion,
      update: false,
    } as ResolvedDepChange
  }

  if (targetInfo.alias) {
    dep.name = targetInfo.alias.name || dep.name
    dep.currentVersion = targetInfo.alias.version
    dep.aliasName = raw.name
    dep.protocol = targetInfo.alias.protocol
    if (!targetInfo.alias.version) {
      dep.diff = null
      dep.targetVersion = targetInfo.alias.version
      dep.update = false
      return dep
    }
  }

  const { mergedMode, resolvedName } = targetInfo
  const includeIntegrity = raw.source === 'packageManager'
  const pkgData = await getPackageData(resolvedName, dep.protocol, options.cwd, options.requestTimeout, options.retry, options.fastNpmMetaApiEndpoint, includeIntegrity)
  const { error, deprecated } = pkgData

  dep.pkgData = pkgData
  let err: Error | string | null = null
  let target: string | undefined

  if (error == null) {
    try {
      if (deprecated && deprecated[dep.currentVersion]) {
        dep.diff = null
        dep.targetVersion = dep.currentVersion
        dep.update = false
        return dep
      }

      const versionLocked = /^\d+/.test(dep.currentVersion)
      // Bare `--include-locked` historically checks exact versions within the minor range.
      // Explicit modes and per-package modes must keep their selected range.
      const targetMode = options.includeLocked && versionLocked && mergedMode === 'default'
        ? 'minor'
        : mergedMode

      target = getVersionOfRange(dep, targetMode as RangeMode, options)

      if (!target) {
        dep.diff = null
        dep.targetVersion = dep.currentVersion
        dep.update = false
        return dep
      }
    }
    catch (e: any) {
      err = e.message || e
    }
  }
  else {
    err = error
  }

  if (target)
    updateTargetVersion(dep, target, undefined, options.includeLocked)
  else
    dep.targetVersion = dep.currentVersion

  if (dep.targetVersion === dep.currentVersion) {
    dep.diff = null
    dep.update = false
  }

  try {
    const normalizedTargetVersion = getNormalizedMinForRange(target || dep.targetVersion)
    if (normalizedTargetVersion) {
      dep.latestVersionAvailable = getLatestVersionAvailable(dep, normalizedTargetVersion, options)

      const { nodecompat = true } = options
      if (nodecompat) {
        const currentNodeVersion = process.version
        const { nodeSemver } = dep.pkgData
        if (nodeSemver
          && normalizedTargetVersion
          && normalizedTargetVersion in nodeSemver) {
          dep.nodeCompatibleVersion = {
            compatible: satisfies(currentNodeVersion, nodeSemver[normalizedTargetVersion]),
            semver: nodeSemver[normalizedTargetVersion],
          }
        }
      }
    }
  }
  catch {}

  if (err) {
    dep.diff = 'error'
    dep.update = false
    dep.resolveError = err
    return dep
  }

  return dep
}

export const npmRegistry = {
  name: 'npm' as const,
  resolve: resolveNpmDependency,
  getDiff,
}
