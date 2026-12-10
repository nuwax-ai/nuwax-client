#!/usr/bin/env node
'use strict';

/**
 * 准备随包的 @opencode-ai/plugin（nuwaxcode 引擎的插件依赖）。
 *
 * 内网机器没有可用的 npm registry，插件随安装包内置，运行时整目录复制到共享目录，
 * 不再在线 npm install（见 specs/intranet-offline-runtime-bundles.md §4.1）。
 *
 * 产物 resources/opencode-plugin/：
 *   ├── .version      引擎版本（= resources/nuwaxcode/.version，运行时校验一致性）
 *   ├── package.json   version 字段 = 插件版本
 *   ├── package-lock.json
 *   └── node_modules/  插件及其生产依赖（纯 JS，不装可选依赖）
 */

const fs = require('fs');
const path = require('path');
const {
  stageNpmBundle,
  readInstalledPackageVersion,
  readEngineVersion,
  assertBundledVersion,
  writeLicenseText,
} = require('./npm-bundle-utils');
const { getProjectRoot } = require('../utils/project-paths');

const BUNDLE_NAME = 'opencode-plugin';
const PLUGIN_PACKAGE = '@opencode-ai/plugin';

const projectRoot = getProjectRoot();
const bundlesDir = path.join(projectRoot, 'scripts', 'bundles');
const resourcesDir = path.join(projectRoot, 'resources');
// crate 根往上三级是仓库根：许可证全文写到 third-party/licenses/
const repoRoot = path.resolve(projectRoot, '..', '..', '..');
const licenseDir = path.join(repoRoot, 'third-party', 'licenses');

// @opencode-ai/plugin 的 npm 包不带许可证文本文件（tarball 只有 dist/ 和
// package.json），许可证全文改从 bundles/opencode-plugin/LICENSE vendored：
// 即 sst/opencode（@opencode-ai/* 的发布项目）tag v1.17.11 的 LICENSE，与
// third-party/licenses/nuwaxcode.txt 字节一致。升级插件版本时须同步核对
// 该文件与新版对应 tag 的 LICENSE 是否仍然一致。
const vendoredLicenseFile = path.join(bundlesDir, BUNDLE_NAME, 'LICENSE');
const vendoredLicenseText = fs.existsSync(vendoredLicenseFile)
  ? fs.readFileSync(vendoredLicenseFile, 'utf8')
  : null;

/**
 * 校验随包插件版本等于 nuwaxcode 引擎版本（resources/nuwaxcode/.version）。
 * 引擎升级而插件没跟上时构建直接失败，不允许出包（规格 §4.1 第 1 条）。
 * @param {string} targetDir resources/opencode-plugin/
 * @param {string} engineVersion 引擎版本
 * @returns {string} 已装插件版本
 */
function verifyBundledPlugin(targetDir, engineVersion) {
  const installed = readInstalledPackageVersion(targetDir, PLUGIN_PACKAGE);
  assertBundledVersion(`opencode plugin (${PLUGIN_PACKAGE})`, installed, engineVersion);
  return installed;
}

async function main() {
  const engineVersion = readEngineVersion(resourcesDir);
  console.log(`[prepare-opencode-plugin] engine version (resources/nuwaxcode/.version): ${engineVersion}`);

  const targetDir = await stageNpmBundle(BUNDLE_NAME, {
    bundlesDir,
    resourcesDir,
    stampVersionFrom: PLUGIN_PACKAGE,
  });

  const pluginVersion = verifyBundledPlugin(targetDir, engineVersion);
  console.log(`[prepare-opencode-plugin] bundled ${PLUGIN_PACKAGE}@${pluginVersion} matches engine version`);

  fs.writeFileSync(path.join(targetDir, '.version'), engineVersion, 'utf8');
  console.log(`[prepare-opencode-plugin] wrote .version: ${engineVersion}`);

  writeLicenseText({
    licenseDir,
    file: 'opencode-plugin.txt',
    packages: [path.join(targetDir, 'node_modules', '@opencode-ai', 'plugin')],
    fallbackLicenseText: vendoredLicenseText,
  });

  console.log(`[prepare-opencode-plugin] ✓ resources/${BUNDLE_NAME}/ (${pluginVersion})`);
}

if (require.main === module) main();

module.exports = { verifyBundledPlugin };
