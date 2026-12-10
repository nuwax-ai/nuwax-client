import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import config from '../../client.config.mjs';
import * as core from './core.mjs';
import { ensureCommercialDependencies } from './commercial-dependencies.mjs';
import { captureSourceLockFile, prepareCaptureResources } from './capture-resources.mjs';
import { terminalCompatLockFile, prepareTerminalCompatResources } from './terminal-compat-resources.mjs';
import sourcePatches from '../source-patches.cjs';

const ignoredInputs = new Set(['node_modules', '.git', 'dist', 'release', '.cache', 'target']);
export const sourceNames = ['nuwax-file-server', 'claude-code-acp-ts'];

export function fileReady(file) {
  try { return fs.statSync(file).isFile() && fs.statSync(file).size > 0; } catch { return false; }
}

// Content, rather than mtime, determines whether an install or build is reusable.
export function inputDigest(entries, { excludeNames = [] } = {}) {
  const ignored = new Set([...ignoredInputs, ...excludeNames]);
  const hash = createHash('sha256');
  const visit = (file, label) => {
    hash.update(label);
    if (!fs.existsSync(file)) { hash.update('<missing>'); return; }
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) { hash.update(fs.readlinkSync(file)); return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (!ignored.has(name) && !name.startsWith('.env')) visit(path.join(file, name), `${label}/${name}`);
      }
    } else hash.update(fs.readFileSync(file));
  };
  entries.forEach((file, i) => visit(file, String(i)));
  return hash.digest('hex');
}

export function commercialEnv(root, overrides = {}) {
  const p = core.paths(root);
  return {
    ...process.env,
    NUWAX_APP_IDENTIFIER: config.product.identifier,
    NUWAX_APP_DISPLAY_NAME: config.product.displayName,
    NUWAX_DEV_PROFILE: '',
    NUWAX_UPDATE_FEED_BASE: config.product.feedBase,
    NUWAX_DOWNLOAD_PAGE_URL: config.product.downloadUrl,
    NUWAX_PORT_OFFSET: String(config.product.portOffset),
    NUWAX_LOCAL_PORT_MODE: 'auto',
    NUWAX_FRONTEND_DIST: p.dist,
    TARGET_ARCH: process.arch,
    ...overrides,
  };
}

function safeJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function packageReady(dir) {
  const pkg = safeJson(path.join(dir, 'package.json'));
  if (!pkg) return false;
  const binaries = Object.values(typeof pkg.bin === 'object' && pkg.bin ? pkg.bin : pkg.bin ? { bin: pkg.bin } : {}).filter(Boolean);
  // CLI resources are launched through bin. Some published CLI metadata retains
  // a stale main that is not part of its distributable payload.
  const entries = binaries.length ? binaries : [pkg.main].filter(Boolean);
  if (entries.length) return entries.every((entry) => fileReady(path.join(dir, entry)));
  try { return fs.readdirSync(path.join(dir, 'dist')).some((name) => /\.(?:c?js|mjs)$/.test(name)); } catch { return false; }
}

export function runtimeDependenciesReady(dir) {
  const pkg = safeJson(path.join(dir, 'package.json'));
  return Boolean(pkg && Object.keys(pkg.dependencies ?? {}).every((name) => fileReady(path.join(dir, 'node_modules', name, 'package.json'))));
}

export function sourcePayloadReady(name, dir) {
  return packageReady(dir) && runtimeDependenciesReady(dir) &&
    (name !== 'nuwax-file-server' || fileReady(path.join(dir, 'dist/server.js')));
}

