/**
 * 目录级原子替换复制：完整内容先落到 dest 同级的隐藏暂存目录，成功后一次
 * rename 整体换入。
 *
 * 用途：内网离线运行依赖随包内置（specs/intranet-offline-runtime-bundles.md）
 * —— 把 resources/opencode-plugin、resources/pnpm 这类随包目录复制到数据目录
 * 下的共享位置。直接往 dest 里复制，中途失败会留下「看起来就绪」的半成品
 * （就绪判定只看 node_modules 是否存在），所以必须先暂存再整体换入。
 *
 * 约定：
 * - 暂存目录 `.<basename(dest)>.new-<8位hex>`、让位目录 `.<basename(dest)>.old-<8位hex>`，
 *   都建在 dest 的同级；随机后缀避免并发调用互相踩踏。
 * - 复制用 `fs.promises.cp` + `verbatimSymlinks: true`：npm 生成的 `.bin` 垫片是
 *   相对符号链接，默认（false）会复制成指向来源目录的绝对链接。
 * - dest 已存在时先让位到 `.old-`，换入后再删；删旧目录失败不算复制失败
 *   （新内容已经在 dest，此时按失败回落安装是误判），残留路径经 onLeftover
 *   交调用方记录，不抛错。
 * - 失败回滚：删暂存目录；旧目录已让位的改回 dest；改不回去时抛出的错误信息
 *   带 `.old` 目录的完整路径（原内容还在那里），并同样回调 onLeftover。
 * - 残留清扫：dest 同级同形态的 `.<name>.new-*` 残留是上次中断的暂存目录，
 *   永远是垃圾，调用开头先清；换入成功（dest 已是新内容）后把同形态的
 *   `.<name>.old-*` 残留一并清掉。都是尽力而为：删不掉不抛错，不影响本次
 *   复制的结果。dest 未就绪（换入失败、回滚也失败）时绝不动 `.old-*`——
 *   那里是原内容唯一的一份。
 */

import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface CopyDirReplacingOptions {
  /** rename 实现（测试注入失败用）；默认 fs.promises.rename */
  rename?: typeof fs.promises.rename;
  /** 删不干净的残留目录（.old-）回调；抛错之外唯一的残留通知渠道 */
  onLeftover?: (dir: string) => void;
}

function randomSuffix(): string {
  return randomBytes(4).toString("hex");
}

/** 删暂存目录：force 让「不存在」不抛；抛错也不吞掉真正的原始错误 */
async function removeStagingBestEffort(target: string): Promise<void> {
  try {
    await fs.promises.rm(target, { recursive: true, force: true });
  } catch {
    // 隐藏目录，删不掉不改变结果语义；原始错误优先抛出
  }
}

/** 同形态残留目录（`.<name>.new-<后缀>` / `.<name>.old-<后缀>`）的绝对路径列表 */
function leftoverDirs(
  parentDir: string,
  name: string,
  kind: "new" | "old",
): string[] {
  // 只匹配「点 + 名字 + .new-/.old- + 后缀」这一种形态，不用更宽的前缀
  const prefix = `.${name}.${kind}-`;
  try {
    return fs
      .readdirSync(parentDir)
      .filter((entryName) => entryName.startsWith(prefix))
      .map((entryName) => path.join(parentDir, entryName));
  } catch {
    // parent 还没建（首次复制）或读不了：当作没有残留
    return [];
  }
}

/** 尽力清掉一个残留目录：删不掉不抛错，也不影响本次复制的结果 */
async function removeResidueBestEffort(dir: string): Promise<void> {
  try {
    // 与删旧目录同样的重试参数：Windows 上目录被占用（引擎/杀软）时 rm 会瞬时失败
    await fs.promises.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch {
    // 残留目录不影响复制结果的语义；本次失败留给下次再试
  }
}

/** 清扫同形态的残留目录：尽力而为，逐个删，删不掉跳过（不抛错、不回调） */
async function cleanupResidueDirs(
  parentDir: string,
  name: string,
  kind: "new" | "old",
  exclude?: string,
): Promise<void> {
  for (const dir of leftoverDirs(parentDir, name, kind)) {
    // 本次调用自己的让位目录照旧走 rm + onLeftover 的原逻辑，排除在外
    if (exclude !== undefined && dir === exclude) continue;
    await removeResidueBestEffort(dir);
  }
}

export async function copyDirReplacing(
  src: string,
  dest: string,
  options: CopyDirReplacingOptions = {},
): Promise<void> {
  const rename: typeof fs.promises.rename =
    options.rename ?? ((from, to) => fs.promises.rename(from, to));
  const parent = path.dirname(dest);
  const name = path.basename(dest);
  const suffix = randomSuffix();
  const staging = path.join(parent, `.${name}.new-${suffix}`);
  const oldDir = path.join(parent, `.${name}.old-${suffix}`);
  // 先记 dest 是否存在：失败路径据此决定要不要把旧目录改回去
  const destExisted = fs.existsSync(dest);

  // 上一次中断留下的暂存目录永远是垃圾：开头先清（此时本次的 staging 还没建）
  await cleanupResidueDirs(parent, name, "new");

  try {
    // 预热路径下没人提前建 dest 的父目录
    await fs.promises.mkdir(parent, { recursive: true });
    await fs.promises.cp(src, staging, {
      recursive: true,
      verbatimSymlinks: true,
    });
    if (destExisted) {
      await rename(dest, oldDir);
    }
    await rename(staging, dest);
  } catch (err) {
    await removeStagingBestEffort(staging);
    // 旧目录已让位的，改回 dest
    if (destExisted && !fs.existsSync(dest) && fs.existsSync(oldDir)) {
      try {
        await rename(oldDir, dest);
      } catch (rollbackErr) {
        options.onLeftover?.(oldDir);
        throw new Error(
          `atomic dir replace rollback failed; original content preserved at ${oldDir}`,
          { cause: rollbackErr },
        );
      }
    }
    throw err;
  }

  if (destExisted) {
    try {
      // Windows 上旧目录被占用（引擎/杀软扫描）时 rm 会瞬时失败，带重试
      await fs.promises.rm(oldDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } catch {
      // 新内容已在 dest；删不掉旧目录不代表复制失败（不抛，交给 onLeftover）
      options.onLeftover?.(oldDir);
    }
  }

  // 换入已成功（dest 是新内容）：历史调用遗留的同形态 .old-* 残留一并清扫
  // （dest 未就绪的路径在上方 throw，根本到不了这里，不会动到原内容的唯一一份）
  await cleanupResidueDirs(parent, name, "old", oldDir);
}
