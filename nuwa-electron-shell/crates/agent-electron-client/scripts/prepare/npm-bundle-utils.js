#!/usr/bin/env node
'use strict';

/**
 * 随包 npm 依赖（内置插件 / MCP 包 / pnpm）准备脚本的共用工具。
 *
 * 布局约定（specs/intranet-offline-runtime-bundles.md §4.1）：
 *   - 仓内跟踪的安装清单和锁文件放在 scripts/bundles/<name>/；
 *   - prepare 脚本把清单复制进 resources/<name>/ 后就地 npm ci，产物不入库。
 * 本文件只导出工具与安装步骤，require 时无副作用；各 prepare 脚本以
 * `if (require.main === module) main();` 收尾并导出自己的校验函数。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { getProjectRoot } = require('../utils/project-paths');

/** 与 scripts/client/third-party-notices.mjs 的 LICENSE_FILE 同一判定（该文件为 ESM，无法 require）。 */
const LICENSE_FILE = /^(licen[sc]e|copying|unlicen[sc]e|notice)([-_.].*)?$/i;

/**
 * 读取并解析 JSON 文件，失败时抛带路径的错误。
 * @param {string} file
 */
function readJson(file) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to read JSON file ${file}: ${err.message}`);
  }
  return value;
}

/** npm 在 PATH 里的形态：Windows 上是 npm.cmd（.cmd 必须经 shell 启动，与 prepare-all.js 相同）。 */
function defaultNpmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * 把 scripts/bundles/<name>/ 的 package.json 与 package-lock.json 复制进
 * resources/<name>/（先清空目标目录），就地执行
 * `npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund`。
 * @param {string} name 资源目录名（同时是 bundles/ 下的子目录名）
 * @param {object} [options]
 * @param {string} [options.bundlesDir] 清单目录，默认 <crate>/scripts/bundles
 * @param {string} [options.resourcesDir] 资源目录，默认 <crate>/resources
 * @param {string} [options.npmCmd] npm 命令，默认 PATH 里的 npm（测试可注入假命令）
 * @param {string} [options.stampVersionFrom] 已装包名；给定时把该包版本写进目标 package.json 的 version
 * @returns {Promise<string>} 目标目录
 */
async function stageNpmBundle(name, { bundlesDir, resourcesDir, npmCmd, stampVersionFrom } = {}) {
  const projectRoot = getProjectRoot();
  const bundleDir = path.join(bundlesDir ?? path.join(projectRoot, 'scripts', 'bundles'), name);
  const targetDir = path.join(resourcesDir ?? path.join(projectRoot, 'resources'), name);
  const manifestFile = path.join(bundleDir, 'package.json');
  const lockFile = path.join(bundleDir, 'package-lock.json');
  for (const file of [manifestFile, lockFile]) {
    if (!fs.existsSync(file)) throw new Error(`Bundled npm manifest is missing: ${file}`);
  }

  console.log(`[npm-bundle-utils] staging ${name}: copying manifest into ${path.relative(projectRoot, targetDir)} and installing`);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  fs.copyFileSync(manifestFile, path.join(targetDir, 'package.json'));
  fs.copyFileSync(lockFile, path.join(targetDir, 'package-lock.json'));

  await runNpmCommand(npmCmd ?? defaultNpmCommand(), [
    'ci',
    '--omit=dev',
    '--omit=optional',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ], targetDir);

  if (stampVersionFrom) {
    const version = readInstalledPackageVersion(targetDir, stampVersionFrom);
    const targetManifest = readJson(path.join(targetDir, 'package.json'));
    targetManifest.version = version;
    fs.writeFileSync(path.join(targetDir, 'package.json'), `${JSON.stringify(targetManifest, null, 2)}\n`, 'utf8');
  }
  return targetDir;
}

/**
 * 在 cwd 内执行 npm 命令；经 shell 启动，保证 Windows 的 npm.cmd 可执行
 * （.cmd 文件不能直接 spawn，同 prepare-all.js 的做法）。用整条命令字符串
 * 而不是 args 数组传给 shell：Node 24 起 `spawn(cmd, args, { shell: true })`
 * 会报 DEP0190 弃用警告；命令各段（固定 flag、无空格路径）不含需要转义的字符。
 * @param {string} npmCmd
 * @param {string[]} args
 * @param {string} cwd
 */
function runNpmCommand(npmCmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const command = `${/[\s"]/.test(npmCmd) ? `"${npmCmd}"` : npmCmd} ${args.join(' ')}`;
    const child = spawn(command, { cwd, stdio: 'inherit', shell: true });
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = signal ? `signal ${signal}` : `exit ${code}`;
      reject(new Error(`npm ${args.join(' ')} failed in ${cwd} (${detail})`));
    });
    child.on('error', (err) => reject(err));
  });
}

