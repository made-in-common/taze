import type { PnpmWorkspaceYaml } from 'pnpm-workspace-yaml'
import type { CommonOptions, PnpmWorkspaceMeta, RawDep } from '../../types'
import type { Manifest } from '../types'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join, resolve } from 'pathe'
import { dumpDependencies, parseDependency } from '../dependencies'

async function loadPnpmWorkspace(
  relative: string,
  options: CommonOptions,
  shouldUpdate: (name: string) => boolean,
): Promise<PnpmWorkspaceMeta[]> {
  const filepath = resolve(options.cwd ?? '', relative)
  const [rawText, { getCatalogEntries, getOverridesRules, isGroupedOverrides, parsePnpmWorkspaceYaml }] = await Promise.all([
    readFile(filepath, 'utf-8'),
    import('pnpm-workspace-yaml'),
  ])
  const context = parsePnpmWorkspaceYaml(rawText)
  const raw = context.getDocument().toJSON()

  const catalogs: PnpmWorkspaceMeta[] = []

  function createPnpmWorkspaceEntry(
    name: string,
    map: Record<string, string>,
    overrideKey = false,
  ): PnpmWorkspaceMeta {
    const deps: RawDep[] = Object.entries(map)
      .map(([pkg, version]) => parseDependency({
        name: pkg,
        version,
        type: 'pnpm-workspace',
        shouldUpdate,
        overrideKey,
      }))

    return {
      name,
      private: true,
      version: '',
      type: 'pnpm-workspace.yaml',
      relative,
      filepath,
      raw,
      context,
      deps,
      resolved: [],
    } satisfies PnpmWorkspaceMeta
  }

  const defaultCatalog = getCatalogEntries(raw?.catalog)
  if (defaultCatalog) {
    catalogs.push(
      createPnpmWorkspaceEntry('pnpm-catalog:default', defaultCatalog),
    )
  }

  if (raw?.catalogs) {
    for (const key of Object.keys(raw.catalogs)) {
      const entries = getCatalogEntries(raw.catalogs[key])
      if (entries)
        catalogs.push(createPnpmWorkspaceEntry(`pnpm-catalog:${key}`, entries))
    }
  }

  const overrides = getOverridesRules(raw?.overrides)
  if (overrides) {
    const path = isGroupedOverrides(raw.overrides)
      ? 'overrides.rules'
      : 'overrides'
    catalogs.push(
      createPnpmWorkspaceEntry(`pnpm-workspace:${path}`, overrides, true),
    )
  }

  return catalogs
}

export async function writePnpmWorkspace(
  pkg: PnpmWorkspaceMeta,
  _options: CommonOptions,
) {
  const versions = dumpDependencies(pkg.resolved, 'pnpm-workspace')

  if (!Object.keys(versions).length)
    return

  if (pkg.name.startsWith('pnpm-catalog:')) {
    const catalogName = pkg.name.replace('pnpm-catalog:', '')
    for (const [key, targetVersion] of Object.entries(versions)) {
      pkg.context.setPackage(catalogName, key, targetVersion)
    }
  }
  else {
    const paths = pkg.name.replace('pnpm-workspace:', '').split(/\./g)
    for (const [key, targetVersion] of Object.entries(versions)) {
      pkg.context.setPath([...paths, key], targetVersion)
    }
  }

  if (pkg.context.hasChanged()) {
    await writeYaml(pkg, pkg.context)
  }
}

function writeYaml(pkg: PnpmWorkspaceMeta, document: PnpmWorkspaceYaml) {
  return writeFile(pkg.filepath, document.toString(), 'utf8')
}

export const pnpmWorkspaceManifest: Manifest = {
  name: 'pnpm-workspace.yaml',
  type: 'pnpm-workspace.yaml',
  order: -1,
  match: filepath => filepath.endsWith('pnpm-workspace.yaml'),
  async discover(options) {
    const cwd = resolve(options.cwd || process.cwd())
    return existsSync(join(cwd, 'pnpm-workspace.yaml'))
      ? ['pnpm-workspace.yaml']
      : []
  },
  load: loadPnpmWorkspace,
  write: (pkg, options) => writePnpmWorkspace(pkg as PnpmWorkspaceMeta, options),
}
