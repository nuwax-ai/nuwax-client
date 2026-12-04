import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run } from './client/core.mjs';
import { release, releaseIdentity, committedSigningTools, remoteScript, selectRun, verifyManifests, verifyMirrors, retryGitHubRead } from './client/release.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const signingToolFiles = { 'sign-release-win-v2.sh': '#!/bin/bash\nexit 0', 'sign-win.js': '// committed signer',
  'sign-windows-release.cjs': '// package signer', 'windows-signing.cjs': '// source proof', 'nsis-provenance.cjs': '// compiled NSIS proof', 'sign-windows-files.ps1': '# Authenticode checks' };
const source = { client: 'a'.repeat(40), shell: 'b'.repeat(40), frontend: 'c'.repeat(40), dist: 'd'.repeat(40) };
const settings = { repo: 'example/client', signHost: 'win-fixture', signGhPath: '/c/Program Files/GitHub CLI', s3Base: 'https://s3.invalid/client', ossBase: 'https://oss.invalid/client' };

test('GitHub read retries are bounded and never repeat permanent failures', async () => {
  let attempts = 0;
  const waits = [], options = { wait: async ms => waits.push(ms), log: () => {} };
  assert.equal(await retryGitHubRead(async () => { if (++attempts < 3) throw new Error('unexpected EOF'); return 'ok'; }, options), 'ok');
  assert.deepEqual(waits, [1000, 2000]);
  attempts = 0;
  await assert.rejects(retryGitHubRead(async () => { attempts++; throw new Error('HTTP 403 Forbidden'); }, options), /403/);
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(retryGitHubRead(async () => { attempts++; throw new Error('HTTP 502'); }, options), /502/);
  assert.equal(attempts, 3);
});

test('CLI storage verification uses provenance SHA256 headers without downloading installers', async () => {
  const f = fixture(), value = JSON.parse(f.data.get('release-provenance.json'));
  value.s3Checksums = Object.fromEntries([...f.data].filter(([name]) => name !== 'release-provenance.json').map(([name, bytes]) =>
    [name, { size: bytes.length, sha256: digest(bytes), checksumType: 'FULL_OBJECT', checksumSHA256: createHash('sha256').update(bytes).digest('base64') }]));
  f.data.set('release-provenance.json', Buffer.from(JSON.stringify(value)));
  const reads = [];
  f.adapters.fetchHead = async url => {
    const bytes = f.data.get(decodeURIComponent(new URL(url).pathname.split('/').at(-1)));
    return new Response(null, { headers: { 'content-length': bytes.length, 'x-amz-checksum-sha256': createHash('sha256').update(bytes).digest('base64') } });
  };
  const hash = f.adapters.hashUrl;
  f.adapters.hashUrl = async url => { reads.push(url); return hash(url); };
  const result = await verifyMirrors(f.adapters, settings, f.identity, f.view(), source);
  assert.equal(result.version, '1.2.3');
  assert.ok(reads.every(url => !/\.exe$|\.dmg$|\.zip$|\.AppImage$/.test(url)));
  assert.ok(reads.some(url => url.endsWith('release-provenance.json')));
});

