import type { Document, Scalar } from 'yaml'
import type { CommonOptions, GitHubActionMeta, PackageMeta, RawDep, ResolvedDepChange } from '../../types'
import type { Manifest } from '../types'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import process from 'node:process'
import { join, resolve } from 'pathe'
import { DEFAULT_IGNORE_PATHS } from '../../constants'
import { formatUses, parseUses, resolveGitHubActionStyle } from '../../utils/github'

function isGitHubActionsEnabled(options: CommonOptions): boolean {
  return options.githubActions !== false
}

const GITHUB_ACTIONS_FILE_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/
const GITHUB_ACTION_MANIFEST_RE = /(?:^|\/)action\.ya?ml$/

function isGitHubActionsPath(filepath: string): boolean {
  return GITHUB_ACTIONS_FILE_RE.test(filepath) || GITHUB_ACTION_MANIFEST_RE.test(filepath)
}

async function loadGitHubActionsFiles(options: CommonOptions): Promise<string[]> {
  const cwd = resolve(options.cwd || process.cwd())
  if (!options.recursive) {
    const hasGithubDir = existsSync(join(cwd, '.github'))
    const hasRootAction = existsSync(join(cwd, 'action.yml')) || existsSync(join(cwd, 'action.yaml'))
    if (!hasGithubDir && !hasRootAction)
      return []
  }

  const ignore = DEFAULT_IGNORE_PATHS.concat(options.ignorePaths || [])
  const patterns = options.recursive
    ? [
        '**/.github/workflows/*.yml',
        '**/.github/workflows/*.yaml',
        '**/.github/actions/**/action.yml',
        '**/.github/actions/**/action.yaml',
        '**/action.yml',
        '**/action.yaml',
      ]
    : [
        '.github/workflows/*.yml',
        '.github/workflows/*.yaml',
        '.github/actions/**/action.yml',
        '.github/actions/**/action.yaml',
        'action.yml',
        'action.yaml',
      ]

  const { glob } = await import('tinyglobby')
  const files = await glob(patterns, {
    cwd,
    ignore,
    onlyFiles: true,
    dot: true,
    expandDirectories: false,
  })

  return [
    ...new Set(files),
  ].sort((a, b) => a.localeCompare(b))
}

interface Source {
  content: string
  /** every `uses:` value, in file order */
  nodes: Scalar<string>[]
}

// what the nodes' ranges refer to, by document as copies of a package share it
const sources = new WeakMap<Document, Source>()

async function parseSource(content: string): Promise<Source & { doc: Document.Parsed }> {
  const { isScalar, parseDocument, visit } = await import('yaml')
  const doc = parseDocument(content)
  const nodes: Scalar<string>[] = []

  visit(doc, {
    Pair(_, { key, value }: any) {
      if (key?.value === 'uses' && isScalar(value) && typeof value.value === 'string')
        nodes.push(value as Scalar<string>)
    },
  })

  return { doc, content, nodes }
}

async function loadGitHubAction(
  relative: string,
  options: CommonOptions,
  shouldUpdate: (name: string) => boolean,
): Promise<PackageMeta[]> {
  const filepath = resolve(options.cwd ?? '', relative)
  const { doc, content, nodes } = await parseSource(await fs.readFile(filepath, 'utf-8'))

  if (doc.errors.length)
    return []

  const deps: RawDep[] = []

  for (const node of nodes) {
    const parsed = parseUses(node.value, node.comment)
    if (!parsed)
      continue

    deps.push({
      name: parsed.repo,
      currentVersion: parsed.tag,
      source: 'github-actions',
      packageType: 'github-actions',
      update: shouldUpdate(parsed.repo),
      githubAction: {
        repo: parsed.repo,
        subpath: parsed.subpath,
        style: parsed.style,
        sha: parsed.sha,
        node,
      },
    })
  }

  if (!deps.length)
    return []

  sources.set(doc, { content, nodes })

  return [
    {
      name: relative,
      private: false,
      version: '',
      type: 'github-action',
      relative,
      filepath,
      get raw() {
        return doc.toJS() as Record<string, unknown>
      },
      yamlDocument: doc,
      deps,
      resolved: [],
    } satisfies GitHubActionMeta,
  ]
}

// a comment holding nothing but a version, e.g. `# v4.1.0`
const VERSION_COMMENT_RE = /(?<!\s)\s+#\s*(?:v\d|\d+\.\d)[\w.+-]*(?:\s*$|(?=[ \t\r\n]+#))/g

/**
 * Refresh, add or drop the version comment of a `uses:` value, keeping any
 * other comment.
 */