export function resourceSpecs(client, platform = process.platform, arch = process.arch) {
  const r = path.join(client, 'resources');
  const exe = platform === 'win32' ? '.exe' : '';
  const key = `${platform}-${arch}`;
  const specs = [
    ['uv', [path.join(r, 'uv/bin', `uv${exe}`)]],
    ['node', [path.join(r, 'node', key, 'bin', `node${exe}`)]],
    ['ripgrep', [path.join(r, 'ripgrep/bin', `rg${exe}`)]],
    ['lanproxy', [path.join(r, 'lanproxy/bin/lanproxy-client.js')]],
    ['ttyd', [path.join(r, 'ttyd/bin', `ttyd${exe}`)], true],
    ['mcp-proxy', [path.join(r, 'mcp-proxy-ts/dist/index.js'), path.join(r, 'mcp-proxy-ts/dist/lib.bundle.mjs')]],
    ['nuwaxcode', [path.join(r, 'nuwaxcode', platform === 'win32' ? `windows-${arch}` : key, 'bin', `nuwaxcode${exe}`)]],
    // opencode-plugin 紧跟 nuwaxcode：插件版本与引擎版本一致，须在 nuwaxcode 就绪后准备
    ['opencode-plugin', [path.join(r, 'opencode-plugin/.version')]],
    ['harness', [path.join(r, 'nuwax-harness-acp-ts/dist/index.js')]],
    ['agent-desktop', [path.join(r, 'agent-desktop', key, `agent-desktop-${key}${exe}`), path.join(r, 'agent-desktop', key, 'source.json')]],
    // 内网离线运行依赖随包目录（spec: intranet-offline-runtime-bundles.md）
    ['mcp', [path.join(r, 'mcp/manifest.json')]],
    ['pnpm', [path.join(r, 'pnpm/node_modules/pnpm/package.json')]],
  ].map(([name, files, optional = false]) => ({ name, script: `prepare:${name}`, files, optional }));
  const root = path.resolve(client, '../../..');
  specs.find(spec => spec.name === 'agent-desktop').inputs = [
    'scripts/client/agent-desktop-resources.mjs', 'scripts/client/agent-desktop-windows.mjs',
    'third-party/patches/agent-desktop-windows-no-focus.patch',
  ].map(file => path.join(root, file));
  // 随包 npm 包树（插件 / 三个 MCP / pnpm）的版本钉在 scripts/bundles 的清单与
  // 锁文件里：只改它们时复用键也须失效，热机器才会重新生成（CI 发版走无条件的
  // prepare:all，不走这里的复用键）
  const bundleInputs = (name, extra = []) => ['package.json', 'package-lock.json', ...extra]
    .map(file => path.join(client, 'scripts', 'bundles', name, file));
  specs.find(spec => spec.name === 'opencode-plugin').inputs = bundleInputs('opencode-plugin');
  specs.find(spec => spec.name === 'mcp').inputs = bundleInputs('mcp', ['bundle.json']);
  specs.find(spec => spec.name === 'pnpm').inputs = bundleInputs('pnpm');
  if (platform === 'win32') {
    specs.splice(1, 0, { name: 'git', script: 'prepare:git', files: [path.join(r, 'git/cmd/git.exe'), path.join(r, 'git/bin/bash.exe')] });
  }
  return specs;
}

