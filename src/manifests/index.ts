import type { CommonOptions, PackageMeta } from '../types'
import type { Manifest } from './types'
import { existsSync } from 'node:fs'
import process from 'node:process'
import { up as findUp } from 'empathic/find'
import { dirname, join, resolve } from 'pathe'
import { DEFAULT_IGNORE_PATHS } from '../constants'
import { createDependenciesFilter } from '../utils/dependenciesFilter'
import { bunWorkspaceManifest } from './bun-workspace'
import { githubActionsManifest } from './github-action'
import { nodeVersionManifest } from './node-version'
import { packageJsonManifest } from './package-json'
import { packageYamlManifest } from './package-yaml'
import { pnpmWorkspaceManifest } from './pnpm-workspace'
import { yarnWorkspaceManifest } from './yarn-workspace'

export { dumpDependencies, parseDependencies } from './dependencies'
export type { Manifest } from './types'

/**
 * The built-in manifests — the file-source axis. Register a new built-in file
 * source by adding it here; discovery and write routing pick it up
 * automatically. Users can supply extra ones via `options.manifests`.
 */
const WORKSPACE_MARKERS = [
  '.git',
  'pnpm-workspace.yaml',
  '.yarnrc.yml',
  'bun.lockb',
  'bun.lock',
] as const

export const builtinManifests: Manifest[] = [
  yarnWorkspaceManifest,
  pnpmWorkspaceManifest,
  packageJsonManifest,
  packageYamlManifest,
  bunWorkspaceManifest,
  githubActionsManifest,
  nodeVersionManifest,
]

/**
 * The effective manifest list for the given options: user-provided custom
 * manifests first (so they take precedence when matching / routing writes),
 * followed by the built-ins.
 */
export function getManifests(options: CommonOptions): Manifest[] {
  return options.manifests?.length
    ? [
        ...options.manifests,
        ...builtinManifests,
      ]
    : builtinManifests
}

function isManifestEnabled(manifest: Manifest, options: CommonOptions): boolean {
  return manifest.enabled?.(options) ?? true
}

export async function writePackage(
  pkg: PackageMeta,
  options: CommonOptions,
) {
  const manifest = getManifests(options).find(m =>
    Array.isArray(m.type)
      ? m.type.includes(pkg.type as any)
      : m.type === pkg.type,
  )
  if (!manifest)
    throw new Error(`Unsupported package type: ${pkg.type}`)
  return manifest.write(pkg, options)
}

export async function loadPackage(
  relative: string,
  options: CommonOptions,
  shouldUpdate: (name: string) => boolean,
): Promise<PackageMeta[]> {
  const filepath = resolve(options.cwd ?? '', relative)
  const manifest = getManifests(options).find(m => isManifestEnabled(m, options) && m.match(filepath))
    ?? packageJsonManifest
  return manifest.load(relative, options, shouldUpdate)
}

/**
 * Discover `package.json` / `package.yaml` files. package.yaml takes priority
 * over package.json in the same directory, and `ignoreOtherWorkspaces` prunes
 * nested packages that belong to a different workspace root.
 */
async function discoverPackageFiles(options: CommonOptions): Promise<string[]> {
  const cwd = resolve(options.cwd || process.cwd())
  let packagesNames: string[] = []

  if (options.recursive) {
    const { glob } = await import('tinyglobby')
    // Single filesystem traversal for both package.yaml and package.json
    const allPackages = await glob(['**/package.yaml', '**/package.json'], {
      ignore: DEFAULT_IGNORE_PATHS.concat(options.ignorePaths || []),
      cwd: options.cwd,
      onlyFiles: true,
      dot: false,
      expandDirectories: false,
    })

    // Prioritize package.yaml over package.json in the same directory
    const packageDirs = new Set<string>()
    const jsonPackages: string[] = []

    for (const pkgPath of allPackages) {
      if (pkgPath.endsWith('package.yaml')) {
        packagesNames.push(pkgPath)
        packageDirs.add(dirname(pkgPath))
      }
      else {
        jsonPackages.push(pkgPath)
      }
    }

    for (const jsonPkg of jsonPackages) {
      if (!packageDirs.has(dirname(jsonPkg)))
        packagesNames.push(jsonPkg)
    }
  }
  else {
    if (existsSync(join(cwd, 'package.json')))
      packagesNames.push('package.json')
    if (existsSync(join(cwd, 'package.yaml')))
      packagesNames.push('package.yaml')
  }

  packagesNames = packagesNames.sort((a, b) => a.localeCompare(b))

  if (options.ignoreOtherWorkspaces) {
    const dirIsOtherWorkspace = new Map<string, boolean>()

    const isOtherWorkspaceDir = (dir: string): boolean => {
      const cached = dirIsOtherWorkspace.get(dir)
      if (cached !== undefined)
        return cached

      const result = WORKSPACE_MARKERS.some((marker) => {
        const found = findUp(marker, { cwd: dir, last: cwd })
        return Boolean(found && dirname(found) !== cwd)
      })
      dirIsOtherWorkspace.set(dir, result)
      return result
    }

    packagesNames = packagesNames.filter((packagePath) => {
      if (!packagePath.includes('/'))
        return true
      return !isOtherWorkspaceDir(dirname(join(cwd, packagePath)))
    })
  }

  return packagesNames
}

export async function loadPackages(options: CommonOptions): Promise<PackageMeta[]> {
  const filter = createDependenciesFilter(options.include, options.exclude)

  // Collect discovery results from every source in parallel, tagged with a load order.
  // package.json / package.yaml share the core discovery (order 0); catalog
  // files load before them (negative order) and GitHub Actions after (order 1).
  const enabledDiscoverers = getManifests(options).filter(m => m.discover && isManifestEnabled(m, options))

  const groups = await Promise.all([
    discoverPackageFiles(options).then(paths => ({ order: 0, paths })),
    ...enabledDiscoverers.map(manifest =>
      manifest.discover!(options).then(paths => ({ order: manifest.order ?? 0, paths })),
    ),
  ])

  groups.sort((a, b) => a.order - b.order)
  const packagesNames = groups.flatMap(g => g.paths)

  const packages = (await Promise.all(
    packagesNames.map(
      relative => loadPackage(relative, options, filter),
    ),
  )).flat()

  return packages
}
