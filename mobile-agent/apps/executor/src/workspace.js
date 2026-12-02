/**
 * 工作区隔离：git worktree。
 * 好处是三重：零污染（主分支不动）、天然回滚（删分支即可）、天然 checkpoint（每步一 commit）。
 * 非 git 目录退化为影子目录 + 回写需确认。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';

function git(args, cwd, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} 失败: ${err.stderr?.toString?.() ?? err.message}`);
  }
}

export function createWorkspace({ projectRoot, taskId, workRoot }) {
  const branch = `wb/${taskId}`;
  const dir = join(workRoot, taskId);
  const isGit = existsSync(join(projectRoot, '.git'));
  let baseRef = null;
  let ready = false;

  function prepare() {
    if (ready) return { dir, branch, isGit, baseRef };

    if (isGit) {
      const hasCommit = git(['rev-parse', '--verify', 'HEAD'], projectRoot, { allowFail: true });
      if (!hasCommit) {
        git(['add', '-A'], projectRoot, { allowFail: true });
        git(['-c', 'user.email=wb@local', '-c', 'user.name=wb', 'commit', '-m', 'chore: baseline', '--allow-empty'], projectRoot);
      }
      baseRef = git(['rev-parse', 'HEAD'], projectRoot);

      git(['worktree', 'remove', '--force', dir], projectRoot, { allowFail: true });
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      mkdirSync(workRoot, { recursive: true });
      git(['worktree', 'add', '-B', branch, dir, baseRef], projectRoot);
    } else {
      mkdirSync(dir, { recursive: true });
      cpSync(projectRoot, dir, { recursive: true, force: true });
    }

    ready = true;
    return { dir, branch, isGit, baseRef };
  }

  function commit(message) {
    if (!isGit) return null;
    git(['add', '-A'], dir, { allowFail: true });
    return git(['-c', 'user.email=wb@local', '-c', 'user.name=wb', 'commit', '-m', message, '--allow-empty'], dir, { allowFail: true });
  }

  /**
   * checkpoint：用 stash 对象 + ref 记账，不提交、不动工作区。
   * 为什么不用 commit —— 每步一次 commit 会把分支历史污染成垃圾，
   * 更糟的是会让「提交」这一步变成空提交（真实踩过的坑）。
   */
  function checkpoint(label) {
    if (!isGit) return null;
    git(['add', '-A'], dir, { allowFail: true });
    const sha = git(['stash', 'create'], dir, { allowFail: true });
    if (sha) {
      const ref = `refs/wb/${taskId.replace(/[^\w.-]/g, '_')}/${label}`;
      git(['update-ref', ref, sha], dir, { allowFail: true });
    }
    return sha;
  }

  function diff() {
    if (!isGit) return '';
    return git(['diff', baseRef ?? 'HEAD'], dir, { allowFail: true }) ?? '';
  }

  function filesChanged() {
    if (!isGit) return [];
    const out = git(['diff', '--name-only', baseRef ?? 'HEAD'], dir, { allowFail: true }) ?? '';
    return out.split('\n').filter(Boolean);
  }

  function merge() {
    if (!isGit) throw new Error('非 git 项目不支持自动合并，请手动确认影子目录');
    return git(['-c', 'user.email=wb@local', '-c', 'user.name=wb', 'merge', '--no-ff', branch, '-m', `merge ${branch}`], projectRoot);
  }

  function cleanup() {
    if (!isGit) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    git(['worktree', 'remove', '--force', dir], projectRoot, { allowFail: true });
    git(['branch', '-D', branch], projectRoot, { allowFail: true });
  }

  return { get path() { return dir; }, branch, isGit, prepare, commit, checkpoint, diff, filesChanged, merge, cleanup, get baseRef() { return baseRef; } };
}