function fixture({ channel = 'stable', signed = true, publicRelease = true, root = '/nonexistent/nuwax-release-fixture' } = {}) {
  const version = channel === 'dev' ? '1.2.3-alpha.1' : channel === 'beta' ? '1.2.3-beta.1' : '1.2.3';
  const identity = releaseIdentity(channel, version);
  const calls = [];
  const data = new Map();
  const manifests = {};
  const installers = {
    'macos-arm64': ['Nuwax-1.2.3-arm64.dmg', 'Nuwax-1.2.3-arm64-mac.zip'],
    'macos-x64': ['Nuwax-1.2.3.dmg', 'Nuwax-1.2.3-mac.zip'],
    'windows-x64': ['Nuwax-Setup-1.2.3-unsigned.exe'],
    'linux-x64': ['Nuwax-1.2.3.AppImage'], 'linux-arm64': ['Nuwax-1.2.3-arm64.AppImage'],
  };
  for (const [key, originalFiles] of Object.entries(installers)) {
    const files = originalFiles.map(file => file.replaceAll('1.2.3', version));
    const [platform, arch] = key.split('-');
    files.forEach((file) => data.set(file, Buffer.from(file)));
    const value = { schemaVersion: 1, tag: identity.tag, platform, arch, source: { client: source.client, shell: source.shell, frontend: source.frontend },
      frontend: { stamp: source.frontend.slice(0, 9), distSha256: 'e'.repeat(64) }, artifacts: Object.fromEntries(files.map((name) => [name, digest(data.get(name))])) };
    if (platform === 'windows') {
      value.windowsSigning = { unsignedSize: 10, signingIdentitySha256: 'f'.repeat(64) };
      if (channel === 'stable') {
        data.set('windows-signing-input.json', Buffer.from('CI payload input'));
        const inputHash = digest(data.get('windows-signing-input.json'));
        value.artifacts['windows-signing-input.json'] = inputHash;
        value.windowsSigning.input = { name: 'windows-signing-input.json', sha256: inputHash };
      }
    }
    manifests[key] = value;
    data.set(`build-manifest-${key}.json`, Buffer.from(JSON.stringify(value)));
  }
  let isSigned = signed || channel !== 'stable';
  function sign() {
    if (channel === 'stable') {
      data.delete('Nuwax-Setup-1.2.3-unsigned.exe'); data.set(identity.windows, Buffer.from('signed exe fixture'));
      data.set('windows-signing-verification.json', Buffer.from('actual package verified'));
    }
    isSigned = true;
  }
  if (isSigned) sign();
  const prefix = channel === 'stable' ? identity.tag : `${channel}-build/${identity.tag}`;
  const platformNames = {
    'darwin-aarch64': 'Nuwax-1.2.3-arm64.dmg', 'darwin-aarch64-zip': 'Nuwax-1.2.3-arm64-mac.zip',
    'darwin-x86_64': 'Nuwax-1.2.3.dmg', 'darwin-x86_64-zip': 'Nuwax-1.2.3-mac.zip',
    'windows-x86_64': identity.windows, 'linux-x86_64': 'Nuwax-1.2.3.AppImage', 'linux-aarch64': 'Nuwax-1.2.3-arm64.AppImage',
  };
  for (const key of Object.keys(platformNames)) if (key !== 'windows-x86_64') platformNames[key] = platformNames[key].replaceAll('1.2.3', version);
  function publish() {
    const pointer = { version: identity.version, yml: { darwin: `${settings.s3Base}/${prefix}/latest-mac.yml`, linux: `${settings.s3Base}/${prefix}/latest-linux.yml`, win: `${settings.s3Base}/${prefix}/latest.yml` }, platforms: Object.fromEntries(Object.entries(platformNames).map(([key, filename]) => [key,
      { url: `${settings.s3Base}/${prefix}/${filename}`, size: data.get(filename).length, signature: Buffer.alloc(64).toString('base64') }])) };
    data.set('latest.json', Buffer.from(JSON.stringify(pointer)));
    for (const file of ['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml', 'latest-linux-x64.yml']) data.set(file, Buffer.from(`version: ${identity.version}\n`));
    data.set('release-provenance.json', Buffer.from(JSON.stringify({ schemaVersion: 1, tag: identity.tag, source: { client: source.client, shell: source.shell, frontend: source.frontend },
      builds: Object.values(manifests), assets: Object.fromEntries([...data].filter(([file]) => !file.startsWith('build-manifest-') && file !== 'release-provenance.json').map(([file, bytes]) => [file, digest(bytes)])) })));
    publicRelease = true;
  }
  if (publicRelease && isSigned) publish();
  const view = () => ({ tag_name: identity.tag, draft: !publicRelease, prerelease: channel !== 'stable', assets: [...data].map(([name, bytes]) => ({ name, size: bytes.length, digest: `sha256:${digest(bytes)}` })) });
  const build = { databaseId: 10, headBranch: identity.tag, headSha: source.client, event: 'push', status: 'completed', conclusion: 'success' };
  const successfulSync = { databaseId: 20, headBranch: 'release-fixture', headSha: source.client, event: 'workflow_dispatch', displayTitle: `Sync ${channel} ${identity.tag}`, status: 'completed', conclusion: 'success' };
  const state = { remoteTag: source.client, remoteHead: source.client, syncRuns: publicRelease ? [successfulSync] : [], builds: [build], lookup: 0, releaseTags: '', sequenceReads: 0 };
  const adapters = {
    signingTools: async (sha) => { calls.push(['signingTools', sha]); return { pin: source.shell, files: signingToolFiles }; },
    log: (message) => calls.push(['log', message]), sleep: async (ms) => calls.push(['sleep', ms]),
    git: async (args, directory) => {
      calls.push(['git', ...args]);
      if (args[0] === 'rev-parse') {
        if (args[1] === 'HEAD') return directory ? state.localHeads?.[path.basename(directory)] ?? source.client : source.client;
        if (args[1].startsWith('refs/tags')) { if (state.remoteTag) return state.remoteTag; throw new Error('no tag'); }
        return { 'nuwa-electron-shell': source.shell, nuwax: source.frontend, 'nuwax-dist': source.dist }[args[1].split(':').at(-1)];
      }
      if (args[0] === 'branch') return 'release-fixture';
      if (args[0] === 'show') return 'committed release notes';
      if (args[0] === 'status') return state.dirty ?? '';
      if (args[0] === 'diff') return state.localDirty?.[path.basename(directory)] ?? '';
      if (args[0] === 'config') {
        const folder = args.at(-1).split('.')[1];
        const revision = args[args.indexOf('--blob') + 1]?.split(':')[0];
        return args.at(-1).endsWith('.url') ? state.moduleUrls?.[revision]?.[folder] ?? `https://github.com/example/${folder}.git`
          : state.moduleBranches?.[revision]?.[folder] ?? 'main';
      }
      if (args[0] === 'ls-remote') {
        if (args[1] === '--tags') {
          state.sequenceReads++;
          const history = state.sequenceReads > 1 ? state.tagsBeforePush ?? state.releaseTags : state.releaseTags;
          return `${state.remoteTag ? `${state.remoteTag}\trefs/tags/${identity.tag}\n` : ''}${history}`;
        }
        if (args.at(-1).startsWith('refs/heads/')) return `${state.remoteHead}\t${args.at(-1)}`;
        if (args[1] === 'origin') return state.remoteTag ? `${state.remoteTag}\trefs/tags/${identity.tag}` : '';
        const folder = /\/([^/]+)\.git$/.exec(args.at(-1))?.[1];
        return state.moduleRefs?.[folder] ?? `${{ 'nuwa-electron-shell': source.shell, nuwax: source.frontend, 'nuwax-dist': source.dist }[folder]}\trefs/heads/main`;
      }
      if (args[0] === 'push' && args[2]?.startsWith('refs/tags')) state.remoteTag = source.client;
      return '';
    },
    gh: async (args) => {
      calls.push(['gh', ...args]);
      if (args[0] === 'api') {
        const folder = /^repos\/[^/]+\/([^/]+)\/compare\//.exec(args[1])?.[1];
        if (folder) {
          if (state.compareFailure?.includes(folder)) throw new Error('HTTP 404 commit unavailable');
          return { status: state.compareStatus?.[folder] ?? 'ahead' };
        }
        return view();
      }
      if (args[1] === 'list') {
        const workflow = args[args.indexOf('--workflow') + 1];
        if (workflow === identity.buildWorkflow) { state.lookup++; return state.lookup <= (state.race ?? 0) ? [{ ...build, headSha: '0'.repeat(40) }] : state.builds; }
        return state.syncRuns;
      }
      if (args[1] === 'view') {
        if (args[2] === '10') return state.buildResult ?? build;
        publish();
        return { status: 'completed', conclusion: 'success' };
      }
      throw new Error(`unexpected gh ${args}`);
    },
    exec: async (command, args, options = {}) => {
      calls.push(['exec', command, ...args, ...(options.input ? [options.input] : [])]);
      if (command === 'ssh') { if (state.signFailure) throw new Error('authentication unavailable'); sign(); }
      if (command === 'gh' && args[0] === 'workflow') state.syncRuns = [{ ...successfulSync, headSha: state.remoteHead, databaseId: 21, status: 'in_progress', conclusion: null }];
      return { status: 0, stdout: '', stderr: '' };
    },
    assetJson: async (asset) => JSON.parse(data.get(asset.name).toString()),
    assetHash: async (asset) => digest(data.get(asset.name)),
    fetchBytes: async () => {
      if (!data.has('latest.json')) throw new Error('HTTP 404: fixture channel pointer');
      return data.get('latest.json');
    },
    hashUrl: async (url) => state.corruptMirror ? '0'.repeat(64) : digest(data.get(decodeURIComponent(new URL(url).pathname.split('/').at(-1)))),
  };
  const run = (options = {}) => release(root, { channel, version: identity.version, settings, stage: channel === 'stable' && signed ? 'sync' : undefined, lookupAttempts: 3, pollAttempts: 3, ...options }, adapters);
  return { identity, data, manifests, state, calls, adapters, view, run };
}