/**
 * 读取 npm ci 装进目标目录的某个包的版本。
 * @param {string} targetDir resources/<name>/ 目录
 * @param {string} packageName 包名（可带 scope）
 * @returns {string}
 */
function readInstalledPackageVersion(targetDir, packageName) {
  const pkgFile = path.join(targetDir, 'node_modules', ...String(packageName).split('/'), 'package.json');
  const pkg = readJson(pkgFile);
  if (typeof pkg.version !== 'string' || !pkg.version) {
    throw new Error(`Installed package ${packageName} has no version: ${pkgFile}`);
  }
  return pkg.version;
}

/**
 * 随包 npm 11.9.0 的 libnpmexec/lib/get-bin-from-manifest.js 入口选择规则：
 * 所有 bin 指向同一个文件（或只有一个 bin）时取第一个；否则取名字等于包名去 scope
 * 的那个；都选不出来时抛错（错误信息与 npm 相同）。
 * 字符串形式的 bin 按 normalize-package-data 的语义展开成 { 去掉 scope 的包名: 值 }。
 * @param {object} pkg 包的 package.json 内容
 * @returns {{ binName: string, target: string }}
 */
function resolveNpxBinEntry(pkg) {
  if (!pkg || typeof pkg !== 'object' || typeof pkg.name !== 'string' || !pkg.name) {
    throw new Error('resolveNpxBinEntry requires a package manifest with a name');
  }
  const unscopedName = pkg.name.replace(/^@[^/]+\//, '');
  const rawBin = pkg.bin;
  const bin = typeof rawBin === 'string' ? { [unscopedName]: rawBin } : (rawBin || {});
  if (new Set(Object.values(bin)).size === 1) {
    const binName = Object.keys(bin)[0];
    if (binName) return { binName, target: bin[binName] };
  }
  if (typeof bin[unscopedName] === 'string') {
    return { binName: unscopedName, target: bin[unscopedName] };
  }
  throw Object.assign(new Error(`could not determine executable to run: ${pkg.name}`), {
    pkgid: pkg._id,
  });
}

/**
 * 读取随包引擎（nuwaxcode）的版本标记 resources/nuwaxcode/.version。
 * @param {string} resourcesDir
 * @returns {string}
 */
function readEngineVersion(resourcesDir) {
  const file = path.join(resourcesDir, 'nuwaxcode', '.version');
  if (!fs.existsSync(file)) {
    throw new Error(`Bundled engine version marker is missing: ${file} (run prepare:nuwaxcode first)`);
  }
  return fs.readFileSync(file, 'utf8').trim();
}

/**
 * 随包版本一致性校验：两个版本不相等就抛错，错误信息写明两者。
 * @param {string} label 组件描述（如 "opencode plugin (@opencode-ai/plugin)"）
 * @param {string} actual 装出来的版本
 * @param {string} expected 期望版本
 */
function assertBundledVersion(label, actual, expected) {
  if (actual !== expected) {
    throw new Error(`Bundled ${label} version mismatch: expected ${expected}, installed ${actual}`);
  }
}

/**
 * 用 `node` 启动 MCP stdio 入口脚本，发送一个 `initialize` 请求（id 为 1），
 * 收到对应应答后结束进程并返回 `serverInfo`；超时、进程先退出或应答为 error
 * 时拒绝。构建期校验每个入口确实可作为 MCP 服务器启动（规格 §4.1 第 3 条）。
 * @param {object} [options]
 * @param {string} options.node Node 可执行文件（脚本里用 process.execPath）
 * @param {string} options.entry 入口脚本绝对路径
 * @param {string[]} [options.args] 传给入口的额外参数
 * @param {Record<string, string>} [options.env] 附加环境变量（叠加在 process.env 上）
 * @param {number} [options.timeoutMs] 限时，默认 15000
 * @returns {Promise<object>} 应答里的 serverInfo
 */
function mcpInitializeHandshake({ node, entry, args = [], env = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!node || !entry) {
      reject(new Error('mcpInitializeHandshake requires a node executable and an entry script'));
      return;
    }
    let settled = false;
    let stdoutBuffer = '';
    let stderrText = '';
    const child = spawn(node, [entry, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new Error(`MCP initialize handshake timed out after ${timeoutMs} ms: ${entry}`)),
      timeoutMs,
    );
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      const detail = stderrText ? `\n${stderrText.slice(0, 2000)}` : '';
      finish(new Error(`MCP server exited before replying to initialize (exit ${code}): ${entry}${detail}`));
    });
    // 服务器先退出时 stdin 会收到 EPIPE，握手结果以退出/应答为准
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      stderrText += chunk;
    });
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== 1) continue;
        if (message.error) {
          finish(new Error(`MCP initialize handshake was rejected by ${entry}: ${message.error.message ?? JSON.stringify(message.error)}`));
          return;
        }
        const serverInfo = message.result && message.result.serverInfo;
        if (!serverInfo) {
          finish(new Error(`MCP initialize reply from ${entry} carries no serverInfo`));
          return;
        }
        finish(null, serverInfo);
        return;
      }
    });
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'nuwax-bundled-mcp-prepare', version: '1' },
      },
    };
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

