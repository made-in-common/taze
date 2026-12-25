import type { CheckOptions } from '../src'
import { expect, it } from 'vitest'
import schema from '../schema.json'
import { LOG_LEVELS, MODE_CHOICES, SORT_CHOICES } from '../src/constants'

// `addons` and `manifests` hold functions, so JSON config files can't set them.
// Typed as a record so that a new option fails the type check until it's listed.
const jsonOptions: Record<Exclude<keyof CheckOptions, 'addons' | 'manifests'>, true> = {
  all: true,
  concurrency: true,
  cwd: true,
  depFields: true,
  exclude: true,
  failOnError: true,
  failOnOutdated: true,
  fastNpmMetaApiEndpoint: true,
  force: true,
  githubActions: true,
  global: true,
  group: true,
  ignoreOtherWorkspaces: true,
  ignorePaths: true,
  include: true,
  includeLocked: true,
  install: true,
  interactive: true,
  json: true,
  loglevel: true,
  maturityPeriod: true,
  maturityPeriodExclude: true,
  mode: true,
  nodecompat: true,
  nodeVersion: true,
  packageMode: true,
  peer: true,
  recursive: true,
  requestTimeout: true,
  retry: true,
  silent: true,
  sort: true,
  timediff: true,
  update: true,
  write: true,
}

it('schema.json covers every option a JSON config file can set', () => {
  const { $schema, ...properties } = schema.properties
  expect(Object.keys(properties).sort()).toEqual(Object.keys(jsonOptions).sort())
})

it('schema.json lists the same choices as the CLI', () => {
  const { loglevel, mode, packageMode, sort } = schema.properties
  expect(loglevel.enum).toEqual(LOG_LEVELS)
  expect(sort.enum).toEqual(SORT_CHOICES)
  expect(mode.enum).toEqual(MODE_CHOICES)
  expect(packageMode.additionalProperties.enum).toEqual([
    ...MODE_CHOICES.filter(mode => mode !== 'default'),
    'ignore',
  ])
})