export function electronBinary(client, platform = process.platform) {
  const dir = path.join(client, 'node_modules/electron');
  try { return path.join(dir, 'dist', fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim()); } catch {
    return path.join(dir, 'dist', platform === 'win32' ? 'electron.exe' : platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
  }
}

async function ensureSubmodules(root, options, tools) {
  const declared = await tools.git(root, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']);
  const names = declared.split('\n').map((line) => line.trim().split(/\s+/).slice(1).join(' ')).filter(Boolean);
  if (!names.length) return;
  // 已检出但 HEAD 与 pin 不一致时，后面的双 pin 校验会让 dev 直接失败，而用户看到
  // 的提示是跑整条 sub:update（拉源码+构建+推送产物仓）。这里先把检出对齐到 pin，
  // 让 dev 能继续。`-`=未初始化，`+`=检出落后于 pin。
  let status = "";
  try {
    status = await tools.git(root, ["submodule", "status"]);
  } catch {
    status = ""; // 该命令失败不阻断：下方仍会按缺失项初始化
  }
  const behind = new Set();
  for (const line of status.split("\n")) {
    // 每行形如 `+<sha> <路径> <描述>`：第一列是检出的 commit，第二列才是子模块路径
    const match = /^[-+]\s*\S+\s+(\S+)/.exec(line.trim());
    if (match) behind.add(match[1]);
  }
  const outdated = names.filter(
    (name) => behind.has(name) || !fs.existsSync(path.join(root, name, '.git')),
  );
  if (!outdated.length) return;
  const missing = outdated.filter((name) => !fs.existsSync(path.join(root, name, '.git')));
  const stale = outdated.filter((name) => !missing.includes(name));
  if (missing.length) console.log(`[prepare] 初始化缺失子模块: ${missing.join(', ')}`);
  if (stale.length) console.log(`[prepare] 子模块检出落后于 pin，对齐: ${stale.join(', ')}`);
  if (!options.dryRun) {
    await tools.run('git', ['submodule', 'update', '--init', '--depth', '1', '--', ...outdated], { cwd: root });
  }
}

export async function validatePinnedFrontend(root, tools = core) {
  const p = tools.paths(root);
  const tree = await tools.git(root, ['ls-tree', 'HEAD', '--', 'nuwax', 'nuwax-dist']);
  const links = Object.fromEntries(tree.split('\n').filter(Boolean).map((line) => {
    const [metadata, name] = line.split('\t');
    const [mode, , sha] = metadata.split(' ');
    if (mode !== '160000') throw new Error(`[prepare] ${name} 必须是 submodule gitlink`);
    return [name, sha];
  }));
  if (!links.nuwax || !links['nuwax-dist']) throw new Error('[prepare] 缺少 nuwax / nuwax-dist 双 pin，先运行 sub:update');
  const stamp = safeJson(path.join(p.dist, 'version.json'))?.gitHash;
  if (!fileReady(path.join(p.dist, 'index.html')) || typeof stamp !== 'string' || stamp.length < 7 || !links.nuwax.startsWith(stamp)) {
    throw new Error(`[prepare] nuwax-dist 产物戳 ${stamp ?? '(缺失)'} 与源码 pin ${links.nuwax.slice(0, 9)} 不匹配，运行 npm run sub:update`);
  }
  const distHead = await tools.git(p.dist, ['rev-parse', 'HEAD']);
  if (await tools.git(p.frontend, ['rev-parse', 'HEAD']) !== links.nuwax) throw new Error('[prepare] nuwax HEAD 已偏离源码 pin；更新双 pin 或使用 --frontend source');
  if (distHead !== links['nuwax-dist'] || await tools.git(p.dist, ['status', '--porcelain'])) {
    throw new Error('[prepare] nuwax-dist 工作树未对齐已提交的产物 pin；先保留本地改动并完成双 pin 提交');
  }
  return { sourceSha: links.nuwax, distSha: distHead, stamp, distDir: p.dist };
}

function sanitizeLinks(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) sanitizeLinks(file);
    else if (entry.isSymbolicLink() && (path.isAbsolute(fs.readlinkSync(file)) || !fs.existsSync(file))) fs.unlinkSync(file);
  }
}

