import type { CAC } from 'cac'
import type { CliOptions } from './config'
import type { RangeMode } from './types'
import process from 'node:process'
import { cac } from 'cac'
import pkgJson from '../package.json'
import { LOG_LEVELS, MODE_CHOICES, SORT_CHOICES } from './constants'

const cli: CAC = cac('taze')

const command = cli
  .command('[mode]', `Update mode (version range to check). Available: ${MODE_CHOICES.join(' | ')}`)
  .option('--cwd, -C <cwd>', 'specify the current working directory')
  .option('--loglevel <level>', `log level (${LOG_LEVELS.join('|')})`)
  .option('--fail-on-outdated', 'exit with code 1 if outdated dependencies are found')
  .option('--silent, -s', 'complete silent')
  .option('--recursive, -r', 'recursively search for package.json in subdirectories')
  .option('--force, -f', 'force fetching from server, bypass cache')
  .option('--fast-npm-meta-api-endpoint <url>', 'API endpoint for fetching npm package metadata via fast-npm-meta')
  .option('--ignore-paths <paths>', 'ignore paths for search package.json')
  .option('--ignore-other-workspaces', 'ignore package.json that in other workspaces (with their own .git,pnpm-workspace.yaml,etc.) (default: true)')
  .option('--no-github-actions', 'disable checking GitHub Actions in .github/workflows and composite action.yml files')
  .option('--github-actions-style <style>', 'how to write updated actions: auto (preserve) | tag | sha')
  .option('--no-node-version', 'disable checking .node-version and .nvmrc files')
  .option('--include, -n <deps>', 'only included dependencies will be checked for updates')
  .option('--exclude, -x <deps>', 'exclude dependencies to be checked, will override --include options; supports `name@range` (e.g. typescript@7) to exclude only matching versions')
  .option('--write, -w', 'write to package.json')
  .option('--global, -g', 'update global packages')
  .option('--interactive, -I', 'interactive mode')
  .option('--install, -i', 'install directly after bumping')
  .option('--update, -u', 'update directly after bumping')
  .option('--all, -a', 'show all packages up to date info')
  .option('--json', 'output update info as JSON (implies non-interactive)')
  .option('--sort <type>', `sort by most outdated absolute or relative to dependency (${SORT_CHOICES.join('|')})`)
  .option('--group', 'group dependencies by source on display')
  .option('--include-locked, -l', 'include locked dependencies & devDependencies')
  .option('--timediff', 'show time difference between the current and the updated version')
  .option('--nodecompat', 'show package compatibility with current node version')
  .option('--peer', 'Include peerDependencies and :peer overrides in the update process')
  .option('--maturity-period [days]', 'wait period in days before upgrading to newly released packages (default: 7 when flag is used, 0 when not used)')
  .option('--maturity-period-exclude <deps>', 'dependencies to exclude from the maturity period filter')
  .option('--concurrency <requests>', 'number of concurrent requests when resolving dependencies (default: 10)')
  .option('--request-timeout <ms>', 'request timeout in milliseconds when fetching package metadata (default: 5000)')
  .option('--retry [times]', 'number of retries when fetching package metadata fails, use --no-retry to disable (default: 4)')
  .option('--retry-factor <factor>', 'exponential backoff factor between retries (default: 2)')
  .option('--retry-min-timeout <ms>', 'milliseconds before starting the first retry (default: 1000)')
  .option('--retry-max-timeout <ms>', 'maximum milliseconds between two retries (default: Infinity)')
  .option('--retry-randomize', 'randomize retry timeouts by a factor between 1 and 2')
  .action(async (mode: RangeMode | undefined, options: CliOptions) => {
    if (mode) {
      if (!MODE_CHOICES.includes(mode)) {
        console.error(`Invalid mode: ${mode}. Please use one of the following: ${MODE_CHOICES.join(' | ')}`)
        process.exit(1)
      }
      options.mode = mode
    }

    if ('maturityPeriod' in options && typeof options.maturityPeriod !== 'number') {
      options.maturityPeriod = 7
    }

    if (options.githubActionsStyle && !['auto', 'tag', 'sha'].includes(options.githubActionsStyle)) {
      console.error(`Invalid --github-actions-style: ${options.githubActionsStyle}. Please use one of: auto | tag | sha`)
      process.exit(1)
    }

    if (process.stdout.isTTY) {
      const { default: restoreCursor } = await import('restore-cursor')
      restoreCursor()
    }

    const { resolveConfig } = await import('./config')
    const resolved = await resolveConfig(options)

    let exitCode
    if (options.global) {
      const { checkGlobal } = await import('./commands/check/checkGlobal')
      exitCode = await checkGlobal(resolved)
    }
    else {
      const { check } = await import('./commands/check')
      exitCode = await check(resolved)
    }

    process.exit(exitCode)
  })

// cac/mri only marks camelCase option names as boolean, so kebab-case flags
// like `--include-locked latest` swallow the following positional mode (#187).
// Register raw kebab-case names on boolean options so mri treats them as
// booleans directly, and ignore implicit `--no-*` defaults so absent negated
// flags don't override config files or populate kebab-case keys.
command.ignoreOptionDefaultValue()
for (const option of command.options) {
  if (!option.isBoolean)
    continue
  for (const raw of option.rawName.split(',')) {
    const name = raw.trim().replace(/^-{1,2}(?:no-)?/, '')
    if (name.includes('-') && !option.names.includes(name))
      option.names.push(name)
  }
}

cli.help()
cli.version(pkgJson.version)

cli.parse()
