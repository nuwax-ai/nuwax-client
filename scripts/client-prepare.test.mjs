import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as core from './client/core.mjs';
import { prepare, resourceSpecs, inputDigest, validatePinnedFrontend, packageReady, sourcePayloadReady } from './client/prepare.mjs';

function write(file, contents = 'fixture') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
}

function fixture(t, { platform = 'darwin', arch = 'arm64' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-prepare-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const p = core.paths(root);
  const calls = [];
  const sourceSha = 'a'.repeat(40);
  const distSha = 'b'.repeat(40);
  write(path.join(root, 'package.json'), { packageManager: 'pnpm@10.27.0', dependencies: { ws: '8.19.0', 'json-bigint': '1.0.0' } });
  write(path.join(root, 'pnpm-lock.yaml'), 'commercial lock');
  for (const name of ['nuwa-electron-shell', 'nuwax', 'nuwax-dist']) write(path.join(root, name, '.git'));
  write(path.join(p.dist, 'index.html'), '<!doctype html>');
  write(path.join(p.dist, 'version.json'), { gitHash: sourceSha.slice(0, 9) });
  write(path.join(p.base, 'package.json'), { packageManager: 'pnpm@9.15.5' });
  write(path.join(p.base, 'pnpm-lock.yaml'), 'lock');
  write(path.join(p.base, 'pnpm-workspace.yaml'), 'workspace');
  const kit = path.join(p.base, 'crates/agent-kit');
  write(path.join(kit, 'package.json'), { packageManager: 'pnpm@9.15.5' });
  write(path.join(kit, 'src/index.ts'), 'export const value = 1');
  const bundledSources = Object.fromEntries(['nuwax-file-server', 'claude-code-acp-ts'].map((name) => [name, { url: `https://example.invalid/${name}.git`, branch: 'main' }]));
  write(path.join(p.client, 'package.json'), { bundledSources });
  write(path.join(p.frontend, 'package.json'), { packageManager: 'pnpm@10.0.0' });
  const success = { status: 0, stdout: '', stderr: '' };
  const tools = {
    ...core,
    git(dir, args) {
      calls.push(['git', dir, ...args]);
      if (args[0] === 'config') return ['nuwa-electron-shell', 'nuwax', 'nuwax-dist'].map((name) => `submodule.${name}.path ${name}`).join('\n');
      if (args[0] === 'ls-tree') return `160000 commit ${sourceSha}\tnuwax\n160000 commit ${distSha}\tnuwax-dist`;
      if (args[0] === 'status') return '';
      if (args[0] === 'rev-parse') return dir === p.dist ? distSha : dir === p.frontend ? sourceSha : 'c'.repeat(40);
      return '';
    },
    run(command, args, options) {
      calls.push(['run', command, ...args]);
      if (command === 'git' && args[0] === 'clone') {
        const destination = args.at(-1);
        write(path.join(destination, '.git'));
        write(path.join(destination, 'package.json'), { main: 'dist/index.js', scripts: { build: 'fixture' } });
      }
      if (command === 'npm' && ['install', 'ci'].includes(args[0])) write(path.join(options.cwd, 'node_modules/dependency/index.js'));
      if (args[0] === path.join(p.client, 'node_modules/electron/install.js')) {
        const binary = platform === 'win32' ? 'electron.exe' : platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
        write(path.join(p.client, 'node_modules/electron/path.txt'), binary);
        write(path.join(p.client, 'node_modules/electron/dist', binary));
      }
      if (args[0] === '-p') return { ...success, stdout: '143\n' };
      return success;
    },
    pnpmRun(dir, args) {
      calls.push(['pnpm', dir, ...args]);
      if (dir === root && args[0] === 'install') {
        for (const [name, version] of Object.entries(core.readJson(path.join(root, 'package.json')).dependencies))
          write(path.join(root, 'node_modules', name, 'package.json'), { version });
      }
      if (dir === kit && args[0] === 'run') for (const name of ['index.js', 'index.cjs', 'index.d.ts']) write(path.join(kit, 'dist', name));
      if (dir === p.base && args[0] === 'install') {
        for (const name of ['electron', 'vite', 'better-sqlite3', '@nuwax-ai/agent-kit']) write(path.join(p.client, 'node_modules', name, 'package.json'), { version: '1.0.0' });
      }
      if (dir === p.frontend) write(path.join(p.frontend, 'node_modules/@umijs/max/package.json'), { version: '1' });
      return success;
    },
    npmRun(dir, script) {
      calls.push(['npm', dir, script]);
      if (script === 'rebuild:better-sqlite3') write(path.join(p.client, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'));
      if (script === 'build' && dir.includes(path.join('.cache', 'client-toolchain', 'sources'))) {
        write(path.join(dir, 'dist/index.js'));
        if (path.basename(dir).startsWith('nuwax-file-server-')) write(path.join(dir, 'dist/server.js'));
      }
      const spec = resourceSpecs(p.client, platform, arch).find((item) => item.script === script);
      if (spec) {
        for (const file of spec.files) write(file);
        if (spec.name === 'windows-mcp') {
          write(spec.files[0], { files: ['windows_mcp.whl'] });
          write(path.join(p.client, 'resources/windows-mcp/wheels/windows_mcp.whl'));
        }
      }
      return success;
    },
  };
  return { root, p, kit, tools, calls, platform, arch, sourceSha };
}

test('preparation orders agent-kit before workspace and reuses unchanged inputs', async (t) => {
  const f = fixture(t);
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  const kitBuild = f.calls.findIndex((call) => call[0] === 'pnpm' && call[1] === f.kit && call[2] === 'run');
  const workspaceInstall = f.calls.findIndex((call) => call[0] === 'pnpm' && call[1] === f.p.base && call[2] === 'install');
  assert.ok(kitBuild >= 0 && workspaceInstall > kitBuild);
  assert.ok(f.calls.some((call) => call[0] === 'pnpm' && call[1] === f.kit && call.includes('--no-frozen-lockfile')));
  assert.ok(f.calls.some((call) => call[0] === 'run' && call[1] === 'git' && call[2] === 'clone' && call.includes('--depth')));
  f.calls.length = 0;
  await prepare(f.root, options);
  assert.equal(f.calls.filter((call) => ['pnpm', 'npm'].includes(call[0])).length, 0);
  assert.equal(f.calls.filter((call) => call.includes('fetch')).length, 0);
  assert.ok(f.calls.some((call) => call.includes('-e')), 'actual SQLite probe runs on cache reuse');
});

test('Agent Desktop patch changes refresh only that resource on a warm preparation', async (t) => {
  const f = fixture(t);
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  f.calls.length = 0;
  write(path.join(f.root, 'third-party/patches/agent-desktop-windows-no-focus.patch'), 'updated patch');
  await prepare(f.root, options);
  assert.deepEqual(f.calls.filter(call => call[0] === 'npm').map(call => call[2]), ['prepare:agent-desktop']);
  assert.equal(f.calls.filter(call => call[0] === 'pnpm').length, 0);
});

test('agent-kit uses frozen install when its own lock exists', async (t) => {
  const f = fixture(t);
  write(path.join(f.kit, 'pnpm-lock.yaml'), 'standalone lock');
  const git = f.tools.git;
  f.tools.git = (dir, args) => args[0] === 'ls-files' && args.at(-1) === 'crates/agent-kit/pnpm-lock.yaml' ? 'crates/agent-kit/pnpm-lock.yaml' : git(dir, args);
  await prepare(f.root, { tools: f.tools, platform: f.platform, arch: f.arch });
  const install = f.calls.find((call) => call[0] === 'pnpm' && call[1] === f.kit && call[2] === 'install');
  assert.ok(install.includes('--frozen-lockfile'));
  assert.equal(install.includes('--no-frozen-lockfile'), false);
});

test('agent-kit dependency changes refresh ignored lock before inherited frozen postinstall', async (t) => {
  const f = fixture(t);
  const lockFile = path.join(f.kit, 'pnpm-lock.yaml');
  const packageFile = path.join(f.kit, 'package.json');
  const pnpmRun = f.tools.pnpmRun;
  const expected = () => JSON.stringify(core.readJson(packageFile).dependencies ?? {});
  f.tools.pnpmRun = (dir, args) => {
    if (dir === f.kit && args[0] === 'install') {
      assert.ok(args.includes('--no-frozen-lockfile'));
      write(lockFile, expected());
    }
    if (dir === f.p.base && args[0] === 'install') assert.equal(fs.readFileSync(lockFile, 'utf8'), expected(), 'inherited CI=true install sees matching lock');
    return pnpmRun(dir, args);
  };
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  write(packageFile, { packageManager: 'pnpm@9.15.5', dependencies: { example: '2.0.0' } });
  await prepare(f.root, options);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '{"example":"2.0.0"}');
  f.calls.length = 0;
  await prepare(f.root, options);
  assert.equal(f.calls.filter((call) => ['pnpm', 'npm'].includes(call[0])).length, 0);
});

test('file-server CLI payload supports stale main metadata and requires real server entry', (t) => {
  const f = fixture(t);
  const directory = path.join(f.root, 'actual-file-server');
  write(path.join(directory, 'package.json'), { name: 'nuwax-file-server', main: 'index.js', bin: { 'nuwax-file-server': './dist/cli.js' } });
  write(path.join(directory, 'dist/cli.js'), 'CLI entry');
  write(path.join(directory, 'dist/server.js'), 'server entry');
  assert.equal(packageReady(directory), true);
  assert.equal(sourcePayloadReady('nuwax-file-server', directory), true);
  fs.rmSync(path.join(directory, 'dist/server.js'));
  assert.equal(sourcePayloadReady('nuwax-file-server', directory), false);
});

test('ignored standalone lock generated by postinstall does not invalidate warm cache', async (t) => {
  const f = fixture(t);
  const pnpmRun = f.tools.pnpmRun;
  f.tools.pnpmRun = (dir, args) => {
    if (dir === f.p.base && args[0] === 'install') write(path.join(f.kit, 'pnpm-lock.yaml'), 'generated by inherited postinstall');
    return pnpmRun(dir, args);
  };
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  f.calls.length = 0;
  await prepare(f.root, options);
  assert.equal(f.calls.filter((call) => ['pnpm', 'npm'].includes(call[0])).length, 0);
});

test('kit edits invalidate workspace; ABI and missing native artifacts invalidate rebuild', async (t) => {
  const f = fixture(t);
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  write(path.join(f.kit, 'src/index.ts'), 'export const value = 2');
  f.calls.length = 0;
  await prepare(f.root, options);
  assert.ok(f.calls.some((call) => call[0] === 'pnpm' && call[1] === f.p.base && call.includes('--force')));
  f.calls.length = 0;
  fs.rmSync(path.join(f.p.client, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'));
  await prepare(f.root, options);
  assert.ok(f.calls.some((call) => call.includes('rebuild:better-sqlite3')));
  f.calls.length = 0;
  const run = f.tools.run;
  f.tools.run = (...args) => args[1][0] === '-p' ? { status: 0, stdout: '144', stderr: '' } : run(...args);
  await prepare(f.root, options);
  assert.ok(f.calls.some((call) => call.includes('rebuild:better-sqlite3')));
});

test('missing Electron binary is fetched by the package installer, never by pnpm rebuild', async (t) => {
  const f = fixture(t);
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  const installer = path.join(f.p.client, 'node_modules/electron/install.js');
  assert.ok(f.calls.some((call) => call[0] === 'run' && call[1] === process.execPath && call[2] === installer));
  assert.equal(f.calls.some((call) => call[0] === 'pnpm' && call.includes('rebuild')), false);
  f.calls.length = 0;
  await prepare(f.root, options);
  assert.equal(f.calls.some((call) => call[2] === installer), false, 'warm preparation reuses the downloaded binary');
});

test('preparation fails clearly when the Electron installer leaves no binary', async (t) => {
  const f = fixture(t);
  const installer = path.join(f.p.client, 'node_modules/electron/install.js');
  const run = f.tools.run;
  f.tools.run = (...args) => args[1][0] === installer ? { status: 0, stdout: '', stderr: '' } : run(...args);
  await assert.rejects(prepare(f.root, { tools: f.tools, platform: f.platform, arch: f.arch }), /Electron 可执行文件缺失/);
});

test('managed source refresh preserves developer checkout and only fetches explicitly', async (t) => {
  const f = fixture(t);
  const original = path.join(f.p.client, 'sources/nuwax-file-server/important.ts');
  write(original, 'developer work');
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  f.calls.length = 0;
  await prepare(f.root, { ...options, refreshResources: true });
  assert.ok(f.calls.some((call) => call.includes('fetch')));
  assert.equal(fs.readFileSync(original, 'utf8'), 'developer work');
  assert.equal(f.calls.some((call) => call.includes('reset') || call.includes('clean')), false);
});

test('source resource preparation preserves a developer checkout in resources', async (t) => {
  const f = fixture(t);
  const destination = path.join(f.p.client, 'resources/nuwax-file-server');
  write(path.join(destination, '.git'), 'developer repository');
  write(path.join(destination, 'src/important.ts'), 'developer work');
  await assert.rejects(prepare(f.root, { tools: f.tools, platform: f.platform, arch: f.arch }), /拒绝覆盖资源中的源码检出/);
  assert.equal(fs.readFileSync(path.join(destination, 'src/important.ts'), 'utf8'), 'developer work');
});

test('unknown plain legacy payload is backed up before automatic migration', async (t) => {
  const f = fixture(t);
  const destination = path.join(f.p.client, 'resources/nuwax-file-server');
  write(path.join(destination, 'dist/old.js'), 'legacy work');
  write(path.join(destination, 'notes.txt'), 'keep this note');
  await prepare(f.root, { tools: f.tools, platform: f.platform, arch: f.arch });
  const backups = fs.readdirSync(path.join(f.p.cache, 'legacy-resources'));
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^nuwax-file-server-/);
  const backup = path.join(f.p.cache, 'legacy-resources', backups[0]);
  assert.equal(fs.readFileSync(path.join(backup, 'notes.txt'), 'utf8'), 'keep this note');
  assert.equal(fs.readFileSync(path.join(backup, 'dist/old.js'), 'utf8'), 'legacy work');
  assert.ok(fs.existsSync(path.join(destination, 'dist/index.js')));
  assert.ok(fs.existsSync(path.join(destination, '.toolchain-resource.json')));
});

test('managed source resources with local edits are preserved on refresh', async (t) => {
  const f = fixture(t);
  const options = { tools: f.tools, platform: f.platform, arch: f.arch };
  await prepare(f.root, options);
  const entry = path.join(f.p.client, 'resources/nuwax-file-server/dist/index.js');
  write(entry, 'developer edit');
  await assert.rejects(prepare(f.root, { ...options, refreshResources: true }), /资源目录含本地改动/);
  assert.equal(fs.readFileSync(entry, 'utf8'), 'developer edit');
});

test('commercial Windows preparation skips legacy sandbox resources and Rust', async (t) => {
  const f = fixture(t, { platform: 'win32', arch: 'x64' });
  await prepare(f.root, { tools: f.tools, platform: 'win32', arch: 'x64' });
  const legacy = new Set(['sandboxed-mcp', 'sandbox-runtime', 'sandbox-helper-win', 'gui-server', 'windows-mcp']);
  assert.ok(resourceSpecs(f.p.client, 'win32', 'x64').every((spec) => !legacy.has(spec.name)));
  assert.ok(f.calls.every((call) => !call.some((part) => typeof part === 'string' && part !== '!agent-gui-server' && /sandbox-helper|sandbox-runtime|sandboxed-mcp|agent-gui-server|windows-mcp|prepare:gui-server/.test(part))));
  assert.ok(f.calls.every((call) => call[1] !== 'cargo'));
  assert.equal(fs.existsSync(path.join(f.p.cache, 'prepare.lock')), false);
});

test('default dist pin rejects stale stamp and dirty artifact tree', async (t) => {
  const f = fixture(t);
  write(path.join(f.p.dist, 'version.json'), { gitHash: 'wronghash' });
  await assert.rejects(validatePinnedFrontend(f.root, f.tools), /产物戳/);
  write(path.join(f.p.dist, 'version.json'), { gitHash: f.sourceSha.slice(0, 9) });
  const git = f.tools.git;
  f.tools.git = (dir, args) => args[0] === 'status' && dir === f.p.dist ? ' M index.html' : git(dir, args);
  await assert.rejects(validatePinnedFrontend(f.root, f.tools), /未对齐/);
});

test('bundled runtime resources join the spec list with opencode-plugin right after nuwaxcode', (t) => {
  const f = fixture(t);
  const specs = resourceSpecs(f.p.client, 'darwin', 'arm64');
  const names = specs.map((spec) => spec.name);
  const byName = Object.fromEntries(specs.map((spec) => [spec.name, spec]));
  for (const name of ['opencode-plugin', 'mcp', 'pnpm']) {
    assert.ok(names.includes(name), `${name} is in resourceSpecs`);
    assert.equal(byName[name].script, `prepare:${name}`);
  }
  // 插件版本与 nuwaxcode 引擎版本一致，准备必须排在 nuwaxcode 之后
  assert.equal(names.indexOf('opencode-plugin'), names.indexOf('nuwaxcode') + 1);
  assert.equal(byName['opencode-plugin'].files.length, 1);
  assert.ok(byName['mcp'].files[0].endsWith(path.join('mcp', 'manifest.json')));
  assert.ok(byName['pnpm'].files[0].endsWith(path.join('pnpm', 'node_modules', 'pnpm', 'package.json')));
  assert.equal(specs.some((spec) => spec.optional && ['opencode-plugin', 'mcp', 'pnpm'].includes(spec.name)), false);
  // 复用键包含 bundles 清单与锁文件：只改它们时热机器不能复用旧产物
  const bundleInputs = (name, extra = []) => ['package.json', 'package-lock.json', ...extra]
    .map((file) => path.join(f.p.client, 'scripts', 'bundles', name, file));
  assert.deepEqual(byName['opencode-plugin'].inputs, bundleInputs('opencode-plugin'));
  assert.deepEqual(byName['mcp'].inputs, bundleInputs('mcp', ['bundle.json']));
  assert.deepEqual(byName['pnpm'].inputs, bundleInputs('pnpm'));
});

test('input hashing ignores build/cache and catches source contents; packageReady checks declared entry', (t) => {
  const f = fixture(t);
  const before = inputDigest([f.kit]);
  write(path.join(f.kit, 'dist/index.js'), 'build changes');
  assert.equal(inputDigest([f.kit]), before);
  write(path.join(f.kit, 'src/index.ts'), 'source changes');
  assert.notEqual(inputDigest([f.kit]), before);
  write(path.join(f.kit, 'package.json'), { main: 'dist/missing.js' });
  assert.equal(packageReady(f.kit), false);
});
