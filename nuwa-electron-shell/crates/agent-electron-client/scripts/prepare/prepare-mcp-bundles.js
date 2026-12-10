#!/usr/bin/env node
'use strict';

/**
 * 准备随包的三个 MCP npm 包（chrome-devtools / openui / ask-question）。
 *
 * 内网机器上 npx 无法从 registry 安装，MCP 包改为随安装包内置，运行时按
 * resources/mcp/manifest.json 里的入口启动（见 specs/intranet-offline-runtime-bundles.md §4.1）。
 *
 * 产物 resources/mcp/：
 *   ├── manifest.json          schema 1；每包 version、entry（相对本目录、正斜杠）、launchEnv
 *   ├── package.json / package-lock.json
 *   └── node_modules/           三个包及其生产依赖（纯 JS）
 *
 * 构建期校验：每个包能按 npx 的规则确定唯一入口、入口文件存在、且每个入口在
 * 限时内完成一次 MCP initialize 握手。
 */

const fs = require('fs');
const path = require('path');
const {
  readJson,
  stageNpmBundle,
  resolveNpxBinEntry,
  readInstalledPackageVersion,
  mcpInitializeHandshake,
  writeLicenseText,
} = require('./npm-bundle-utils');
const { getProjectRoot } = require('../utils/project-paths');

const BUNDLE_NAME = 'mcp';
const HANDSHAKE_TIMEOUT_MS = 15000;

const projectRoot = getProjectRoot();
const bundlesDir = path.join(projectRoot, 'scripts', 'bundles');
const resourcesDir = path.join(projectRoot, 'resources');
const repoRoot = path.resolve(projectRoot, '..', '..', '..');
const licenseDir = path.join(repoRoot, 'third-party', 'licenses');

/** resources/mcp/node_modules/<name>/（name 可带 scope）。 */
function installedPackageDir(targetDir, name) {
  return path.join(targetDir, 'node_modules', ...name.split('/'));
}

/** manifest.json 里的 entry：相对 resources/mcp/，用正斜杠；bin 目标值可能带 `./` 前缀，归一化掉。 */
function entryRelativePath(name, target) {
  const normalized = path.posix.normalize(String(target).replace(/\\/g, '/'));
  return ['node_modules', ...name.split('/'), normalized].join('/');
}

/**
 * 组装 manifest.json 内容。依赖来自 scripts/bundles/mcp/package.json 的
 * dependencies（键顺序即 packages 键顺序）；版本读已安装的包；入口由
 * resolveEntry 给出；有 launchEnv 的包带上 env，没有的不带该字段。
 * @param {object} args
 * @param {object} args.bundlePackageJson scripts/bundles/mcp/package.json
 * @param {object} args.bundleJson scripts/bundles/mcp/bundle.json
 * @param {(name: string) => string} args.readInstalledVersion 返回已装版本
 * @param {(name: string) => { binName: string, target: string }} args.resolveEntry 返回入口（含存在性校验）
 * @returns {{ schema: 1, packages: Record<string, { version: string, entry: string, env?: Record<string, string> }> }}
 */
function buildManifest({ bundlePackageJson, bundleJson, resolveEntry, readInstalledVersion }) {
  const packages = {};
  for (const name of Object.keys(bundlePackageJson.dependencies ?? {})) {
    const version = readInstalledVersion(name);
    const { target } = resolveEntry(name);
    const info = { version, entry: entryRelativePath(name, target) };
    const env = bundleJson && bundleJson.launchEnv ? bundleJson.launchEnv[name] : undefined;
    if (env) info.env = env;
    packages[name] = info;
  }
  return { schema: 1, packages };
}

async function main() {
  const targetDir = await stageNpmBundle(BUNDLE_NAME, { bundlesDir, resourcesDir });

  const bundlePackageJson = readJson(path.join(bundlesDir, BUNDLE_NAME, 'package.json'));
  const bundleJson = readJson(path.join(bundlesDir, BUNDLE_NAME, 'bundle.json'));
  if (bundleJson.schema !== 1) {
    throw new Error(`Unsupported bundle.json schema: ${bundleJson.schema}`);
  }

  const resolveEntry = (name) => {
    const pkgDir = installedPackageDir(targetDir, name);
    const pkg = readJson(path.join(pkgDir, 'package.json'));
    const resolved = resolveNpxBinEntry(pkg);
    const entryFile = path.join(pkgDir, resolved.target);
    // 入口必须是普通文件：目录也能过 existsSync，但目录没法作为入口脚本执行
    if (!fs.existsSync(entryFile) || !fs.statSync(entryFile).isFile()) {
      throw new Error(`MCP entry script is missing or not a regular file: ${entryFile} (package ${name}, bin ${resolved.binName})`);
    }
    return resolved;
  };

  const manifest = buildManifest({
    bundlePackageJson,
    bundleJson,
    resolveEntry,
    readInstalledVersion: (name) => readInstalledPackageVersion(targetDir, name),
  });

  // 每个入口做一次 MCP initialize 握手：确认随包入口真的能作为 MCP 服务器启动
  for (const [name, info] of Object.entries(manifest.packages)) {
    const entry = path.join(targetDir, ...info.entry.split('/'));
    console.log(`[prepare-mcp-bundles] ${name}@${info.version} initialize handshake ...`);
    const serverInfo = await mcpInitializeHandshake({
      node: process.execPath,
      entry,
      env: info.env ?? {},
      timeoutMs: HANDSHAKE_TIMEOUT_MS,
    });
    console.log(`[prepare-mcp-bundles] ${name}@${info.version} handshake ok: ${JSON.stringify(serverInfo)}`);
  }

  fs.writeFileSync(
    path.join(targetDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  console.log(`[prepare-mcp-bundles] wrote manifest.json (${Object.keys(manifest.packages).length} packages)`);

  writeLicenseText({
    licenseDir,
    file: 'nuwax-mcp.txt',
    packages: Object.keys(manifest.packages).map((name) => installedPackageDir(targetDir, name)),
  });

  console.log(`[prepare-mcp-bundles] ✓ resources/${BUNDLE_NAME}/`);
}

if (require.main === module) main();

module.exports = { buildManifest };