async function prepareSource(p, name, source, options, tools, state, save) {
  const cacheDir = path.join(p.cache, 'sources', `${name}-${tools.fingerprint([source.url, source.branch]).slice(0, 12)}`);
  const marker = path.join(cacheDir, '.toolchain-source.json');
  const destination = path.join(p.client, 'resources', name);
  const ownershipFile = path.join(destination, '.toolchain-resource.json');
  const artifact = () => inputDigest([path.join(destination, 'package.json'), path.join(destination, 'dist')]);
  let legacyPayload = false;
  // Legacy scripts sometimes cloned developer checkouts into resources. Only
  // outputs previously produced by this tool may be replaced automatically.
  if (fs.existsSync(destination) && fs.readdirSync(destination).length > 0) {
    if (fs.existsSync(path.join(destination, '.git'))) throw new Error(`[prepare] 拒绝覆盖资源中的源码检出 ${destination}；请先保留并移走该目录`);
    const ownership = safeJson(ownershipFile);
    const recorded = state.sources?.[name];
    const recordedOwner = recorded?.url === source.url && recorded?.branch === source.branch;
    legacyPayload = !recordedOwner || Boolean(ownership && (ownership.url !== source.url || ownership.branch !== source.branch));
    if (recorded && recorded.artifact !== artifact()) throw new Error(`[prepare] 资源目录含本地改动 ${destination}；请先保留并移走该目录`);
    if (!legacyPayload && !ownership) tools.atomicJson(ownershipFile, { url: source.url, branch: source.branch, sha: recorded.sha });
  }
  if (!fs.existsSync(path.join(cacheDir, '.git'))) {
    if (fs.existsSync(cacheDir)) throw new Error(`[prepare] 非工具链源码缓存占用了 ${cacheDir}，请先移走`);
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    await tools.run('git', ['clone', '--depth', '1', '--branch', source.branch, '--', source.url, cacheDir], { cwd: p.root });
    tools.atomicJson(marker, { url: source.url, branch: source.branch });
  }
  const owner = safeJson(marker);
  if (owner?.url !== source.url || owner?.branch !== source.branch) throw new Error(`[prepare] 拒绝修改来源不明的缓存 ${cacheDir}`);
  if (await tools.git(cacheDir, ['status', '--porcelain', '--untracked-files=no'])) throw new Error(`[prepare] 工具链缓存存在源码改动: ${cacheDir}；请先保留改动`);
  if (options.refreshResources) {
    await tools.git(cacheDir, ['fetch', 'origin', source.branch]);
    await tools.git(cacheDir, ['checkout', '--detach', `origin/${source.branch}`]);
  }
  const sha = await tools.git(cacheDir, ['rev-parse', 'HEAD']);
  const patch = name === 'nuwax-file-server' ? sourcePatches.fileServerPatch(p.root, source.url) : undefined;
  const key = tools.fingerprint([sha, patch?.hash, options.platform, options.arch, process.versions.node, inputDigest([path.join(cacheDir, 'package.json'), path.join(cacheDir, 'package-lock.json')])]);
  if (!legacyPayload && state.sources?.[name]?.key === key && state.sources?.[name]?.artifact === artifact() && sourcePayloadReady(name, destination) && fs.existsSync(path.join(destination, 'node_modules'))) {
    console.log(`[prepare] 复用 ${name} @ ${sha.slice(0, 9)}`);
    return;
  }
  const patched = patch ? sourcePatches.createPatchedSource(cacheDir, patch.file) : undefined;
  const buildDir = patched?.directory ?? cacheDir;
  try {
  const install = fileReady(path.join(buildDir, 'package-lock.json')) ? ['ci', '--ignore-scripts', '--include=dev'] : ['install', '--ignore-scripts', '--no-package-lock', '--include=dev'];
  await tools.run('npm', install, { cwd: buildDir, env: { ...process.env, CI: 'true' } });
  const sourcePackage = tools.readJson(path.join(buildDir, 'package.json'));
  if (sourcePackage.scripts?.build) await tools.npmRun(buildDir, 'build');
  else await tools.run('npm', ['exec', '--no', '--', 'tsc'], { cwd: buildDir });
  if (!sourcePayloadReady(name, buildDir)) throw new Error(`[prepare] ${name} 构建没有生成完整的 CLI/服务入口及运行依赖`);
  if (legacyPayload) {
    const backup = path.join(p.cache, 'legacy-resources', `${name}-${randomUUID()}`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    try { fs.renameSync(destination, backup); } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      fs.cpSync(destination, backup, { recursive: true });
      fs.rmSync(destination, { recursive: true });
    }
    console.warn(`[prepare] 已保留旧资源目录: ${backup}`);
  }
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of ['dist', 'node_modules', 'package.json', 'LICENSE', 'LICENSE.md']) {
    const from = path.join(buildDir, entry);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(destination, entry), { recursive: true, filter: (file) => !/(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/.test(file) });
  }
  fs.writeFileSync(path.join(destination, '.commit-hash'), `${sha}\n`);
  tools.atomicJson(ownershipFile, { url: source.url, branch: source.branch, sha });
  state.sources ??= {};
  state.sources[name] = { key, sha, artifact: artifact(), url: source.url, branch: source.branch };
  if (patch) fs.writeFileSync(path.join(destination, '.source-patch-sha256'), `${patch.hash}\n`);
  save();
  } finally { patched?.dispose(); }

}