/**
 * 在包目录里找许可证全文文件（LICENSE/LICENSE.md/COPYING…，取排序后第一个）。
 * @param {string} pkgDir
 * @returns {string|null}
 */
function findLicenseFile(pkgDir) {
  let names;
  try {
    names = fs.readdirSync(pkgDir);
  } catch {
    return null;
  }
  const candidates = names.filter((name) => LICENSE_FILE.test(name)).sort();
  return candidates.length ? path.join(pkgDir, candidates[0]) : null;
}

/**
 * 把几个 npm 包的许可证全文合并写入 licenseDir/file（每包一节：分隔线 +
 * 包名@版本 + 分隔线 + 文本）。包内没有许可证文本文件时用 fallbackLicenseText
 * （调用方随包 vendored 的全文）；两者都没有才退回 package.json 的 SPDX 表达式
 * 并注明。内容没变就不写，避免无意义的 diff 与 mtime 抖动。许可证全文入库
 * （third-party/licenses/），升级版本时文本变化会出现在评审 diff 里。
 * @param {object} args
 * @param {string} args.licenseDir
 * @param {string} args.file
 * @param {string[]} args.packages 已安装包目录列表
 * @param {string} [args.fallbackLicenseText] 包内无许可证文本文件时的全文兜底。
 *   逐包生效：packages 里每个缺许可证文本文件的包都会用这同一段文本，因此只
 *   适用于单包调用（当前唯一调用方是插件脚本，@opencode-ai/plugin 的 npm 包
 *   不带许可证文本文件，全文从 bundles/opencode-plugin/LICENSE vendored）；
 *   多包调用不要传。
 */
function writeLicenseText({ licenseDir, file, packages, fallbackLicenseText }) {
  const rule = '='.repeat(78);
  const sections = packages.map((pkgDir) => {
    const pkg = readJson(path.join(pkgDir, 'package.json'));
    const licenseFile = findLicenseFile(pkgDir);
    let text;
    if (licenseFile) {
      text = fs.readFileSync(licenseFile, 'utf8').trim();
    } else if (typeof fallbackLicenseText === 'string' && fallbackLicenseText.trim()) {
      text = fallbackLicenseText.trim();
    } else {
      const expression = typeof pkg.license === 'object' && pkg.license
        ? pkg.license.type
        : pkg.license;
      text = expression
        ? `${expression}\n\nSPDX license expression from package.json; this package version ships no license text file.`
        : 'No license text file or SPDX expression in this package version.';
    }
    return `${rule}\n${pkg.name}@${pkg.version}\n${rule}\n\n${text}`;
  });
  const content = `${sections.join('\n\n')}\n`;
  const target = path.join(licenseDir, file);
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) return;
  fs.mkdirSync(licenseDir, { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

module.exports = {
  readJson,
  stageNpmBundle,
  readInstalledPackageVersion,
  resolveNpxBinEntry,
  readEngineVersion,
  assertBundledVersion,
  mcpInitializeHandshake,
  writeLicenseText,
};
