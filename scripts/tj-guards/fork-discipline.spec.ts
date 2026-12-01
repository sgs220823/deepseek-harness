import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const GUARD = resolve(import.meta.dirname, 'fork-discipline.mjs')

const fixtures: string[] = []

afterEach(() => {
  while (fixtures.length > 0) {
    const root = fixtures.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
  }
})

function git(root: string, args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${root}: ${result.stderr.trim()}`)
  }
  return result.stdout
}

/** Build an isolated repository whose main checkout sits on `main`. */
function repository(): string {
  const root = mkdtempSync(join(tmpdir(), 'tj-fork-guard-'))
  fixtures.push(root)
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.email', 'guard-test@example.invalid'])
  git(root, ['config', 'user.name', 'Guard Test'])
  git(root, ['commit', '--allow-empty', '-m', 'init'])
  return root
}

function runGuard(cwd: string, environment: NodeJS.ProcessEnv = {}): { status: number | null; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...environment }
  if (!('TJ_ALLOW_DIRECT_TJ_COMMIT' in environment)) delete env.TJ_ALLOW_DIRECT_TJ_COMMIT
  const result = spawnSync(process.execPath, [GUARD], { cwd, encoding: 'utf8', env, windowsHide: true })
  if (result.error !== undefined) throw result.error
  return { status: result.status, stderr: result.stderr }
}

describe('fork-discipline guard', () => {
  it('blocks a non-merge commit on tj/rebuild in the main checkout', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/rebuild'])

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tj/rebuild')
  }, 20_000)

  it('keeps protecting the legacy integration branch tj/desktop', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/desktop'])

    expect(runGuard(root).status).toBe(1)
  }, 20_000)

  it('allows a linked worktree even when it is on an integration branch', () => {
    const root = repository()
    const worktree = join(root, 'wt')
    git(root, ['worktree', 'add', '-b', 'tj/rebuild', worktree])

    expect(runGuard(worktree).status).toBe(0)
  }, 20_000)

  it('allows merge commits in the main checkout', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/rebuild'])
    const head = git(root, ['rev-parse', 'HEAD']).trim()
    writeFileSync(join(root, '.git', 'MERGE_HEAD'), `${head}\n`)

    expect(runGuard(root).status).toBe(0)
  }, 20_000)

  it('allows the TJ_ALLOW_DIRECT_TJ_COMMIT escape hatch', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/rebuild'])

    expect(runGuard(root, { TJ_ALLOW_DIRECT_TJ_COMMIT: '1' }).status).toBe(0)
  }, 20_000)

  it('allows ordinary branches in the main checkout', () => {
    const root = repository()

    expect(runGuard(root).status).toBe(0)
  }, 20_000)
})