test('release version and channel are explicit and strict', () => {
  for (const version of [undefined, '1.2', '01.2.3', '1.2.3;echo', '1.2.3-beta']) assert.throws(() => releaseIdentity('stable', version));
  assert.throws(() => releaseIdentity('nightly', '1.2.3'));
  assert.equal(releaseIdentity('beta', '1.2.3-beta.1').tag, 'v1.2.3-beta.1');
});

test('workflow selection requires exact tag, SHA and event', () => {
  const runs = [{ databaseId: 1, headBranch: 'v1.2.3', headSha: source.client, event: 'push' }];
  assert.equal(selectRun(runs, { tag: 'v1.2.3', sha: source.client }).databaseId, 1);
  for (const criteria of [{ sha: source.shell }, { event: 'workflow_dispatch' }, { tag: 'electron-v1.2.4' }])
    assert.equal(selectRun(runs, { tag: 'v1.2.3', sha: source.client, ...criteria }), undefined);
});

test('dry-run reports preflight problems without tag, dispatch, signing or downloads', async () => {
  const f = fixture();
  f.state.dirty = ' M tracked.js';
  f.state.remoteTag = 'f'.repeat(40);
  const result = await f.run({ dryRun: true });
  assert.equal(result.ok, false);
  assert.match(result.findings.join('\n'), /未提交/);
  assert.match(result.findings.join('\n'), /禁止改 tag/);
  assert.equal(f.calls.some(([type, command]) => type === 'git' && ['push', 'tag', 'commit', 'add'].includes(command)), false);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && (command === 'ssh' || first === 'workflow')), false);
});

test('stable and beta preflight allow historical frontend pins without adopting remote changes', async () => {
  for (const channel of ['stable', 'beta']) {
    const f = fixture({ channel });
    const tips = { nuwax: '1'.repeat(40), 'nuwax-dist': '2'.repeat(40) };
    f.state.moduleRefs = Object.fromEntries(Object.entries(tips).map(([folder, tip]) => [folder, `${tip}\trefs/heads/main`]));
    const gh = f.adapters.gh;
    f.adapters.gh = async args => {
      const result = await gh(args);
      // A newer commit appears while preflight is comparing the captured tip.
      if (args[0] === 'api' && args[1].includes('/compare/')) f.state.moduleRefs.nuwax = `${'3'.repeat(40)}\trefs/heads/main`;
      return result;
    };
    const result = await f.run({ dryRun: true });
    assert.equal(result.ok, true, result.findings.join('\n'));
    assert.deepEqual(result.source, source);
    assert.ok(f.calls.some(call => call[0] === 'gh' && call[2] === `repos/example/nuwax/compare/${source.frontend}...${tips.nuwax}`));
    assert.ok(f.calls.some(call => call[0] === 'gh' && call[2] === `repos/example/nuwax-dist/compare/${source.dist}...${tips['nuwax-dist']}`));
    assert.ok(f.calls.every(call => !(call[0] === 'git' && ['checkout', 'switch', 'fetch', 'add', 'commit', 'tag', 'push'].includes(call[1]))));
    assert.match(result.steps[0], /允许.*历史 pin/);
  }
});

