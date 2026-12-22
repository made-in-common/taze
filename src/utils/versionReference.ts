import type { RangeMode } from '../types'
import { coerce, comparePrerelease } from 'verkit'

/**
 * Parse and select numeric version references such as those in `.node-version`
 * / `.nvmrc` files: an optional `v` prefix and one to three numeric segments
 * (`22`, `22.14`, `v22.14.0`). Aliases (`lts/*`), ranges and prereleases don't
 * match.
 */

const VERSION_REFERENCE_RE = /^(v?)(\d+)(?:\.(\d+))?(?:\.(\d+))?([-+].*)?$/

export interface ParsedVersionReference {
  raw: string
  prefix: '' | 'v'
  major: number
  minor: number
  patch: number
  /** number of numeric segments present (1 for `22`, 3 for `22.14.0`) */
  segments: number
  prerelease: boolean
}

export function parseVersionReference(value: string): ParsedVersionReference | null {
  const match = VERSION_REFERENCE_RE.exec(value)
  if (!match)
    return null

  return {
    raw: value,
    prefix: match[1] as '' | 'v',
    major: Number(match[2]),
    minor: Number(match[3] ?? 0),
    patch: Number(match[4] ?? 0),
    segments: match[4] != null
      ? 3
      : match[3] != null
        ? 2
        : 1,
    prerelease: match[5]?.startsWith('-') ?? false,
  }
}

export function compareVersionReferences(a: ParsedVersionReference, b: ParsedVersionReference): number {
  const order = (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch)
  if (order)
    return order
  // stable releases sort after their prereleases
  if (a.prerelease !== b.prerelease) {
    return a.prerelease
      ? -1
      : 1
  }
  if (a.prerelease) {
    const pa = coerce(a.raw, { includePrerelease: true })
    const pb = coerce(b.raw, { includePrerelease: true })
    if (pa?.prerelease && pb?.prerelease) {
      const pre = comparePrerelease(pa, pb)
      if (pre)
        return pre
    }
  }
  return a.raw.localeCompare(b.raw)
}

/**
 * Render `version` using the prefix and numeric granularity of `template`, so
 * `22` -> `24` stays major-only and `v22.14.0` -> `v24.1.0` stays full. A
 * prerelease is written in full, as it has no shorter form.
 */
export function formatVersionReference(version: ParsedVersionReference, template: ParsedVersionReference): string {
  if (version.prerelease)
    return `${template.prefix}${version.raw.replace(/^v/, '')}`
  const numeric = [version.major, version.minor, version.patch].slice(0, template.segments).join('.')
  return `${template.prefix}${numeric}`
}

/**
 * Pick the update target from `versions` (already filtered by the caller),
 * honoring the range mode and keeping the current reference's granularity.
 */
export function selectVersionTarget(currentValue: string, versions: string[], mode: RangeMode) {
  const current = parseVersionReference(currentValue)
  if (!current)
    return

  const allowPrerelease = mode === 'newest' || mode === 'next' || current.prerelease
  const candidates = versions
    .map(parseVersionReference)
    .filter((v): v is ParsedVersionReference => {
      if (!v || (!allowPrerelease && v.prerelease) || compareVersionReferences(v, current) <= 0)
        return false
      if (mode === 'patch')
        return v.major === current.major && v.minor === current.minor
      if (mode === 'minor' || mode === 'default' || mode === 'stable')
        return v.major === current.major
      return true
    })
    .sort(compareVersionReferences)

  const best = candidates.at(-1)
  return best && {
    target: formatVersionReference(best, current),
    resolvedVersion: best.raw,
  }
}
