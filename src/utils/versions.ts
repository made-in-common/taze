import type { SemVer, SemVerRange } from 'verkit'
import type { RangeMode } from '../types'
import { compare, findMinimumForRange, isGreaterThan, isPrerelease, normalize, normalizeRange, satisfies, tryParse, tryParseRange } from 'verkit'

const ISO_UTC_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function hasPrereleaseTag(version: string): boolean {
  const dashIndex = version.indexOf('-')
  if (dashIndex === -1)
    return false
  const plusIndex = version.indexOf('+')
  return plusIndex === -1 || dashIndex < plusIndex
}

function rangeAllowsPrerelease(range: SemVerRange | string): boolean {
  if (typeof range === 'string')
    return true
  if (range.options.includePrerelease)
    return true
  return range.sets.some(set => set.some(c => Boolean(c.version?.prerelease?.length)))
}

export function getVersionRangePrefix(v: string) {
  const leadings = ['>=', '<=', '>', '<', '~', '^', '=']
  const ver = v.trim()

  if (ver === '*' || ver === '')
    return '*'
  if (ver[0] === '~' || ver[0] === '^')
    return ver[0]
  for (const leading of leadings) {
    if (ver.startsWith(leading))
      return leading
  }
  if (/[x*]/i.test(ver)) {
    const parts = ver.split('.')
    const isWildcard = (part?: string) => part === 'x' || part === 'X' || part === '*'
    if (isWildcard(parts[0]))
      return '*'
    if (isWildcard(parts[1]))
      return '^'
    if (isWildcard(parts[2]))
      return '~'
  }
  if (+ver[0] < 10)
    return ''
  return null
}

export function changeVersionRange(version: string, mode: Exclude<RangeMode, 'latest' | 'newest' | 'stable' | 'next'>) {
  if (!normalizeRange(version))
    return null

  if (mode === 'default')
    return version

  const min = findMinimumForRange(version)
  if (!min)
    return null

  return {
    major: '>=',
    minor: '^',
    patch: '~',
  }[mode] + normalize(min)
}

function applyVersionRangePrefix(version: string | null, prefix: string | null) {
  if (version == null || prefix == null)
    return null

  if (prefix === '*')
    return '*'

  return prefix + version
}

// A lower bound followed by an upper bound, like `>=6.0.0 <7.0.0`
const BOUNDED_RANGE_RE = /^(>=|>)\s*\S+\s+(<=?\s*\S+)$/

export function getPrefixedVersion(current: string, target: string) {
  const boundedMatch = current.trim().match(BOUNDED_RANGE_RE)
  if (boundedMatch) {
    const [, lowerOp, upperBound] = boundedMatch
    const normalizedUpper = upperBound.replace(/\s+/g, '')
    if (satisfies(target, normalizedUpper, { includePrerelease: true })) {
      const candidate = `${lowerOp}${target} ${normalizedUpper}`
      if (findMinimumForRange(candidate))
        return candidate
      if (lowerOp === '>')
        return `>=${target} ${normalizedUpper}`
    }
  }

  const prefix = getVersionRangePrefix(current)
  return applyVersionRangePrefix(
    target,
    prefix,
  )
}

/**
 * Extract the prerelease channel from a version, e.g. `beta` from
 * `1.0.0-beta.20` or `1.0.0-beta.9-e89174b`, or `rc` from `1.0.0-rc.1`.
 * Returns undefined when there is no alphabetic prerelease identifier.
 */
function getPrereleaseChannel(version: string): string | undefined {
  const dashIndex = version.indexOf('-')
  if (dashIndex === -1)
    return undefined

  // drop build metadata, then take the first dot-separated prerelease identifier
  const first = version.slice(dashIndex + 1).split('+')[0].split('.')[0]
  const match = first.match(/^[a-z]+/i)
  return match ? match[0] : undefined
}

