import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import config from '../client.config.mjs';
import { configureSystemAppName } from './client/system-app-name.mjs';
import { prepareReleaseSystemName, verifyMacSystemName } from './prepare-release-system-name.mjs';

const strings = path.resolve(import.meta.dirname, '../nuwa-electron-shell/crates/agent-electron-client/build/InfoPlist.strings');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuwax-system-name-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function builder(t) {
  const require = createRequire(import.meta.url);
  const client = path.resolve(import.meta.dirname, '../nuwa-electron-shell/crates/agent-electron-client');
  let file;
  try { file = require.resolve('electron-builder/package.json', { paths: [client] }); }
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; t.skip('Builder dependencies unavailable'); return; }
  const result = createRequire(file);
  result('app-builder-lib');
  return result;
}
function branded(platform) {
  return configureSystemAppName({ appId: config.product.appId, extraMetadata: { name: 'nuwax' },
    electronLanguages: ['en', 'en-US', 'zh_CN', 'zh-CN', 'zh_TW', 'zh-TW'],
    linux: { desktop: { entry: { Name: 'Nuwax' }, Categories: 'Utility;' } } }, { platform, macStringsFile: strings });
}

test('system names are repeatable and preserve executable, cache and installer identities', async t => {
  const require = builder(t);
  const { AppInfo } = require ? require('app-builder-lib/out/appInfo.js') : {};
  const validate = require?.('app-builder-lib/out/util/config/config.js').validateConfiguration;
  for (const platform of ['darwin', 'win32', 'linux']) {
    const build = branded(platform);
    assert.deepEqual(configureSystemAppName(build, { platform, macStringsFile: strings }), build);
    assert.equal(build.nsis.shortcutName, '女娲Nuwax');
    assert.equal(build.msi.shortcutName, '女娲Nuwax');
    assert.equal(build.linux.desktop.Name, 'Nuwax');
    assert.equal(build.linux.desktop['Name[zh_CN]'], '女娲伙伴');
    assert.equal(build.linux.desktop['Name[zh_TW]'], '女媧夥伴');
    assert.equal(build.linux.desktop.entry, undefined);
    if (platform === 'darwin') {
      const destinations = new Set(build.mac.extraResources.map(resource => resource.to));
      for (const locale of build.electronLanguages) {
        assert.ok(destinations.has(`${locale}.lproj/InfoPlist.strings`), `Missing name for Electron locale ${locale}`);
      }
    }
    if (validate) {
      await validate(build, { isEnabled: false });
      const info = new AppInfo({ config: build, metadata: { name: 'nuwax', version: '3.0.17', productName: 'Nuwax' } });
      assert.equal(info.productFilename, 'Nuwax');
      assert.equal(info.updaterCacheDirName, 'nuwax-updater');
    }
    const dir = fixture(t);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ build }));
    prepareReleaseSystemName(dir, { platform });
    const first = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
    prepareReleaseSystemName(dir, { platform });
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), first);
  }
});

test('locked builder emits the real Linux launcher label and both Windows installer shortcut labels', async t => {
  const require = builder(t);
  if (!require) return;
  const { LinuxTargetHelper } = require('app-builder-lib/out/targets/LinuxTargetHelper.js');
  const { getEffectiveOptions } = require('app-builder-lib/out/options/CommonWindowsInstallerConfiguration.js');
  const linux = branded('linux');
  const packager = { appInfo: { productName: 'Nuwax', sanitizedProductName: 'Nuwax' }, executableName: 'nuwax',
    config: linux, platformSpecificBuildOptions: linux.linux, fileAssociations: [] };
  const desktop = await LinuxTargetHelper.prototype.computeDesktopEntry.call({ packager, getDescription: () => '' }, linux.linux);
  assert.match(desktop, /^Name=Nuwax$/m);
  assert.match(desktop, /^Name\[zh\]=女娲伙伴$/m);
  assert.match(desktop, /^Name\[zh_CN\]=女娲伙伴$/m);
  assert.match(desktop, /^Name\[zh_TW\]=女媧夥伴$/m);
  assert.match(desktop, /^StartupWMClass=Nuwax$/m);
  assert.doesNotMatch(desktop, /^entry=/m);
  const win = branded('win32');
  for (const type of ['nsis', 'msi']) {
    const options = getEffectiveOptions(win[type], { appInfo: { sanitizedProductName: 'Nuwax' }, expandMacro: value => value });
    assert.equal(options.shortcutName, '女娲Nuwax');
    assert.equal(options.isCreateStartMenuShortcut, true);
  }
});

