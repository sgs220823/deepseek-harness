#!/usr/bin/env node
// fork 隔离守卫 —— 主 checkout 上非 merge 直提交受保护分支一律拦截（lefthook pre-commit 首条 job）。
//
// 策略与受保护分支清单的唯一出处 = fork 仓 AGENTS.md「TianJian fork isolation」；
// 本脚本的 PROTECTED_BRANCHES 是它的可执行镜像，分支改名时两处同步。
//
// 主 checkout 判定：git-dir（--absolute-git-dir）与 common-dir（--git-common-dir）相同；
// linked worktree 的 common-dir 指回主仓 .git。路径里是否含 "worktrees" 目录段不参与判定。
//
// 放行路径（满足其一即通过）：
//   a. linked worktree（tj/wip-* 工作区）；
//   b. 非受保护分支；
//   c. merge 提交（MERGE_HEAD 存在）；
//   d. TJ_ALLOW_DIRECT_TJ_COMMIT=1（仅 release/bump/跟上游等脚本化运营操作）。
// git 状态无法判定（git 命令失败、detached HEAD / rebase / cherry-pick）时保守拦截（exit 1），不 fail-open。
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

/** 受保护的集成分支；清单与策略见 fork 仓 AGENTS.md「TianJian fork isolation」。 */
const PROTECTED_BRANCHES = ['tj/desktop', 'tj/desktop-legacy']

const POLICY_FOOTER = [
  '  仅 release/bump/跟上游等运营操作可放行：TJ_ALLOW_DIRECT_TJ_COMMIT=1 git commit ...',
  '  策略见 fork 仓 AGENTS.md「TianJian fork isolation」。',
]

function git(args) {
  try {
    const output = execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return { ok: true, output }
  } catch (error) {
    const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : ''
    const status = typeof error.status === 'number' ? error.status : undefined
    return { ok: false, status, detail: stderr || (error instanceof Error ? error.message : String(error)) }
  }
}

function conservativeMessage(headline, detail) {
  return [
    headline,
    ...(detail === undefined || detail === '' ? [] : [`  ${detail}`]),
    '  git 状态无法判定时守卫保守拦截（不 fail-open）。',
    ...POLICY_FOOTER,
  ].join('\n')
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

function canonicalPath(path) {
  try {
    return realpathSync.native(resolve(path))
  } catch {
    return resolve(path)
  }
}

function samePath(left, right) {
  const leftPath = canonicalPath(left)
  const rightPath = canonicalPath(right)
  return process.platform === 'win32'
    ? leftPath.toLowerCase() === rightPath.toLowerCase()
    : leftPath === rightPath
}

function protectedBranchMessage(branch) {
  return [
    `✋ fork 隔离守卫：主 checkout 不允许直改集成分支 ${branch}（非 merge 提交）。`,
    '  壳层改动请走 wip worktree（从集成分支切出）：',
    '    git worktree add -b tj/wip-<名> <tmp>/fork-wt-<名> tj/desktop   # 旧线为 tj/desktop-legacy',
    '    干完合回集成分支（git merge）后：git worktree remove 即删。',
    '  仅 release/bump/跟上游等运营操作可放行：',
    '    TJ_ALLOW_DIRECT_TJ_COMMIT=1 git commit ...            # Git Bash',
    '    set "TJ_ALLOW_DIRECT_TJ_COMMIT=1" && git commit ...  # cmd',
    '  详见 fork 仓 AGENTS.md「TianJian fork isolation」。',
  ].join('\n')
}

if (process.env.TJ_ALLOW_DIRECT_TJ_COMMIT === '1') process.exit(0)

const gitDirectory = git(['rev-parse', '--absolute-git-dir'])
if (!gitDirectory.ok || gitDirectory.output === '') {
  fail(conservativeMessage(
    '✋ fork 隔离守卫：无法判定当前 Git 目录（git rev-parse --absolute-git-dir 失败），保守拦截提交。',
    gitDirectory.detail,
  ))
}

// --path-format=absolute 需要 Git >= 2.31，而 docs/development.md 承诺 2.26 下限，故保留旧版本回退。
const absoluteCommonDirectory = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
let commonDirectory
if (absoluteCommonDirectory.ok && absoluteCommonDirectory.output !== '') {
  commonDirectory = absoluteCommonDirectory.output
} else {
  const relativeCommonDirectory = git(['rev-parse', '--git-common-dir'])
  if (!relativeCommonDirectory.ok || relativeCommonDirectory.output === '') {
    fail(conservativeMessage(
      '✋ fork 隔离守卫：无法判定 Git common 目录（git rev-parse --git-common-dir 失败），保守拦截提交。',
      relativeCommonDirectory.detail || absoluteCommonDirectory.detail,
    ))
  }
  commonDirectory = resolve(relativeCommonDirectory.output)
}

if (!samePath(gitDirectory.output, commonDirectory)) process.exit(0)

// linked worktree 之外，只能通过符号引用确定分支；detached HEAD（rebase / cherry-pick）没有分支可判。
const symbolicBranch = git(['symbolic-ref', '-q', '--short', 'HEAD'])
let branch
if (symbolicBranch.ok && symbolicBranch.output !== '') {
  branch = symbolicBranch.output
} else {
  const abbreviatedBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
  if (abbreviatedBranch.ok && abbreviatedBranch.output !== '' && abbreviatedBranch.output !== 'HEAD') {
    branch = abbreviatedBranch.output
  }
}

if (branch === undefined) {
  fail(conservativeMessage(
    '✋ fork 隔离守卫：主 checkout 处于无法判定的分支状态（detached HEAD / rebase / cherry-pick 进行中），保守拦截提交。',
  ))
}

if (!PROTECTED_BRANCHES.includes(branch)) process.exit(0)

// rev-parse -q --verify 对“不存在”返回 1（不是错误）；其他状态无法判定。
const mergeHead = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
if (mergeHead.ok) process.exit(0)
if (mergeHead.status !== 1) {
  fail(conservativeMessage(
    '✋ fork 隔离守卫：无法判定 merge 状态（git rev-parse -q --verify MERGE_HEAD 失败），保守拦截提交。',
    mergeHead.detail,
  ))
}

fail(protectedBranchMessage(branch))
