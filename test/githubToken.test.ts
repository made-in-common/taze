import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}))

vi.mock('node:child_process', () => ({ execFile: execFileMock }))

const ENV_KEYS = ['GITHUB_TOKEN', 'GH_TOKEN'] as const
let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  vi.resetModules()
  execFileMock.mockReset()
  savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  for (const k of ENV_KEYS)
    delete process.env[k]
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined)
      delete process.env[k]
    else
      process.env[k] = savedEnv[k]
  }
})

async function getGitHubToken() {
  const mod = await import('../src/utils/github')
  return mod.getGitHubToken()
}

describe('getGitHubToken', () => {
  it('prefers GITHUB_TOKEN and never spawns gh', async () => {
    process.env.GITHUB_TOKEN = 'env-token'
    expect(await getGitHubToken()).toBe('env-token')
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it('falls back to GH_TOKEN', async () => {
    process.env.GH_TOKEN = 'gh-env-token'
    expect(await getGitHubToken()).toBe('gh-env-token')
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it('resolves a token from the gh CLI when no env var is set', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => cb(null, 'gh-cli-token\n'))
    expect(await getGitHubToken()).toBe('gh-cli-token')
    expect(execFileMock).toHaveBeenCalledWith('gh', ['auth', 'token'], expect.any(Object), expect.any(Function))
  })

  it('caches the gh CLI lookup across sequential and concurrent calls (spawns at most once)', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => setTimeout(() => cb(null, 'gh-cli-token\n'), 10))
    const mod = await import('../src/utils/github')
    expect(await Promise.all([
      mod.getGitHubToken(),
      mod.getGitHubToken(),
    ])).toEqual(['gh-cli-token', 'gh-cli-token'])
    expect(await mod.getGitHubToken()).toBe('gh-cli-token')
    expect(execFileMock).toHaveBeenCalledTimes(1)
  })

  it('returns undefined when gh is unavailable or not logged in', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => cb(new Error('not logged in'), ''))
    expect(await getGitHubToken()).toBeUndefined()
  })
})