test('locked NSIS builder uses the branded uninstall entry without renaming the product', async t => {
  const require = builder(t);
  if (!require) return;
  const { NsisTarget } = require('app-builder-lib/out/targets/nsis/NsisTarget.js');
  const { expandMacro } = require('app-builder-lib/out/util/macroExpander.js');
  const build = branded('win32');
  for (const version of ['3.0.17', '3.0.18-beta.1']) {
    const appInfo = { productName: build.productName, sanitizedProductName: build.productName, version };
    const packager = { appInfo, info: { cancellationToken: { cancelled: false } },
      getResource: async () => null,
      expandMacro: (value, arch, extra, sanitized) => expandMacro(value, arch, appInfo, extra, sanitized) };
    const defines = {};
    await NsisTarget.prototype.configureDefines.call({ packager, options: build.nsis }, false, defines);
    assert.equal(defines.UNINSTALL_DISPLAY_NAME, `女娲Nuwax ${version}`);
    assert.equal(defines.SHORTCUT_NAME, '女娲Nuwax');
    assert.equal(appInfo.productName, 'Nuwax');
  }
});

test('macOS resolves the real Finder and bundle names through native localization', { skip: process.platform !== 'darwin' }, async t => {
  const dir = fixture(t);
  const app = path.join(dir, 'Nuwax.app');
  const writePlist = (bundle, fields) => {
    const contents = path.join(bundle, 'Contents');
    fs.mkdirSync(contents, { recursive: true });
    const plist = path.join(contents, 'Info.plist');
    const info = { CFBundleIdentifier: 'com.nuwax.name-check', CFBundlePackageType: 'APPL', CFBundleDevelopmentRegion: 'en', ...fields };
    fs.writeFileSync(plist, JSON.stringify(info));
    execFileSync('plutil', ['-convert', 'xml1', plist]);
  };
  const source = `ObjC.import('Foundation');function run(args){const b=$.NSBundle.bundleWithPath(args[0]);return JSON.stringify({fileName:ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(args[0])),bundleName:ObjC.unwrap(b.objectForInfoDictionaryKey('CFBundleName')),displayName:ObjC.unwrap(b.objectForInfoDictionaryKey('CFBundleDisplayName'))});}`;
  const resolve = (bundle, languages) => JSON.parse(execFileSync('osascript', ['-l', 'JavaScript', '-e', source, bundle,
    ...(languages ? ['-AppleLanguages', languages] : [])], { encoding: 'utf8', timeout: 15000 }));
  writePlist(app, { CFBundleName: 'Nuwax', CFBundleDisplayName: '女娲Nuwax' });
  assert.equal(resolve(app).fileName, 'Nuwax', 'Reproduce the previous raw-plist-only fix');
  await assert.rejects(verifyMacSystemName(app), /Incorrect native macOS/);
  const build = branded('darwin');
  // Electron creates these empty locale directories. Finder selects zh_CN or
  // zh_TW before zh-Hans/zh-Hant, unlike NSBundle's fallback for individual keys.
  const incomplete = path.join(dir, 'incomplete/Nuwax.app');
  writePlist(incomplete, build.mac.extendInfo);
  for (const locale of ['Base', 'en', 'zh-Hans', 'zh-Hant', 'zh_CN', 'zh_TW']) {
    const resource = path.join(incomplete, 'Contents/Resources', `${locale}.lproj`);
    fs.mkdirSync(resource, { recursive: true });
    if (!['zh_CN', 'zh_TW'].includes(locale)) fs.copyFileSync(locale === 'zh-Hans' ? strings.replace('.strings', '.zh-Hans.strings') : locale === 'zh-Hant' ? strings.replace('.strings', '.zh-Hant.strings') : strings, path.join(resource, 'InfoPlist.strings'));
  }
  assert.equal(resolve(incomplete, '(en-US)').fileName, 'Nuwax');
  assert.equal(resolve(incomplete, '(zh-Hans-CN,en-CN,zh-Hant-HK)').fileName, 'Nuwax');
  assert.equal(resolve(incomplete, '(zh-Hant-TW,en-US)').fileName, 'Nuwax');
  await assert.rejects(verifyMacSystemName(incomplete), /Incorrect native macOS/);
  // Resolve a fresh replacement bundle; macOS caches names of existing paths.
  const replacement = path.join(dir, 'replacement/Nuwax.app');
  const contents = path.join(replacement, 'Contents');
  writePlist(replacement, build.mac.extendInfo);
  for (const locale of build.electronLanguages) {
    fs.mkdirSync(path.join(contents, 'Resources', `${locale}.lproj`), { recursive: true });
  }
  for (const resource of build.mac.extraResources) {
    const to = path.join(contents, 'Resources', resource.to);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(resource.from, to);
  }
  await verifyMacSystemName(replacement);
  assert.equal(resolve(replacement, '(en-US)').fileName, 'Nuwax');
  assert.equal(resolve(replacement, '(zh-Hans-CN)').fileName, '女娲伙伴');
  assert.equal(resolve(replacement, '(zh-Hant-TW)').fileName, '女媧夥伴');
  assert.equal(resolve(replacement, '(zh-Hans-SG)').fileName, '女娲伙伴');
  assert.equal(resolve(replacement, '(zh-Hant-MO)').fileName, '女媧夥伴');
});
