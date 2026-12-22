import type { DepType } from '../types'

/**
 * Parse input string like `package-1/package-2` to an array of packages
 */
export function parseYarnPackagePath(input: string): string[] {
  return input.match(/(@[^/]+\/)?([^/]+)/g) || []
}

export function isOverridesSource(source: DepType): boolean {
  return source === 'pnpm.overrides' || source === 'overrides'
}

// pnpm separates a parent selector from the target selector with `>` when the
// character before it is not a space, `|` or `@` (the `@` rule keeps the `>`
// of a `>=` range inside a specifier, `foo@>=1>bar`), and it is not itself
// part of a `>=` operator (`typescript@>=4.0.0`).
const overridesTargetSeparator = /(?<=[^\s|@=])>(?!=)/

const dependencyTypeSuffix = /:(prod|optional|peer)$/

export interface OverrideKey {
  /** The package the key points at, without selector versions. */
  name: string
  /** The dependency group the override is limited to, if any. */
  dependencyType?: 'prod' | 'optional' | 'peer'
}
/**
 * Parse an overrides key, following pnpm's key grammar:
 * `[parent-selector ">"] target-selector [":prod" | ":optional" | ":peer"]`.
 * Selector versions are dropped too: they limit which parents the override
 * applies to, they are not the package to look up.
 *
 * - `vue:peer` → `{ name: 'vue', dependencyType: 'peer' }`
 * - `top@>=1>leaf:peer` → `{ name: 'leaf', dependencyType: 'peer' }`
 * - `vue@^2:optional` → `{ name: 'vue', dependencyType: 'optional' }`
 *
 * npm's nested `.` key overrides its parent package, so with `parents` it
 * resolves to the last parent's key.
 *
 * @see https://pnpm.io/settings/dependency-resolution#override-key-syntax
 */
export function parseOverrideKey(input: string, parents?: string[]): OverrideKey {
  if (input === '.' && parents?.length)
    input = parents.at(-1)!
  // pnpm trims the parent and the target separately, so a space after `>` is
  // not part of the package name.
  const target = input.trim().split(overridesTargetSeparator).pop()!.trim()
  const dependencyType = dependencyTypeSuffix.exec(target)
  const selector = dependencyType
    ? target.slice(0, -dependencyType[0].length)
    : target
  // The first `@` after the initial character opens the selector version, so a
  // leading `@` of a scoped name survives.
  const versionIndex = selector.indexOf('@', 1)
  return {
    name: versionIndex === -1
      ? selector
      : selector.slice(0, versionIndex),
    dependencyType: dependencyType?.[1] as OverrideKey['dependencyType'],
  }
}