test('frontend pins outside declared history fail before mutations even when a remote tag references them', async () => {
  for (const folder of ['nuwax', 'nuwax-dist']) {
    const pin = folder === 'nuwax' ? source.frontend : source.dist;
    for (const status of ['behind', 'diverged']) {
      const f = fixture();
      f.state.moduleRefs = { [folder]: `${'1'.repeat(40)}\trefs/heads/main\n${pin}\trefs/tags/retained-pin` };
      f.state.compareStatus = { [folder]: status };
      const result = await f.run({ dryRun: true });
      assert.equal(result.ok, false);
      assert.match(result.findings.join('\n'), new RegExp(`${folder} pin 不在远端 main 历史中`));
      await assert.rejects(f.run(), /pin 不在远端 main 历史中/);
      assert.equal(tagMutations(f.calls).length, 0);
      assert.ok(f.calls.every(call => !(call[0] === 'exec' && (call[1] === 'ssh' || call[2] === 'workflow'))));
    }
  }
});

test('frontend remote missing branches and inaccessible history are rejected', async () => {
  const f = fixture();
  f.state.moduleRefs = { nuwax: `${source.frontend}\trefs/tags/old-only`, 'nuwax-dist': `${'2'.repeat(40)}\trefs/heads/main` };
  f.state.compareFailure = ['nuwax-dist'];
  const result = await f.run({ dryRun: true });
  assert.equal(result.ok, false);
  assert.match(result.findings.join('\n'), /nuwax 声明分支 main 远端无法获取/);
  assert.match(result.findings.join('\n'), /nuwax-dist pin 远端无法获取/);
});

test('historical tag preflight uses target gitmodules URL and consumption branch independently of tools', async () => {
  const f = fixture();
  const target = '9'.repeat(40), tip = '1'.repeat(40);
  f.state.remoteTag = target;
  f.state.moduleBranches = { [target]: { nuwax: 'historical-frontend' }, [source.client]: { nuwax: 'new-frontend' } };
  f.state.moduleUrls = { [target]: { nuwax: 'https://github.com/example/old-frontend.git' } };
  f.state.moduleRefs = { 'old-frontend': `${tip}\trefs/heads/historical-frontend` };
  const result = await f.run({ tag: f.identity.tag, dryRun: true });
  assert.equal(result.ok, true, result.findings.join('\n'));
  assert.equal(result.source.client, target);
  assert.equal(result.source.frontend, source.frontend);
  const configReads = f.calls.filter(call => call[0] === 'git' && call[1] === 'config');
  assert.equal(configReads.length, 4);  // nuwax + nuwax-dist 各读 url/branch；壳已并入本仓无需读取
  assert.ok(configReads.every(call => call[2] === '--blob' && call[3] === `${target}:.gitmodules`));
  assert.ok(f.calls.some(call => call[0] === 'gh' && call[2] === `repos/example/old-frontend/compare/${source.frontend}...${tip}`));
});

test('historical frontend permission retains local HEAD and tracked-edit checks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nuwax-release-local-pin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'nuwax'));
  fs.writeFileSync(path.join(root, 'nuwax/.git'), 'fixture gitdir');
  fs.writeFileSync(path.join(root, 'nuwax/app.js'), 'uncommitted source');
  const f = fixture({ root });
  f.state.moduleRefs = { nuwax: `${'1'.repeat(40)}\trefs/heads/main` };
  f.state.localHeads = { nuwax: '2'.repeat(40) };
  let result = await f.run({ dryRun: true });
  assert.equal(result.ok, false);
  assert.match(result.findings.join('\n'), /nuwax 当前 HEAD 与发布 pin 不同/);
  f.state.localHeads.nuwax = source.frontend;
  f.state.localDirty = { nuwax: 'app.js' };
  result = await f.run({ dryRun: true });
  assert.equal(result.ok, false);
  assert.match(result.findings.join('\n'), /nuwax 受跟踪文件未提交：app.js/);
  assert.equal(fs.readFileSync(path.join(root, 'nuwax/app.js'), 'utf8'), 'uncommitted source');
});

test('same-name remote tag with another SHA is immutable', async () => {
  const f = fixture(); f.state.remoteTag = source.shell;
  await assert.rejects(f.run(), /禁止改 tag/);
  assert.equal(f.calls.some(([type, cmd]) => type === 'git' && ['push', 'tag'].includes(cmd)), false);
});

const tagRef = (tag) => `${source.shell}\trefs/tags/${tag}`;
const tagMutations = (calls) => calls.filter(([type, command]) => type === 'git' && ['tag', 'push'].includes(command));

