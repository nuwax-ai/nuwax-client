#!/usr/bin/env node
'use strict';

/**
 * 准备随包的 pnpm（内网机器上项目依赖安装用，见规格 §12）。
 *
 * 内网首启时 npm 装不了 pnpm，pnpm 随安装包内置；运行时把 node_modules/pnpm
 * 与 npm 生成的 .bin 垫片复制到用户数据目录，不再在线安装。
 *
 * 产物 resources/pnpm/：
 *   ├── package.json       version 字段 = pnpm 版本
 *   ├── package-lock.json
 *   ├── node_modules/pnpm/
 *   └── node_modules/.bin/  pnpm、pnpx 两个入口垫片（Windows 上各有 .cmd、.ps1；
 *                          垫片按自身位置定位目标，原样复制即可用，进包不过滤）
 */

const fs = require('fs');
const path = require('path');
const {
  stageNpmBundle,
  readInstalledPackageVersion,
  assertBundledVersion,
  writeLicenseText,
} = require('./npm-bundle-utils');
const { getProjectRoot } = require('../utils/project-paths');

const BUNDLE_NAME = 'pnpm';
const PACKAGE_NAME = 'pnpm';
const BIN_NAMES = ['pnpm', 'pnpx'];

// 与 services/system/dependencyChecker.ts 里 pnpm 依赖项的字面结构对应：
// 依赖声明改版式（换名、挪字段）时要同步改这里。
const INSTALL_VERSION_PATTERN = /\{\s*name:\s*"pnpm",[^}]*installVersion:\s*"([^"]+)"/;

const projectRoot = getProjectRoot();
const bundlesDir = path.join(projectRoot, 'scripts', 'bundles');
const resourcesDir = path.join(projectRoot, 'resources');
const repoRoot = path.resolve(projectRoot, '..', '..', '..');
const licenseDir = path.join(repoRoot, 'third-party', 'licenses');
const dependencyCheckerPath = path.join(
  projectRoot,
  'src',
  'main',
  'services',
  'system',
  'dependencyChecker.ts',
);

/**
 * 从 dependencyChecker.ts 源码读出 pnpm 的 installVersion。
 * 版本写死在运行时源码里，构建期校验随包版本与它一致（规格 §4.1 第 4 条），
 * 因此从这里而不是脚本常量取值。
 * @param {string} source dependencyChecker.ts 全文
 * @returns {string} installVersion（如 "10.30.3"）
 */
function readPnpmInstallVersion(source) {
  const match = INSTALL_VERSION_PATTERN.exec(String(source));
  if (!match) {
    throw new Error('Could not read the pnpm installVersion from the dependencyChecker.ts source');
  }
  return match[1];
}

async function main() {
  const checkerSource = fs.readFileSync(dependencyCheckerPath, 'utf8');
  const installVersion = readPnpmInstallVersion(checkerSource);
  console.log(`[prepare-pnpm] dependencyChecker.ts pnpm installVersion: ${installVersion}`);

  const targetDir = await stageNpmBundle(BUNDLE_NAME, {
    bundlesDir,
    resourcesDir,
    stampVersionFrom: PACKAGE_NAME,
  });

  const installed = readInstalledPackageVersion(targetDir, PACKAGE_NAME);
  assertBundledVersion(`pnpm (${PACKAGE_NAME})`, installed, installVersion);
  console.log(`[prepare-pnpm] bundled ${PACKAGE_NAME}@${installed} matches dependencyChecker.ts installVersion`);

  // .bin 垫片必须存在：类 Unix 是相对符号链接，Windows 是普通文件（pnpm、pnpm.cmd、pnpm.ps1…）
  const binDir = path.join(targetDir, 'node_modules', '.bin');
  const extension = process.platform === 'win32' ? '.cmd' : '';
  for (const binName of BIN_NAMES) {
    const shim = path.join(binDir, binName + extension);
    if (!fs.existsSync(shim)) {
      throw new Error(`Bundled pnpm bin shim is missing: ${shim}`);
    }
  }
  console.log(`[prepare-pnpm] bin shims present: ${BIN_NAMES.join(', ')}`);

  writeLicenseText({
    licenseDir,
    file: 'pnpm.txt',
    packages: [path.join(targetDir, 'node_modules', 'pnpm')],
  });

  console.log(`[prepare-pnpm] ✓ resources/${BUNDLE_NAME}/ (${installed})`);
}

if (require.main === module) main();

module.exports = { readPnpmInstallVersion };
