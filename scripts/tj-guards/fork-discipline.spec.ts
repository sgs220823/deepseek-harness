import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

const GUARD = resolve(import.meta.dirname, 'fork-discipline.mjs')

// Isolate every fixture and guard run from the machine's Git configuration:
// no system config, a throwaway global config, and command-scoped GIT_* state removed.
const isolationRoot = mkdtempSync(join(tmpdir(), 'tj-fork-guard-env-'))
const globalConfigPath = join(isolationRoot, 'gitconfig')
writeFileSync(globalConfigPath, [
  '[commit]',
  '  gpgsign = false',
  '[tag]',
  '  gpgsign = false',
  '',
].join('\n'))

const fixtures: string[] = []

function isEperm(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM'
}

/** Windows can deny access to a deleted worktree until its last reader closes it. */
async function removeWithRetry(path: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (true) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (process.platform !== 'win32' || !isEperm(error) || Date.now() >= deadline) throw error
      await new Promise(resolveWait => setTimeout(resolveWait, 50))
    }
  }
}

afterEach(async () => {
  while (fixtures.length > 0) {
    const root = fixtures.pop()
    if (root !== undefined) await removeWithRetry(root)
  }
})

afterAll(async () => {
  await removeWithRetry(isolationRoot)
})

function isolatedEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith('GIT_')) continue
    environment[key] = value
  }
  environment.GIT_CONFIG_NOSYSTEM = '1'
  environment.GIT_CONFIG_GLOBAL = globalConfigPath
  environment.GIT_TERMINAL_PROMPT = '0'
  environment.GIT_AUTHOR_NAME = 'Guard Test'
  environment.GIT_AUTHOR_EMAIL = 'guard-test@example.invalid'
  environment.GIT_COMMITTER_NAME = 'Guard Test'
  environment.GIT_COMMITTER_EMAIL = 'guard-test@example.invalid'
  return { ...environment, ...overrides }
}