export function getMaxSatisfying(versions: string[], current: string, mode: RangeMode, tags: Record<string, string>): string | undefined {
  let version: string | null = null

  if (mode === 'latest') {
    const latest = tags.latest
    if (versions.includes(latest)) {
      version = latest
    }
    else {
      const currentMin = findMinimumForRange(current)
      const currentIsPrerelease = !!currentMin && isPrerelease(currentMin)
      const latestIsPrerelease = !!latest && isPrerelease(latest)
      // only consider prerelease candidates if either the currently installed
      // version or the registry's `latest` tag is itself on a prerelease track
      const allowPrerelease = currentIsPrerelease || latestIsPrerelease
      const parsedLatest = latest
        ? tryParse(latest)
        : null

      // Equivalent to `candidates.at(-1)`: scan from the end and stop on the first match.
      for (let i = versions.length - 1; i >= 0; i--) {
        const ver = versions[i]
        if (!allowPrerelease && hasPrereleaseTag(ver))
          continue
        if (parsedLatest) {
          const parsedVer = tryParse(ver)
          if (!parsedVer || compare(parsedVer, parsedLatest) > 0)
            continue
        }
        version = ver
        break
      }
    }
  }
  else if (mode === 'newest') {
    version = versions.at(-1)!
  }
  else if (mode === 'next') {
    version = tags.next && versions.includes(tags.next)
      ? tags.next
      : versions.at(-1) ?? null
  }
  else if (mode === 'stable') {
    const rangeText = changeVersionRange(current, 'default')
    if (!rangeText)
      return
    // parse the range once, not once per version
    const range = tryParseRange(rangeText) ?? rangeText

    versions
      .filter(ver => !ver.includes('-'))
      .forEach((ver) => {
        if (satisfies(ver, range)) {
          if (!version || isGreaterThan(ver, version))
            version = ver
        }
      })
  }
  else if (mode === 'default' && (current === '*' || current.trim() === '')) {
    return
  }
  else {
    const rangeText = changeVersionRange(current, mode)
    if (!rangeText)
      throw new Error('invalid_range')
    // parse the range once, not once per version
    const range = tryParseRange(rangeText) ?? rangeText

    let maxVersion: string | null = tags.latest
    if (!satisfies(maxVersion, range))
      maxVersion = null

    // When the range targets a prerelease channel but the `latest` dist-tag
    // doesn't apply (e.g. `latest` still points at a stable release), fall back
    // to that channel's own dist-tag as the cap. Without a cap, semver ranks a
    // build-hash prerelease like `1.0.0-beta.9-e89174b` above `1.0.0-beta.20`
    // (an alphanumeric identifier outranks a numeric one), so a stray snapshot
    // publish would win over the real newest beta. See #256.
    if (!maxVersion) {
      const min = findMinimumForRange(current)
      const channel = min && isPrerelease(min)
        ? getPrereleaseChannel(normalize(min)!)
        : undefined
      const channelTag = channel ? tags[channel] : undefined
      if (channelTag && satisfies(channelTag, range))
        maxVersion = channelTag
    }

    if (maxVersion && versions.includes(maxVersion))
      return maxVersion

    const allowPrerelease = rangeAllowsPrerelease(range)
    const parsedMax = maxVersion
      ? tryParse(maxVersion)
      : null
    let bestParsed: SemVer | null = null

    for (let i = 0; i < versions.length; i++) {
      const ver = versions[i]
      if (!allowPrerelease && hasPrereleaseTag(ver))
        continue
      const parsedVer = tryParse(ver)
      if (!parsedVer || !satisfies(parsedVer, range))
        continue
      if (parsedMax && compare(parsedVer, parsedMax) > 0)
        continue
      if (!bestParsed || compare(parsedVer, bestParsed) > 0) {
        bestParsed = parsedVer
        version = ver
      }
    }
  }

  if (!version)
    return

  return version
}

export function filterDeprecatedVersions(versions: string[], deprecated: Record<string, string | boolean>): string[] {
  return versions.filter(version => !deprecated[version])
}

export function filterVersionsByMaturityPeriod(
  versions: string[],
  time: Record<string, string> | undefined,
  maturityPeriodDays: number,
): string[] {
  if (!time || maturityPeriodDays <= 0) {
    return versions
  }

  const cutoffMs = Date.now() - (maturityPeriodDays * 24 * 60 * 60 * 1000)
  const cutoffIso = new Date(cutoffMs).toISOString()

  return versions.filter((version) => {
    const versionTime = time[version]
    if (!versionTime) {
      return true
    }

    // Standard npm ISO-8601 UTC timestamps (`YYYY-MM-DDTHH:mm:ss.sssZ`) compare
    // identically as strings without allocating a Date per version.
    if (versionTime.length === 24 && ISO_UTC_MS_RE.test(versionTime))
      return versionTime < cutoffIso

    return Date.parse(versionTime) < cutoffMs
  })
}
