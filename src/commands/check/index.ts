/* eslint-disable no-console */
import type { SingleBar } from 'cli-progress'
import type { Agent } from 'package-manager-detector'
import type {
  CheckOptions,
  PackageMeta,
} from '../../types'
import c from 'ansis'
import { builtinAddons } from '../../addons'
import { CheckPackages } from '../../api/check'
import { writePackage } from '../../manifests'
import { outputErr, outputJson, renderPackages } from './render'

export async function check(options: CheckOptions) {
  let exitCode = 0
  const bars = (options.loglevel === 'silent' || options.json)
    ? null
    : (await import('../../log')).createMultiProgressBar()
  let packagesBar: SingleBar | undefined
  const depBar = bars?.create(1, 0)

  let resolvePkgs: PackageMeta[] = []

  const { packages } = await CheckPackages(options, {
    afterPackagesLoaded(pkgs) {
      packagesBar = (options.recursive && pkgs.length)
        ? bars?.create(pkgs.length, 0, {
            type: c.cyan('pkg'),
            name: c.cyan(pkgs[0].name),
          })
        : undefined

      const totalDeps = pkgs.reduce((acc, pkg) => acc + pkg.deps.length, 0)
      depBar?.start(totalDeps, 0, {
        type: c.green('dep'),
        name: '',
      })
    },
    beforePackageStart(pkg) {
      packagesBar?.increment(0, {
        name: c.cyan(pkg.name),
      })
    },

    beforePackageWrite() {
      // disbale auto write
      return false
    },
    afterPackageEnd() {
      packagesBar?.increment(1)
    },
    afterPackagesEnd() {
      depBar?.stop()
    },
    onDependencyResolved(_pkgName, name, progress) {
      depBar?.update(progress, { name })
    },
  })
  resolvePkgs = packages

  bars?.stop()

  // In JSON mode we only report the resolved update info. `interactive` is
  // ignored and no tables, tips, install/update steps are printed.
  if (options.json) {
    outputJson(resolvePkgs, options)

    const hasChanges = resolvePkgs.length && resolvePkgs.some(i => i.resolved.some(j => j.update))

    if (options.write) {
      for (const pkg of resolvePkgs) {
        for (const addon of (options.addons || builtinAddons))
          await addon.postprocess?.(pkg, options)
        await writePackage(pkg, options)
      }
    }

    if (hasChanges && options.failOnOutdated)
      exitCode = 1

    return exitCode
  }

  if (options.interactive) {
    const { promptInteractive } = await import('./interactive')
    resolvePkgs = await promptInteractive(resolvePkgs, options)
  }

  const { lines, errLines } = renderPackages(resolvePkgs, options)

  const hasChanges = resolvePkgs.length && resolvePkgs.some(i => i.resolved.some(j => j.update))
  // Node.js version bumps (`.node-version` / `.nvmrc` / `devEngines.runtime`)
  // don't involve a package manager, so they must not trigger install/update
  // prompts on their own.
  const hasPackageManagerChanges = resolvePkgs.some(pkg =>
    pkg.resolved.some(dep => dep.update && dep.packageType !== 'node'),
  )
  if (!hasChanges) {
    if (errLines.length)
      outputErr(errLines)
    else
      console.log(c.green('dependencies are already up-to-date'))

    return exitCode
  }

  console.log(lines.join('\n'))

  if (!options.all) {
    const counter = resolvePkgs.reduce((counter, pkg) => {
      for (let i = 0; i < pkg.resolved.length; i++) {
        if (pkg.resolved[i].update)
          return ++counter
      }
      return counter
    }, 0)

    const last = resolvePkgs.length - counter

    if (last === 1)
      console.log(c.green('dependencies are already up-to-date in one package\n'))
    else if (last > 0)
      console.log(c.green(`dependencies are already up-to-date in ${last} packages\n`))
  }

  if (errLines.length)
    outputErr(errLines)

  if (options.interactive && !options.write) {
    const { default: prompts } = await import('@posva/prompts')
    options.write = await prompts([
      {
        name: 'write',
        type: 'confirm',
        initial: true,
        message: c.green('write to package.json'),
      },
    ]).then(r => r.write)
  }

  if (options.write) {
    for (const pkg of resolvePkgs) {
      // TODO: somehow make this field controlable by CLI?
      for (const addon of (options.addons || builtinAddons)) {
        await addon.postprocess?.(pkg, options)
      }
      await writePackage(pkg, options)
    }
  }

  // tips
  if (!options.write) {
    console.log()

    if (options.mode === 'default')
      console.log(`Run ${c.cyan('taze major')} to check major updates`)

    if (hasChanges) {
      if (options.failOnOutdated)
        exitCode = 1

      // Determine the most common package file type for the message
      const fileTypes = resolvePkgs
        .filter(pkg => pkg.resolved.some(dep => dep.update))
        .map(pkg => pkg.type)
      const hasPackageYaml = fileTypes.includes('package.yaml')
      const fileTypeName = hasPackageYaml ? 'package.yaml' : 'package.json'

      console.log(`Add ${c.green('-w')} to write to ${fileTypeName}`)
    }

    console.log()
  }
  else if (hasChanges) {
    const cwd = options.cwd || undefined
    let packageManager: Agent | undefined
    const needsNi = options.install || options.update || (!options.interactive && hasPackageManagerChanges)
    const ni = needsNi
      ? await import('@antfu/ni')
      : undefined

    if (!options.install && !options.update && !options.interactive && hasPackageManagerChanges) {
      packageManager = await ni!.detect({ cwd })

      // Determine the most common package file type for the message
      const fileTypes = resolvePkgs
        .filter(pkg => pkg.resolved.some(dep => dep.update))
        .map(pkg => pkg.type)
      const hasPackageYaml = fileTypes.includes('package.yaml')
      const fileTypeName = hasPackageYaml ? 'package.yaml' : 'package.json'

      console.log(
        packageManager
          ? c.yellow`ℹ changes written to ${fileTypeName}, run ${c.cyan`${packageManager} i`} to install updates.`
          : c.yellow`ℹ changes written to ${fileTypeName}, install updates with your preferred package manager.`,
      )
    }

    if (options.install || options.update || options.interactive) {
      // Determine the most common package file type for the message
      const fileTypes = resolvePkgs
        .filter(pkg => pkg.resolved.some(dep => dep.update))
        .map(pkg => pkg.type)
      const hasPackageYaml = fileTypes.includes('package.yaml')
      const fileTypeName = hasPackageYaml ? 'package.yaml' : 'package.json'

      console.log(c.yellow(`ℹ changes written to ${fileTypeName}`))
    }

    if (options.interactive && !options.install && hasPackageManagerChanges) {
      const { default: prompts } = await import('@posva/prompts')
      options.install = await prompts([
        {
          name: 'install',
          type: 'confirm',
          initial: true,
          message: c.green('install now'),
        },
      ]).then(r => r.install)
    }

    if (options.install) {
      const { parseNi, run } = ni ?? await import('@antfu/ni')
      console.log(c.magenta('installing...'))
      console.log()

      await run(parseNi, [], { cwd })
    }

    if (options.update) {
      const { detect, parseNup, run } = ni ?? await import('@antfu/ni')
      packageManager ||= await detect({ cwd })
      console.log(c.magenta('updating...'))
      console.log()

      await run(parseNup, [
        options.recursive && '-r',
        packageManager === 'pnpm' && '--no-save',
      ].filter(Boolean) as string[], { cwd })
    }
  }

  return exitCode
}
