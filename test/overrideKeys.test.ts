import { expect, it } from 'vitest'
import { parseOverrideKey, parseOverridePackageName } from '../src/utils/package'

// pnpm override key grammar:
//   override-key = [package-selector ">"] package-selector [dependency-type]
//   dependency-type = ":prod" / ":optional" / ":peer"
// https://pnpm.io/settings/dependency-resolution#override-key-syntax
it('parses the target package out of an overrides key', () => {
  expect(parseOverridePackageName('vue')).toBe('vue')
  expect(parseOverridePackageName('@types/node')).toBe('@types/node')
  expect(parseOverridePackageName('vue:peer')).toBe('vue')
  expect(parseOverridePackageName('@types/node:peer')).toBe('@types/node')
  expect(parseOverridePackageName('@scope/*:optional')).toBe('@scope/*')
  expect(parseOverridePackageName('stylelint:prod')).toBe('stylelint')
})

it('parses nested overrides keys', () => {
  expect(parseOverridePackageName('vite@5>esbuild')).toBe('esbuild')
  expect(parseOverridePackageName('react-dom>react:peer')).toBe('react')
  expect(parseOverridePackageName('top@>=1>leaf:peer')).toBe('leaf')
})

// A key's version specifier limits which parents the override applies to. It is
// not the package to look up, and the registry would filter candidate versions
// by it (`vue@^2` only returns 2.x).
it('drops the selector version', () => {
  expect(parseOverridePackageName('vue@^2:peer')).toBe('vue')
  expect(parseOverridePackageName('foo@^1.0.0>bar@2')).toBe('bar')
  expect(parseOverridePackageName('typescript@5.0.0')).toBe('typescript')
  expect(parseOverridePackageName('typescript@>=4.0.0 <5.0.0')).toBe('typescript')
  expect(parseOverridePackageName('@foo/bar@1.0.0')).toBe('@foo/bar')
  expect(parseOverridePackageName('leaf@')).toBe('leaf')
})

it('reports the dependency type an overrides key is limited to', () => {
  expect(parseOverrideKey('foo@1> bar:peer')).toStrictEqual({ name: 'bar', dependencyType: 'peer' })
  expect(parseOverrideKey('vue:peer')).toStrictEqual({ name: 'vue', dependencyType: 'peer' })
  expect(parseOverrideKey('@types/node:prod')).toStrictEqual({ name: '@types/node', dependencyType: 'prod' })
  expect(parseOverrideKey('vite@5>esbuild:optional')).toStrictEqual({ name: 'esbuild', dependencyType: 'optional' })
  expect(parseOverrideKey('react-dom>react:peer')).toStrictEqual({ name: 'react', dependencyType: 'peer' })
  expect(parseOverrideKey('vue@^2')).toStrictEqual({ name: 'vue', dependencyType: undefined })
})