function updateComment(comment: string, dep: ResolvedDepChange, pin: boolean): string {
  // not `dep.githubAction.style`, as an earlier write may have changed it
  const { value, comment: current } = dep.githubAction!.node!
  let rest = comment.replace(VERSION_COMMENT_RE, '')
  // the version of a SHA pin is inside other text, which would be stale now
  if (rest === comment && parseUses(value as string, current)?.sha)
    rest = ''
  if (!pin)
    return rest
  // the version goes first, where `parseUses` finds it
  const lead = /^[ \t]+#[ \t]*/.exec(comment)?.[0] ?? ' # '
  return lead + dep.targetVersion + rest
}

/**
 * Write a changed `uses:` value and its comment into the source text, leaving
 * everything else as it is.
 */
async function replaceUses(content: string, node: Scalar, value: string, update: (comment: string) => string): Promise<string> {
  const [start, valueEnd, nodeEnd] = node.range!
  const before = content.slice(0, start)
  const after = content.slice(valueEnd)

  // block scalars have their comment in the header
  const header = /^[|>][-+\d]*/.exec(content.slice(start, valueEnd))?.[0]
  if (header) {
    const comment = /^[ \t]+#[^\r\n]*/.exec(content.slice(start + header.length))?.[0] ?? ''
    const body = content.slice(start + header.length + comment.length, valueEnd)
    return before + header + update(comment) + body.replace(body.trim(), () => value) + after
  }

  let comma = ''
  // not `trimEnd()`, as other whitespace is part of a YAML comment
  let comment = content.slice(valueEnd, nodeEnd).replace(/(?<![ \t\r\n])[ \t\r\n]+$/, '')
  // in a flow mapping, the value's comment may follow the comma
  if (!comment && node.comment)
    [, comma = '', comment = ''] = /^(\s*,)?(\s+#[^\r\n]*)/.exec(after) ?? []
  const newComment = update(comment)
  let rest = after.slice(comma.length + comment.length)

  // a new comment must not swallow the rest of a flow mapping's line
  if (newComment && /^[ \t]*\S/.test(rest)) {
    const line = before.slice(before.lastIndexOf('\n') + 1)
    const indent = /^[ \t-]*/.exec(line)![0].replaceAll('-', ' ')
    const eol = content.includes('\r\n')
      ? '\r\n'
      : '\n'
    rest = `${eol}${indent}  ${rest.trimStart()}`
  }

  const { CST } = await import('yaml')
  // a plain value with any of these characters can't be in a flow collection
  const inFlow = !/[,[\]{}]/.test(content.slice(start, valueEnd))
  const { source } = CST.createScalarToken(value, { type: node.type as Scalar.Type, indent: 0, inFlow })
  return before + source + comma + newComment + rest
}

async function writeGitHubAction(
  pkg: PackageMeta,
  options: CommonOptions,
) {
  if (pkg.type !== 'github-action')
    throw new Error('Package type is not supported')

  const configuredStyle = resolveGitHubActionStyle(options)
  const source = sources.get(pkg.yamlDocument)
  let content: string | undefined

  // from the end of the file, so that the ranges of earlier nodes stay valid
  const position = (dep: RawDep) => dep.githubAction?.node?.range?.[0] ?? 0
  for (const dep of [...pkg.resolved].sort((a, b) => position(b) - position(a))) {
    if (!dep.update || !dep.githubAction)
      continue

    const { repo, subpath, node, targetSha } = dep.githubAction
    if (!node)
      continue

    const effectiveStyle = configuredStyle === 'auto'
      ? dep.githubAction.style
      : configuredStyle

    const pin = effectiveStyle === 'sha'
    if (pin && !targetSha)
      continue // cannot pin without a resolved SHA; leave untouched

    if (!source)
      throw new Error('Package was not loaded from a file')

    const value = formatUses(repo, subpath, pin
      ? targetSha!
      : dep.targetVersion)
    content = await replaceUses(content ?? source.content, node, value, comment => updateComment(comment, dep, pin))
  }

  if (!source || content === undefined)
    return

  const { nodes } = await parseSource(content)
  await fs.writeFile(pkg.filepath, content, 'utf-8')

  // only now, so that a failed write leaves no trace in the next one
  source.content = content
  source.nodes.forEach((node, i) => Object.assign(node, { comment: undefined }, nodes[i]))
}

export const githubActionsManifest: Manifest = {
  name: 'github-action',
  type: 'github-action',
  order: 1,
  enabled: isGitHubActionsEnabled,
  match: isGitHubActionsPath,
  discover: loadGitHubActionsFiles,
  load: loadGitHubAction,
  write: (pkg, options) => writeGitHubAction(pkg, options),
}