test('new releases cannot reuse the other channel numeric version', async () => {
  for (const channel of ['stable', 'beta']) {
    const f = fixture({ channel }); f.state.remoteTag = null;
    f.state.releaseTags = tagRef(`${channel === 'stable' ? 'prerelease' : 'electron'}-v1.2.3`);
    await assert.rejects(f.run(), /占用/);
    assert.deepEqual(tagMutations(f.calls), []);
  }
});

test('new releases allow consecutive stable and beta versions', async () => {
  for (const channel of ['stable', 'beta']) {
    const f = fixture({ channel }); f.state.remoteTag = null;
    f.state.releaseTags = tagRef(channel === 'stable' ? 'v1.2.2' : 'v1.2.2-beta.1');
    assert.equal((await f.run()).version, f.identity.version);
  }
});

test('new version must increase numerically within its version line', async () => {
  const f = fixture(); f.state.remoteTag = null;
  f.state.releaseTags = tagRef('prerelease-v1.2.10');
  const result = await f.run({ dryRun: true });
  assert.equal(result.ok, false);
  assert.match(result.findings.join('\n'), /大于已占用/);
  assert.deepEqual(tagMutations(f.calls), []);
});

test('new releases accept annotated history and ignore unrelated old version lines', async () => {
  for (const channel of ['stable', 'beta']) {
    const f = fixture({ channel }); f.state.remoteTag = null;
    const previous = `${channel === 'stable' ? 'prerelease' : 'electron'}-v1.2.2`;
    f.state.releaseTags = [tagRef(previous), `${source.frontend}\trefs/tags/${previous}^{}`, tagRef('prerelease-v8.0.1')].join('\n');
    const result = await f.run();
    assert.equal(result.version, f.identity.version);
    assert.equal(f.state.sequenceReads, 2);
  }
});

test('same-tag same-SHA resume remains valid after legacy duplicate versions and newer releases', async () => {
  const f = fixture();
  f.state.releaseTags = [tagRef('v1.2.3-beta.1'), tagRef('electron-v1.2.10')].join('\n');
  const result = await f.run();
  assert.equal(result.version, '1.2.3');
  assert.deepEqual(tagMutations(f.calls), []);
});

test('historical release resume cannot downgrade either channel pointer', async () => {
  for (const channel of ['stable', 'beta']) {
    const f = fixture({ channel });
    f.state.releaseTags = tagRef(`${channel === 'stable' ? 'electron' : 'prerelease'}-v1.2.10`);
    const pointer = JSON.parse(f.data.get('latest.json').toString());
    pointer.version = '1.2.10';
    f.data.set('latest.json', Buffer.from(JSON.stringify(pointer)));
    await assert.rejects(f.run(), /禁止.*降级/);
    assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
    assert.equal(JSON.parse(f.data.get('latest.json').toString()).version, '1.2.10');
  }
});

test('historical signing can resume without downgrading a newer channel pointer', async () => {
  const f = fixture();
  const pointer = JSON.parse(f.data.get('latest.json').toString());
  pointer.version = '1.2.10';
  f.data.set('latest.json', Buffer.from(JSON.stringify(pointer)));
  const result = await f.run({ stage: 'sign' });
  assert.equal(result.stage, 'sign');
  assert.equal(JSON.parse(f.data.get('latest.json').toString()).version, '1.2.10');
});

test('a newer pointer in either mirror prevents an old sync even if the other mirror is current', async () => {
  const f = fixture();
  const current = f.data.get('latest.json');
  const newer = JSON.parse(current.toString()); newer.version = '1.2.10';
  f.adapters.fetchBytes = async (url) => url.startsWith(settings.ossBase) ? Buffer.from(JSON.stringify(newer)) : current;
  await assert.rejects(f.run({ stage: 'sync' }), /禁止.*降级/);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
});

test('new release rechecks remote history before creating or pushing its tag', async () => {
  const f = fixture(); f.state.remoteTag = null;
  f.state.releaseTags = tagRef('prerelease-v1.2.2');
  f.state.tagsBeforePush = tagRef('electron-v1.2.4');
  await assert.rejects(f.run(), /大于已占用/);
  assert.deepEqual(tagMutations(f.calls), []);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && (command === 'ssh' || first === 'workflow')), false);
});

test('run discovery polls the eventual tag/SHA event instead of selecting another build', async () => {
  const f = fixture(); f.state.race = 2;
  const result = await f.run();
  assert.equal(result.tag, f.identity.tag);
  assert.equal(f.calls.filter(([type]) => type === 'sleep').length, 2);
});

test('completed remote release resumes without tag, signing or workflow dispatch', async () => {
  const f = fixture();
  const result = await f.run();
  assert.equal(result.version, '1.2.3');
  assert.equal(result.assetsVerified, f.data.size);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && (command === 'ssh' || first === 'workflow')), false);
});

