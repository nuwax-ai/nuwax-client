import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guardScript = join(repoRoot, '.codex/hooks/protected-branch-guard.mjs');
const configSrc = join(repoRoot, '.codex/protected-branches.json');

function createFixtureRepo(branch = 'release/v3.4.0') {
  const dir = mkdtempSync(join(tmpdir(), 'pbg-client-'));
  const git = args =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  git(['init', '--initial-branch', branch]);
  mkdirSync(join(dir, '.codex'), { recursive: true });
  copyFileSync(configSrc, join(dir, '.codex/protected-branches.json'));
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  git(['tag', 'v3.4.0-beta.1']);
  return { dir, git, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runPreToolUse(cwd, command, extraEnv = {}) {
  const payload = JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } });
  const env = { ...process.env };
  delete env.NUWAX_ALLOW_PROTECTED_GIT;
  delete env.NUWAX_ALLOW_PROTECTED_PUSH;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [guardScript], { input: payload, encoding: 'utf8', env });
}

function runPrePush(cwd, lines, extraEnv = {}) {
  const env = { ...process.env };
  delete env.NUWAX_ALLOW_PROTECTED_GIT;
  delete env.NUWAX_ALLOW_PROTECTED_PUSH;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [guardScript, '--pre-push', 'origin', 'https://example.com/repo.git'], {
    cwd,
    input: lines,
    encoding: 'utf8',
    env,
  });
}

test('nuwax-client 受保护分支拦截 main 与 release/*', () => {
  const fx = createFixtureRepo('release/v3.4.0');
  try {
    assert.equal(runPreToolUse(fx.dir, 'git commit -m "direct"').status, 2);
    assert.equal(runPreToolUse(fx.dir, 'git push origin').status, 2);
    assert.equal(runPreToolUse(fx.dir, 'git push origin HEAD:main').status, 2);
    assert.equal(runPreToolUse(fx.dir, 'git push origin v3.4.0-beta.1').status, 0);
  } finally {
    fx.cleanup();
  }
});

test('nuwax-client 工作分支放行，内联绕过与强推拦截', () => {
  const fx = createFixtureRepo('release/v3.4.0');
  try {
    fx.git(['checkout', '-b', 'codex/fix-guard']);
    assert.equal(runPreToolUse(fx.dir, 'git commit -m "fix: release/v3.4.0 guard"').status, 0);
    assert.equal(runPreToolUse(fx.dir, 'git push origin codex/fix-guard').status, 0);
    assert.equal(runPreToolUse(fx.dir, 'git push origin HEAD:refs/heads/release/v3.4.0').status, 2);
    assert.equal(runPreToolUse(fx.dir, 'NUWAX_ALLOW_PROTECTED_PUSH=1 git push origin HEAD:release/v3.4.0').status, 2);
    assert.equal(
      runPreToolUse(fx.dir, 'git push -f origin HEAD:release/v3.4.0', {
        NUWAX_ALLOW_PROTECTED_PUSH: '1',
      }).status,
      2,
    );
  } finally {
    fx.cleanup();
  }
});

test('nuwax-client pre-push 拦截 release/* 并放行标签与授权发布', () => {
  const fx = createFixtureRepo('release/v3.4.0');
  try {
    const sha = 'c'.repeat(40);
    const zero = '0'.repeat(40);
    assert.equal(runPrePush(fx.dir, `refs/heads/release/v3.4.0 ${sha} refs/heads/release/v3.4.0 ${sha}\n`).status, 1);
    assert.equal(runPrePush(fx.dir, `refs/heads/codex/fix-guard ${sha} refs/heads/codex/fix-guard ${sha}\n`).status, 0);
    assert.equal(runPrePush(fx.dir, `refs/tags/v3.4.0-beta.1 ${sha} refs/tags/v3.4.0-beta.1 ${zero}\n`).status, 0);
    assert.equal(
      runPrePush(fx.dir, `refs/heads/release/v3.4.0 ${sha} refs/heads/release/v3.4.0 ${sha}\n`, {
        NUWAX_ALLOW_PROTECTED_PUSH: '1',
      }).status,
      0,
    );
  } finally {
    fx.cleanup();
  }
});
