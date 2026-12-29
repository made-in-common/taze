import type { SemVerRange } from 'verkit'
import type { CheckOptions, CommonOptions } from '../types'
import { toArray } from '@antfu/utils'
import { satisfies, tryParseRange } from 'verkit'
import { filterToRegex } from './dependenciesFilter'

const EXCLUDE_RANGE_OPTIONS = { includePrerelease: true } as const
const parsedExcludeRangeCache = new Map<string, SemVerRange | null>()

function getParsedExcludeRange(range: string): SemVerRange | null {
  let parsed = parsedExcludeRangeCache.get(range)
  if (parsed === undefined) {
    if (parsedExcludeRangeCache.size >= 1000)
      parsedExcludeRangeCache.clear()
    parsed = tryParseRange(range, EXCLUDE_RANGE_OPTIONS)
    parsedExcludeRangeCache.set(range, parsed)
  }
  return parsed
}

export function isCatalogExcluded(name: string, options: CommonOptions) {
  return toArray(options.excludeCatalogs).includes(name)
}

export function getPackageMode(pkgName: string, options: CheckOptions) {
  if (!options.packageMode)
    return undefined

  for (const name of Object.keys(options.packageMode)) {
    const regex = filterToRegex(name)
    if (regex.test(pkgName))
      return options.packageMode[name]
  }
  return undefined
}

// Parses `name`/`name@range` selectors (e.g. `webpack`, `typescript@7`, `typescript@^7||^8`)
// and resolves, for a given package name, either:
// - `true` — the package name itself matched a selector with no version part, i.e. fully excluded
// - `string[]` — the semver ranges (possibly empty) that should be treated as excluded versions
function resolveNameVersionSelectors(pkgName: string, selectors: string[]): true | string[] {
  const ranges: string[] = []

  for (const selector of selectors) {
    const trimmed = selector.trim()
    if (!trimmed)
      continue

    const versionSeparatorIndex = trimmed.startsWith('/')
      ? -1
      : trimmed.lastIndexOf('@')
    const name = versionSeparatorIndex > 0
      ? trimmed.slice(0, versionSeparatorIndex)
      : trimmed

    if (!filterToRegex(name).test(pkgName))
      continue

    if (versionSeparatorIndex <= 0)
      return true

    const versionRanges = trimmed
      .slice(versionSeparatorIndex + 1)
      .split('||')
      .map(range => range.trim())
      .filter(Boolean)

    ranges.push(...versionRanges)
  }

  return ranges
}

export function getMaturityPeriodExcludeRanges(pkgName: string, options: CheckOptions): true | string[] {
  return resolveNameVersionSelectors(pkgName, toArray(options.maturityPeriodExclude).flatMap(item => item.split(',')))
}

// Supports `name@range` selectors in `--exclude`/`--include` (e.g. `typescript@7`) so a specific
// major/minor/range of a package can be excluded from the candidate versions without excluding
// the whole package from being checked/updated.
export function getExcludeVersionRanges(pkgName: string, options: CheckOptions): true | string[] {
  return resolveNameVersionSelectors(pkgName, toArray(options.exclude).flatMap(item => item.split(',')))
}

export function isVersionInExcludedRanges(version: string, ranges: string[]) {
  for (const range of ranges) {
    const parsed = getParsedExcludeRange(range)
    if (parsed && satisfies(version, parsed))
      return true
  }

  return false
}