function gitResult(root: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: isolatedEnvironment(),
    windowsHide: true,
  })
  if (result.error !== undefined) throw result.error
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function git(root: string, args: readonly string[]): string {
  const result = gitResult(root, args)
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${root}: ${result.stderr.trim()}`)
  }
  return result.stdout
}

/** Git 2.26 has no `git init -b`, so set the initial branch with `symbolic-ref`. */
function initRepository(root: string): void {
  git(root, ['init'])
  git(root, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  git(root, ['config', 'user.email', 'guard-test@example.invalid'])
  git(root, ['config', 'user.name', 'Guard Test'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  git(root, ['commit', '--allow-empty', '-m', 'init'])
}

/** Build an isolated repository; extra path segments probe checkout detection. */
function repository(...segments: readonly string[]): string {
  const base = mkdtempSync(join(tmpdir(), 'tj-fork-guard-'))
  fixtures.push(base)
  const root = segments.length === 0 ? base : join(base, ...segments)
  mkdirSync(root, { recursive: true })
  initRepository(root)
  return root
}

function runGuard(cwd: string, environment: NodeJS.ProcessEnv = {}): { status: number | null; stderr: string } {
  const env = isolatedEnvironment(environment)
  if (!('TJ_ALLOW_DIRECT_TJ_COMMIT' in environment)) delete env.TJ_ALLOW_DIRECT_TJ_COMMIT
  const result = spawnSync(process.execPath, [GUARD], { cwd, encoding: 'utf8', env, windowsHide: true })
  if (result.error !== undefined) throw result.error
  return { status: result.status, stderr: result.stderr }
}

/** Leave the fixture in a real merge state: MERGE_HEAD exists, HEAD is on tj/desktop. */
function mergingRepository(): string {
  const root = repository()
  writeFileSync(join(root, 'base.txt'), 'base\n')
  git(root, ['add', 'base.txt'])
  git(root, ['commit', '-m', 'base'])
  git(root, ['checkout', '-b', 'side'])
  writeFileSync(join(root, 'side.txt'), 'side\n')
  git(root, ['add', 'side.txt'])
  git(root, ['commit', '-m', 'side'])
  git(root, ['checkout', '-b', 'tj/desktop', 'main'])
  writeFileSync(join(root, 'rebuild.txt'), 'rebuild\n')
  git(root, ['add', 'rebuild.txt'])
  git(root, ['commit', '-m', 'rebuild'])
  git(root, ['merge', '--no-ff', '--no-commit', 'side'])
  return root
}

/** Leave the fixture mid-rebase with a conflict: detached HEAD plus rebase state. */
function rebasingRepository(): string {
  const root = repository()
  writeFileSync(join(root, 'conflict.txt'), 'base\n')
  git(root, ['add', 'conflict.txt'])
  git(root, ['commit', '-m', 'base'])
  git(root, ['checkout', '-b', 'side'])
  writeFileSync(join(root, 'conflict.txt'), 'side\n')
  git(root, ['commit', '-am', 'side'])
  git(root, ['checkout', '-b', 'tj/desktop', 'main'])
  writeFileSync(join(root, 'conflict.txt'), 'rebuild\n')
  git(root, ['commit', '-am', 'rebuild'])
  const rebase = gitResult(root, ['rebase', 'side'])
  if (rebase.status === 0) throw new Error('expected the rebase to stop on a conflict')
  return root
}

describe('fork-discipline guard', { timeout: 20_000 }, () => {
  it('blocks a non-merge commit on tj/desktop in the main checkout', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/desktop'])

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tj/desktop')
  })

  it('keeps protecting the legacy line tj/desktop-legacy', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/desktop-legacy'])

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tj/desktop-legacy')
  })

  it('no longer protects the pre-cutover rebuild name tj/rebuild', () => {
    // tj/rebuild was the rebuild-phase name of the integration branch; cutover renamed it to tj/desktop.
    const root = repository()
    git(root, ['checkout', '-b', 'tj/rebuild'])

    expect(runGuard(root).status).toBe(0)
  })

  it('allows a linked worktree even when it is on an integration branch', () => {
    const root = repository()
    const worktree = join(root, 'wt')
    git(root, ['worktree', 'add', '-b', 'tj/desktop', worktree])

    expect(runGuard(worktree).status).toBe(0)
  })

  it('blocks a main checkout whose path contains a worktrees directory segment', () => {
    const root = repository('worktrees', 'main-checkout')
    git(root, ['checkout', '-b', 'tj/desktop'])

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tj/desktop')
  })

  it('blocks from a subdirectory of the main checkout', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/desktop'])
    const subdirectory = join(root, 'nested')
    mkdirSync(subdirectory)

    expect(runGuard(subdirectory).status).toBe(1)
  })

  it('allows a real merge state in the main checkout', () => {
    const root = mergingRepository()

    expect(runGuard(root).status).toBe(0)
  })

  it('blocks a detached HEAD in the main checkout', () => {
    const root = repository()
    git(root, ['checkout', '--detach'])

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('保守拦截')
  })

  it('blocks a rebase in progress on the main checkout', () => {
    const root = rebasingRepository()

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('保守拦截')
  })

  it('blocks a cherry-pick conflict on a protected branch in the main checkout', () => {
    const root = repository()
    writeFileSync(join(root, 'conflict.txt'), 'base\n')
    git(root, ['add', 'conflict.txt'])
    git(root, ['commit', '-m', 'base'])
    git(root, ['checkout', '-b', 'side'])
    writeFileSync(join(root, 'conflict.txt'), 'side\n')
    git(root, ['commit', '-am', 'side'])
    const sideCommit = git(root, ['rev-parse', 'HEAD']).trim()
    git(root, ['checkout', '-b', 'tj/desktop', 'main'])
    writeFileSync(join(root, 'conflict.txt'), 'rebuild\n')
    git(root, ['commit', '-am', 'rebuild'])
    const cherryPick = gitResult(root, ['cherry-pick', sideCommit])
    if (cherryPick.status === 0) throw new Error('expected the cherry-pick to stop on a conflict')

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tj/desktop')
  })

  it('blocks when the git state cannot be determined', () => {
    const root = mkdtempSync(join(tmpdir(), 'tj-fork-guard-nogit-'))
    fixtures.push(root)

    const result = runGuard(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('保守拦截')
  })

  it('allows the TJ_ALLOW_DIRECT_TJ_COMMIT escape hatch', () => {
    const root = repository()
    git(root, ['checkout', '-b', 'tj/desktop'])

    expect(runGuard(root, { TJ_ALLOW_DIRECT_TJ_COMMIT: '1' }).status).toBe(0)
  })

  it('allows the escape hatch even when the git state cannot be determined', () => {
    const root = mkdtempSync(join(tmpdir(), 'tj-fork-guard-nogit-'))
    fixtures.push(root)

    expect(runGuard(root, { TJ_ALLOW_DIRECT_TJ_COMMIT: '1' }).status).toBe(0)
  })

  it('allows ordinary branches in the main checkout', () => {
    const root = repository()

    expect(runGuard(root).status).toBe(0)
  })
})
