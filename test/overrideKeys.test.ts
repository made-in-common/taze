import { expect, it } from 'vitest'
import { parseOverrideKey } from '../src/utils/package'

// pnpm override key grammar:
//   override-key = [package-selector ">"] package-selector [dependency-type]
//   dependency-type = ":prod" / ":optional" / ":peer"
// https://pnpm.io/settings/dependency-resolution#override-key-syntax
it('parses the target package out of an overrides key', () => {
  expect(parseOverrideKey('vue').name).toBe('vue')
  expect(parseOverrideKey('@types/node').name).toBe('@types/node')
  expect(parseOverrideKey('vue:peer').name).toBe('vue')
  expect(parseOverrideKey('@types/node:peer').name).toBe('@types/node')
  expect(parseOverrideKey('@scope/*:optional').name).toBe('@scope/*')
  expect(parseOverrideKey('stylelint:prod').name).toBe('stylelint')
})

it('parses nested overrides keys', () => {
  expect(parseOverrideKey('vite@5>esbuild').name).toBe('esbuild')
  expect(parseOverrideKey('react-dom>react:peer').name).toBe('react')
  expect(parseOverrideKey('top@>=1>leaf:peer').name).toBe('leaf')
})

// npm's nested `.` key overrides the package of the object it sits in.
it('resolves a nested `.` key to its parent', () => {
  expect(parseOverrideKey('.', ['vite']).name).toBe('vite')
  expect(parseOverrideKey('.', ['vitest', '@vitest/browser']).name).toBe('@vitest/browser')
  expect(parseOverrideKey('.', ['vite@7']).name).toBe('vite')
  expect(parseOverrideKey('esbuild', ['vite']).name).toBe('esbuild')
})

// A key's version specifier limits which parents the override applies to. It is
// not the package to look up, and the registry would filter candidate versions
// by it (`vue@^2` only returns 2.x).
it('drops the selector version', () => {
  expect(parseOverrideKey('vue@^2:peer').name).toBe('vue')
  expect(parseOverrideKey('foo@^1.0.0>bar@2').name).toBe('bar')
  expect(parseOverrideKey('typescript@5.0.0').name).toBe('typescript')
  expect(parseOverrideKey('typescript@>=4.0.0 <5.0.0').name).toBe('typescript')
  expect(parseOverrideKey('@foo/bar@1.0.0').name).toBe('@foo/bar')
  expect(parseOverrideKey('leaf@').name).toBe('leaf')
})

it('reports the dependency type an overrides key is limited to', () => {
  expect(parseOverrideKey('foo@1> bar:peer')).toStrictEqual({ name: 'bar', dependencyType: 'peer' })
  expect(parseOverrideKey('vue:peer')).toStrictEqual({ name: 'vue', dependencyType: 'peer' })
  expect(parseOverrideKey('@types/node:prod')).toStrictEqual({ name: '@types/node', dependencyType: 'prod' })
  expect(parseOverrideKey('vite@5>esbuild:optional')).toStrictEqual({ name: 'esbuild', dependencyType: 'optional' })
  expect(parseOverrideKey('react-dom>react:peer')).toStrictEqual({ name: 'react', dependencyType: 'peer' })
  expect(parseOverrideKey('vue@^2')).toStrictEqual({ name: 'vue', dependencyType: undefined })
})