test('stable defaults to signing, then publishes only after explicit acceptance sync', async () => {
  const f = fixture({ signed: false, publicRelease: false });
  const result = await f.run();
  assert.equal(result.version, '1.2.3');
  const ssh = f.calls.find(([type, command]) => type === 'exec' && command === 'ssh');
  assert.doesNotMatch(ssh.at(-1), /worktree|submodule|sync-overlay|npm run|git -/);
  assert.match(ssh.at(-1), /SIGN_RELEASE_REPO/);
  assert.match(ssh.at(-1), /aaaaaaaaaaaa/);
  assert.match(ssh.at(-1), /SIGN_SKIP_BLOCKMAP=true/);
  assert.equal(result.stage, 'sign');
  assert.equal(f.calls.filter(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow').length, 0);
  assert.equal(f.view().draft, true);
  const published = await f.run({ stage: 'sync' });
  assert.equal(published.assetsVerified, f.data.size);
  assert.equal(f.calls.filter(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow').length, 1);
});

test('signing resume embeds the manifest unsigned SHA256 for --skip-download', async () => {
  const f = fixture({ signed: false, publicRelease: false });
  await f.run();
  const ssh = f.calls.find(([type, command]) => type === 'exec' && command === 'ssh');
  assert.match(ssh.at(-1), /sha256sum "\$unsigned"/);
  assert.ok(ssh.at(-1).includes(digest(Buffer.from('Nuwax-Setup-1.2.3-unsigned.exe'))));
  assert.match(ssh.at(-1), /--skip-download/);
});

test('signing tools use committed automation pin independently of historical target source', async () => {
  const calls = [];
  const tools = { git: async (args, directory) => {
    calls.push({ args, directory });
    return args[0] === 'rev-parse' ? source.shell : '# committed tool';
  } };
  const bundle = await committedSigningTools(tools, '/automation', source.dist);
  assert.equal(bundle.pin, source.shell);
  assert.deepEqual(calls[0].args, ['rev-parse', `${source.dist}:nuwa-electron-shell`]);
  // 壳已并入本仓：签名工具直接从自动化提交的 nuwa-electron-shell/ 目录读取
  assert.ok(calls.slice(1).every(call => call.directory === '/automation' && call.args[1].startsWith(`${source.dist}:nuwa-electron-shell/`)));
  assert.throws(() => remoteScript({ tag: 'v1.2.3', sha: source.client, version: '1.2.3' }, settings, bundle), /清单 SHA256/);
});

test('command runner streams tool payload through stdin without putting it in argv', () => {
  const payload = 'a'.repeat(60000) + '\n';
  const result = run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { capture: true, input: payload });
  assert.equal(result.stdout, payload);
});

test('standalone signing deploys tools, verifies cached/downloaded bytes, and retains retry artifacts', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nuwax-sign-standalone-'));
  try {
    const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
    const log = path.join(directory, 'calls');
    const downloaded = path.join(directory, 'downloaded.exe');
    fs.writeFileSync(downloaded, 'expected CI unsigned bytes');
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FIXTURE_LOG"
dir=""; pattern=""
while [ "$#" -gt 0 ]; do
  case "$1" in --dir) dir="$2"; shift;; --pattern) pattern="$2"; shift;; esac
  shift
done
cp "$FIXTURE_DOWNLOAD" "$dir/$pattern"
`, { mode: 0o755 });
    const signer = `#!/bin/bash
set -euo pipefail
test -f "$(dirname "$0")/sign-win.js"
printf 'sign %s %s %s\\n' "$SIGN_RELEASE_TAG" "$1" "$2" >> "$FIXTURE_LOG"
cp "$SIGN_WORK_DIR/unsigned/Nuwax-Setup-$1-unsigned.exe" "$SIGN_WORK_DIR/signed.exe"
exit "\${FIXTURE_SIGN_STATUS:-0}"
`;
    const state = { tag: 'v1.2.3', sha: source.client, version: '1.2.3' };
    const script = remoteScript(state, { ...settings, signGhPath: bin, windowsSignDir: directory }, {
      unsignedSha256: digest(fs.readFileSync(downloaded)), inputSha256: 'e'.repeat(64), pin: source.shell,
      files: { ...signingToolFiles, 'sign-release-win-v2.sh': signer },
    });
    const execute = (env = {}) => spawnSync('bash', ['-s'], { input: script, encoding: 'utf8', env: { ...process.env, FIXTURE_LOG: log, FIXTURE_DOWNLOAD: downloaded, ...env } });
    const cache = path.join(directory, 'v1.2.3-aaaaaaaaaaaa');
    const first = execute(); assert.equal(first.status, 0, first.stderr);
    assert.equal(fs.readFileSync(log, 'utf8').split('release download').length - 1, 1);
    const retry = execute({ FIXTURE_SIGN_STATUS: '1' }); assert.equal(retry.status, 1);
    assert.equal(fs.readFileSync(log, 'utf8').split('release download').length - 1, 1, 'verified cache skips download');
    assert.ok(fs.existsSync(path.join(cache, 'signed.exe')));
    assert.ok(fs.readdirSync(cache).every(name => !name.startsWith('.tools-') && name !== '.sign-lock'));
    fs.writeFileSync(path.join(cache, 'unsigned', 'Nuwax-Setup-1.2.3-unsigned.exe'), 'bad cache');
    fs.writeFileSync(downloaded, 'wrong downloaded bytes');
    const bad = execute(); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /SHA256/);
    assert.equal(fs.readFileSync(log, 'utf8').split('sign v1.2.3').length - 1, 2, 'bad download never reaches signing');
    assert.doesNotMatch(script, /worktree|submodule|sync-overlay|npm run|git -/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('--stage sign signs without dispatching sync, and is a no-op when already signed', async () => {
  const f = fixture({ signed: false, publicRelease: false });
  const result = await f.run({ stage: 'sign' });
  assert.equal(result.stage, 'sign');
  assert.equal(f.calls.some(([type, command]) => type === 'exec' && command === 'ssh'), true);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
  const done = fixture();
  const resumed = await done.run({ stage: 'sign' });
  assert.equal(resumed.stage, 'sign');
  assert.equal(done.calls.some(([type, command]) => type === 'exec' && command === 'ssh'), false);
});
test('stable signs as soon as its successful Windows job has uploaded the Windows assets', async () => {
  const f = fixture({ signed: false, publicRelease: false });
  f.state.builds[0].status = 'in_progress';
  f.state.buildResult = { status: 'in_progress', jobs: [
    { name: 'Build Electron (windows-latest x64)', status: 'completed', conclusion: 'success' },
    { name: 'Build Electron (macos-26-intel x64)', status: 'in_progress' },
  ] };
  f.data.delete('build-manifest-macos-x64.json');
  const result = await f.run();
  assert.equal(result.stage, 'sign');
  assert.ok(f.calls.some(call => call[0] === 'exec' && call[1] === 'ssh'));
  await assert.rejects(f.run({ stage: 'sync' }), /等待超时/);
  assert.ok(!f.calls.some(call => call[0] === 'exec' && call[1] === 'gh' && call[2] === 'workflow'));
});

test('--stage sync refuses an unsigned stable release and dispatches for a signed one', async () => {
  const unsigned = fixture({ signed: false, publicRelease: false });
  await assert.rejects(unsigned.run({ stage: 'sync' }), /--stage sign/);
  assert.equal(unsigned.calls.some(([type, command, first]) => type === 'exec' && (command === 'ssh' || first === 'workflow')), false);
  const signed = fixture({ publicRelease: false });
  const result = await signed.run({ stage: 'sync' });
  assert.equal(result.version, '1.2.3');
  assert.equal(signed.calls.some(([type, command]) => type === 'exec' && command === 'ssh'), false);
  assert.equal(signed.calls.filter(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow').length, 1);
});

test('an outer EXE alone cannot satisfy a new CI inner-signing release', async () => {
  const f = fixture(); f.data.delete('windows-signing-verification.json');
  await assert.rejects(f.run({ stage: 'sync' }), /缺少签名资产/);
  assert.ok(!f.calls.some(call => call[0] === 'exec' && call[1] === 'ssh'));
  assert.throws(() => remoteScript({ tag: 'v1.2.3', sha: source.client, version: '1.2.3' }, settings,
    { pin: source.shell, unsignedSha256: 'f'.repeat(64), files: signingToolFiles }), /清单 SHA256/);
});

test('--stage sign is refused for beta releases', async () => {
  const f = fixture({ channel: 'beta' });
  await assert.rejects(f.run({ stage: 'sign' }), /仅适用 stable/);
});

test('SimplySign failure is actionable and leaves remote release resumable', async () => {
  const f = fixture({ signed: false, publicRelease: false }); f.state.signFailure = true;
  await assert.rejects(f.run(), /SimplySign 手机认证.*重跑同 tag\/SHA 可续接/);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
});

test('a pushed tag is checked against actual remote SHA', async () => {
  const f = fixture(); f.state.remoteTag = null;
  await f.run();
  assert.equal(f.state.remoteTag, source.client);
  assert.equal(f.calls.filter(([type, command]) => type === 'git' && command === 'push').length, 1);
});

test('failed build never enters signing or sync', async () => {
  const f = fixture({ publicRelease: false }); f.state.builds[0].conclusion = 'failure';
  await assert.rejects(f.run(), /workflow 10 未成功/);
  assert.equal(f.calls.some(([type, command]) => type === 'exec' && command === 'ssh'), false);
});

test('beta reuses successful automatic publishing and never signs', async () => {
  const f = fixture({ channel: 'beta' }); f.state.syncRuns = [];
  const result = await f.run();
  assert.equal(result.tag, 'v1.2.3-beta.1');
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && (command === 'ssh' || first === 'workflow')), false);
});

test('beta sync recovery requires five platform pairs across current and historical Mac runner labels', async () => {
  for (const intel of ['macos-26-intel x64', 'macos-15-intel x64', 'macos-latest x64']) {
    const f = fixture({ channel: 'beta', publicRelease: false });
    f.state.builds[0].conclusion = 'failure';
    f.state.buildResult = { jobs: ['macos-latest arm64', intel, 'windows-latest x64', 'ubuntu-24.04 x64', 'ubuntu-24.04-arm arm64']
      .map((suffix) => ({ name: `Build Electron (${suffix})`, status: 'completed', conclusion: 'success' })) };
    const result = await f.run();
    assert.equal(result.tag, f.identity.tag);
    assert.equal(f.calls.some(([type, cmd]) => type === 'exec' && cmd === 'ssh'), false);
    assert.equal(f.calls.filter(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow').length, 1);
  }
});

test('a failed beta platform does not publish existing assets', async () => {
  const f = fixture({ channel: 'beta', publicRelease: false });
  f.state.builds[0].conclusion = 'failure';
  f.state.buildResult = { jobs: [] };
  await assert.rejects(f.run(), /五平台构建未全部成功/);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
});

test('an extra passing Mac job cannot compensate for a failed Windows build during beta recovery', async () => {
  const f = fixture({ channel: 'beta', publicRelease: false });
  f.state.builds[0].conclusion = 'failure';
  f.state.buildResult = { jobs: ['macos-latest arm64', 'macos-26-intel x64', 'ubuntu-24.04 x64', 'ubuntu-24.04-arm arm64', 'macos-15-intel x64']
    .map(suffix => ({ name: `Build Electron (${suffix})`, status: 'completed', conclusion: 'success' })) };
  f.state.buildResult.jobs.push({ name: 'Build Electron (windows-latest x64)', status: 'completed', conclusion: 'failure' });
  await assert.rejects(f.run(), /五平台构建未全部成功/);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
});

test('an in-flight sync is monitored without another dispatch', async () => {
  const f = fixture({ publicRelease: false });
  f.state.syncRuns = [{ databaseId: 20, headBranch: 'release-fixture', headSha: source.client,
    event: 'workflow_dispatch', displayTitle: `Sync stable ${f.identity.tag}`, status: 'in_progress', conclusion: null }];
  await f.run();
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
});

test('a moved branch between preflight and sync dispatch is refused', async () => {
  const f = fixture({ publicRelease: false });
  const readAsset = f.adapters.assetJson;
  f.adapters.assetJson = async (...args) => { f.state.remoteHead = source.shell; return readAsset(...args); };
  await assert.rejects(f.run(), /已被推进/);
  assert.equal(f.calls.some(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow'), false);
});

test('a public stable Release does not bypass the signature verification workflow', async () => {
  const f = fixture(); f.state.syncRuns = [];
  await f.run();
  assert.equal(f.calls.filter(([type, command, first]) => type === 'exec' && command === 'gh' && first === 'workflow').length, 1);
});

test('manifest source must agree on all five platforms', () => {
  const f = fixture();
  f.manifests['linux-arm64'].source = { ...f.manifests['linux-arm64'].source, frontend: source.shell };
  assert.throws(() => verifyManifests(f.manifests, f.view().assets, f.identity, source), /frontend 来源/);
});

test('stable requires identical pinned frontend bytes; beta permits platform-local builds', () => {
  const f = fixture();
  f.manifests['linux-arm64'].frontend = { ...f.manifests['linux-arm64'].frontend, distSha256: '1'.repeat(64) };
  assert.throws(() => verifyManifests(f.manifests, f.view().assets, f.identity, source), /stable 五平台前端产物 SHA256 不一致/);
  const beta = fixture({ channel: 'beta' });
  beta.manifests['linux-arm64'].frontend = { ...beta.manifests['linux-arm64'].frontend, distSha256: '1'.repeat(64) };
  assert.doesNotThrow(() => verifyManifests(beta.manifests, beta.view().assets, beta.identity, source));
});

test('mirror verification compares actual SHA256 and rejects same-size replacement', async () => {
  const f = fixture(); f.state.corruptMirror = true;
  await assert.rejects(verifyMirrors(f.adapters, settings, f.identity, f.view(), source), /S3 资产 SHA256 不一致/);
});

test('mirror verification requires a public Release and committed source identity', async () => {
  const f = fixture();
  await assert.rejects(verifyMirrors(f.adapters, settings, f.identity, { ...f.view(), draft: true }, source), /尚未公开/);
  await assert.rejects(verifyMirrors(f.adapters, settings, f.identity, f.view(), { ...source, frontend: source.shell }), /来源清单/);
});


test('channel conflicts fail before external reads or mutations', async () => {
  const f = fixture();
  await assert.rejects(f.run({ version: '1.2.3-beta.1' }), /冲突/);
  assert.deepEqual(f.calls, []);
  assert.equal(releaseIdentity(undefined, '1.2.3-beta.10').channel, 'beta');
  assert.equal(releaseIdentity(undefined, undefined, 'prerelease-v1.2.3').resumeOnly, true);
  assert.throws(() => releaseIdentity('stable', undefined, 'v1.2.3-beta.1'), /冲突/);
});

test('--tag resumes the historical source using current automation without moving the tag', async () => {
  const f = fixture();
  const git = f.adapters.git;
  f.adapters.git = async (args, directory) => args[0] === 'rev-parse' && args[1] === 'HEAD' ? source.dist : git(args, directory);
  f.state.remoteHead = source.dist;
  f.state.syncRuns = [];
  const result = await f.run({ tag: f.identity.tag, stage: 'sync' });
  assert.equal(result.source.client, source.client);
  assert.equal(f.state.syncRuns[0].headSha, source.dist);
  assert.deepEqual(tagMutations(f.calls), []);
});

// Dev reuses the verified prerelease pipeline but has its own immutable asset path and subscription.
test('Dev release resumes through its own pointer without signing or switching to Beta', async () => {
  const f = fixture({ channel: 'dev' });
  const requested = [], fetch = f.adapters.fetchBytes;
  f.adapters.fetchBytes = async url => { requested.push(url); return fetch(url); };
  const result = await f.run();
  assert.equal(result.tag, 'v1.2.3-alpha.1');
  assert.ok(requested.some(url => url.includes('/dev/latest.json')));
  assert.ok(!requested.some(url => url.includes('/beta/latest.json')));
  assert.ok(!f.calls.some(call => call[0] === 'signingTools'));
});