/** Shared preparation for dev and pack. Existing developer sources are never updated. */
export async function prepare(root, options = {}) {
  const tools = options.tools ?? core;
  const p = tools.paths(root);
  const opt = { frontend: config.frontend.mode, platform: process.platform, arch: process.arch, ...options };
  if (!['dist', 'source', 'remote'].includes(opt.frontend)) throw new Error('[prepare] frontend 必须是 dist、source 或 remote');
  await ensureSubmodules(root, opt, tools);
  const plan = ['commercial-dependencies', 'agent-kit', 'workspace', 'native', 'resources'];
  if (opt.dryRun) {
    console.log(`[prepare] dry-run: ${plan.join(' → ')} (${opt.platform}-${opt.arch}, frontend=${opt.frontend})`);
    return { ...p, dryRun: true, steps: plan };
  }
  const frontend = opt.frontend === 'dist' ? await validatePinnedFrontend(root, tools) : null;
  fs.mkdirSync(p.cache, { recursive: true });
  return tools.withLock(root, 'prepare', async () => {
  const stateFile = path.join(p.cache, 'prepare.json');
  const state = safeJson(stateFile) ?? {};
  const save = () => tools.atomicJson(stateFile, state);
  const env = commercialEnv(root, { TARGET_ARCH: opt.arch });
    await ensureCommercialDependencies(root, tools);
    const kit = path.join(p.base, 'crates/agent-kit');
    // Only a tracked agent-kit lock participates in reproducible build inputs;
    // an ignored local lock must not invalidate the prepared workspace cache.
    const kitLockTracked = Boolean(await tools.git(p.base, ['ls-files', '--error-unmatch', '--', 'crates/agent-kit/pnpm-lock.yaml'], { allowFailure: true }));
    const kitKey = tools.fingerprint([opt.platform, opt.arch, process.versions.node, inputDigest([kit], { excludeNames: kitLockTracked ? [] : ['pnpm-lock.yaml'] })]);
    if (state.kit !== kitKey || !['index.js', 'index.cjs', 'index.d.ts'].every((name) => fileReady(path.join(kit, 'dist', name)))) {
      await tools.pnpmRun(kit, ['install', '--ignore-workspace', kitLockTracked && fileReady(path.join(kit, 'pnpm-lock.yaml')) ? '--frozen-lockfile' : '--no-frozen-lockfile', '--prod=false'], { env: { ...env, CI: 'true' } });
      await tools.pnpmRun(kit, ['run', 'build'], { env });
      if (!['index.js', 'index.cjs', 'index.d.ts'].every((name) => fileReady(path.join(kit, 'dist', name)))) throw new Error('[prepare] agent-kit 构建入口缺失');
      state.kit = kitKey;
      save();
    } else console.log('[prepare] 复用 agent-kit');
    const workspaceKey = tools.fingerprint([kitKey, opt.platform, opt.arch, process.versions.node, inputDigest([path.join(p.base, 'package.json'), path.join(p.base, 'pnpm-lock.yaml'), path.join(p.base, 'pnpm-workspace.yaml'), path.join(p.client, 'package.json')])]);
    const dependenciesReady = ['electron', 'vite', 'better-sqlite3', '@nuwax-ai/agent-kit'].every((name) => fileReady(path.join(p.client, 'node_modules', name, 'package.json')));
    if (state.workspace !== workspaceKey || !dependenciesReady) {
      await tools.pnpmRun(p.base, ['install', '--frozen-lockfile', '--prod=false', '--filter', '@nuwax-ai/nuwaclaw...', ...(state.workspace ? ['--force'] : [])], { env: { ...env, CI: 'true' } });
      if (!['electron', 'vite', 'better-sqlite3', '@nuwax-ai/agent-kit'].every((name) => fileReady(path.join(p.client, 'node_modules', name, 'package.json')))) throw new Error('[prepare] 工作区依赖入口缺失');
      state.workspace = workspaceKey;
      save();
    } else console.log('[prepare] 复用工作区依赖');
    const electron = electronBinary(p.client, opt.platform);
    // Electron 42+ 的 npm 包没有安装脚本，pnpm install 不会下载二进制，需由官方安装器触发。
    if (!fileReady(electron)) await tools.run(process.execPath, [path.join(p.client, 'node_modules/electron/install.js')], { cwd: p.client, env });
    if (!fileReady(electron)) throw new Error('[prepare] Electron 可执行文件缺失，检查 electron install.js 及下载网络');
    const abiResult = await tools.run(electron, ['-p', 'process.versions.modules'], { cwd: p.client, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, capture: true });
    const abi = abiResult.stdout.trim();
    if (!/^\d+$/.test(abi)) throw new Error('[prepare] 无法获取 Electron 原生模块 ABI');
    const native = path.join(p.client, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node');
    const nativeKey = tools.fingerprint([workspaceKey, abi, opt.platform, opt.arch]);
    if (state.native?.key !== nativeKey || state.native?.artifact !== inputDigest([native]) || !fileReady(native)) {
      // better-sqlite3 13 是 Node-API 模块，自带预编译产物，electron-rebuild 不再编译；
      // 这里强制从源码构建，产物路径与打包配置保持一致。
      await tools.npmRun(p.client, 'rebuild:better-sqlite3', [], { env });
      if (!fileReady(native)) throw new Error('[prepare] better_sqlite3.node 未生成；检查 Python 和系统 C/C++ 构建工具');
    }
    await tools.run(electron, ['-e', "const db = new (require('better-sqlite3'))(':memory:'); db.prepare('select 1').get(); db.close()"], { cwd: p.client, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, capture: true });
    state.native = { key: nativeKey, abi, artifact: inputDigest([native]) };
    save();
    const scriptsKey = inputDigest([path.join(p.client, 'scripts/prepare'), path.join(p.client, 'scripts/utils'), ...(process.env.NUWAXCODE_DIST_DIR ? [process.env.NUWAXCODE_DIST_DIR] : [])]);
    const resourceKey = tools.fingerprint([workspaceKey, scriptsKey, opt.platform, opt.arch]);
    state.resources ??= {};
    for (const spec of resourceSpecs(p.client, opt.platform, opt.arch)) {
      const key = spec.inputs ? tools.fingerprint([resourceKey, inputDigest(spec.inputs)]) : resourceKey;
      const ready = () => spec.files.every(fileReady) && (!spec.check || spec.check());
      if (state.resources[spec.name]?.key === key && state.resources[spec.name]?.artifact === inputDigest(spec.files) && (ready() || state.resources[spec.name]?.skipped && spec.optional)) {
        console.log(`[prepare] 复用 ${spec.name}`);
        continue;
      }
      if (spec.name === 'node' && !ready()) fs.rmSync(path.join(p.client, 'resources/node', `${opt.platform}-${opt.arch}`), { recursive: true, force: true });
      await tools.npmRun(p.client, spec.script, [], { env });
      if (!ready() && !spec.optional) throw new Error(`[prepare] ${spec.script} 返回成功但产物缺失: ${spec.files.join(', ')}`);
      const skipped = !ready();
      if (skipped) console.warn(`[prepare] ${spec.name} 当前平台未提供资源，相关功能不可用`);
      state.resources[spec.name] = { key, skipped, artifact: inputDigest(spec.files) };
      save();
    }
    let captureDir = null;
    let terminalCompatDir = null;
    if (fs.existsSync(terminalCompatLockFile(root))) {
      terminalCompatDir = await (opt.prepareTerminalCompatResources ?? prepareTerminalCompatResources)(root, { tools, platform: opt.platform, arch: opt.arch, refreshResources: opt.refreshResources });
    }
    if (config.features?.capture?.enabled !== false && fs.existsSync(captureSourceLockFile(root))) {
      captureDir = await (opt.prepareCaptureResources ?? prepareCaptureResources)(root, { tools, platform: opt.platform, arch: opt.arch, refreshResources: opt.refreshResources });
    }
    const pkg = tools.readJson(path.join(p.client, 'package.json'));
    for (const name of sourceNames) {
      if (!pkg.bundledSources?.[name]) throw new Error(`[prepare] 缺少 bundledSources.${name}`);
      await prepareSource(p, name, pkg.bundledSources[name], opt, tools, state, save);
    }
    if (opt.frontend === 'source') {
      const frontendKey = tools.fingerprint([opt.platform, opt.arch, process.versions.node, inputDigest([path.join(p.frontend, 'package.json'), path.join(p.frontend, 'pnpm-lock.yaml')])]);
      if (state.frontend !== frontendKey || !fileReady(path.join(p.frontend, 'node_modules/@umijs/max/package.json'))) {
        await tools.pnpmRun(p.frontend, ['install', '--frozen-lockfile', '--prod=false'], { env: { ...process.env, CI: 'true' } });
        state.frontend = frontendKey;
        tools.atomicJson(path.join(p.cache, 'frontend-install.json'), { key: tools.fingerprint([tools.fileHash(path.join(p.frontend, 'package.json')), tools.fileHash(path.join(p.frontend, 'pnpm-lock.yaml')), opt.platform, opt.arch, process.version]) });
        save();
      } else console.log('[prepare] 复用前端依赖');
    }
    sanitizeLinks(path.join(p.client, 'resources'));
    console.log(`[prepare] 就绪 (${opt.platform}-${opt.arch}, Electron ABI ${abi})`);
    return { ...p, frontend, abi, env, captureDir, terminalCompatDir };
  });
}
