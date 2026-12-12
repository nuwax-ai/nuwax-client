import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { copyDirReplacing } from "./atomicDirCopy";

/** 每条用例独立的临时根目录；afterEach 统一清理 */
const tmpRoots: string[] = [];
function makeTmpRoot(): string {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "nuwaclaw-atomic-dir-copy-"),
  );
  tmpRoots.push(root);
  return root;
}

function writeDir(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

/** 同级目录里不该有 `.xxx.new-*` / `.xxx.old-*` 残留 */
function expectNoResidue(parentDir: string): void {
  const residue = fs
    .readdirSync(parentDir)
    .filter((n) => /\.(new|old)-[0-9a-f]{8}$/.test(n));
  expect(
    residue,
    `unexpected staging/old residue: ${residue.join(", ")}`,
  ).toEqual([]);
}

/** 递归列出相对路径清单（目录进树、符号链接带目标），用于内容一致性比较 */
function listTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        out.push(`${prefix}${name} -> ${fs.readlinkSync(full)}`);
      } else if (st.isDirectory()) {
        walk(full, `${prefix}${name}/`);
      } else {
        out.push(`${prefix}${name}`);
      }
    }
  };
  walk(root, "");
  return out;
}

/** 只让针对旧目录（.dest.old-*）的那次 rm 拒绝，其余调用走真实实现 */
function spyOnRmFailingOldDir(): void {
  const realRm = fs.promises.rm;
  vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
    const isOldDir =
      typeof target === "string" && /\.dest\.old-[0-9a-f]{8}$/.test(target);
    if (isOldDir) throw new Error("simulated rm failure");
    return realRm(target, options);
  });
}

describe("copyDirReplacing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    while (tmpRoots.length) {
      fs.rmSync(tmpRoots.pop()!, { recursive: true, force: true });
    }
  });

  it("replaces an existing dest with the nested src content", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    writeDir(src, {
      "top.txt": "new top",
      "nested/inner.txt": "new inner",
    });
    writeDir(dest, { "old.txt": "old content" });

    await copyDirReplacing(src, dest);

    expect(fs.readFileSync(path.join(dest, "top.txt"), "utf-8")).toBe(
      "new top",
    );
    expect(
      fs.readFileSync(path.join(dest, "nested", "inner.txt"), "utf-8"),
    ).toBe("new inner");
    expect(fs.existsSync(path.join(dest, "old.txt"))).toBe(false);
    expectNoResidue(root);
  });

  it("copies relative symlinks verbatim (target string unchanged)", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(root, "target.txt"), "shared target");
    fs.writeFileSync(path.join(src, "data.txt"), "data");
    fs.symlinkSync("../target.txt", path.join(src, "link"));
    writeDir(dest, { "old.txt": "old content" });

    await copyDirReplacing(src, dest);

    expect(fs.lstatSync(path.join(dest, "link")).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(dest, "link"))).toBe("../target.txt");
    expect(fs.readFileSync(path.join(dest, "link"), "utf-8")).toBe(
      "shared target",
    );
    expect(fs.existsSync(path.join(dest, "old.txt"))).toBe(false);
    expectNoResidue(root);
  });

  it("rejects when src is missing and leaves dest untouched", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "missing-src");
    const dest = path.join(root, "dest");
    writeDir(dest, { "old.txt": "old content" });

    await expect(copyDirReplacing(src, dest)).rejects.toThrow();
    expect(fs.readFileSync(path.join(dest, "old.txt"), "utf-8")).toBe(
      "old content",
    );
    expectNoResidue(root);
  });

  it("restores the old dir when the swap-in rename fails", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    writeDir(src, { "new.txt": "new content" });
    writeDir(dest, { "old.txt": "old content" });

    // 注入的 rename：第 1 次（dest→.old）成功，第 2 次（staging→dest）抛错，
    // 第 3 次（回滚 .old→dest）走真实实现
    const realRename = fs.promises.rename;
    let calls = 0;
    const rename: typeof fs.promises.rename = async (from, to) => {
      calls += 1;
      if (calls === 2) throw new Error("rename boom");
      await realRename(from, to);
    };

    await expect(copyDirReplacing(src, dest, { rename })).rejects.toThrow(
      "rename boom",
    );
    expect(fs.readFileSync(path.join(dest, "old.txt"), "utf-8")).toBe(
      "old content",
    );
    expect(fs.existsSync(path.join(dest, "new.txt"))).toBe(false);
    expectNoResidue(root);
  });

  it("creates missing parents of dest", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "a", "b", "dest");
    writeDir(src, {
      "top.txt": "top",
      "nested/inner.txt": "inner",
    });

    await copyDirReplacing(src, dest);

    expect(fs.existsSync(path.dirname(dest))).toBe(true);
    expect(listTree(dest)).toEqual(listTree(src));
    expectNoResidue(path.dirname(dest));
  });

  it("resolves with new content and reports leftover when the final rm fails", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    writeDir(src, { "new.txt": "new content" });
    writeDir(dest, { "old.txt": "old content" });
    spyOnRmFailingOldDir();
    const onLeftover = vi.fn();

    await copyDirReplacing(src, dest, { onLeftover });

    vi.mocked(fs.promises.rm).mockRestore();
    expect(fs.readFileSync(path.join(dest, "new.txt"), "utf-8")).toBe(
      "new content",
    );
    expect(onLeftover).toHaveBeenCalledTimes(1);
    const leftover = onLeftover.mock.calls[0][0] as string;
    expect(leftover).toMatch(/\.dest\.old-[0-9a-f]{8}$/);
    // 残留目录确实还在（删除被拒），内容可追溯
    expect(fs.existsSync(leftover)).toBe(true);
  });

  it("tolerates the final rm failure without onLeftover (no throw)", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    writeDir(src, { "new.txt": "new content" });
    writeDir(dest, { "old.txt": "old content" });
    spyOnRmFailingOldDir();

    await expect(copyDirReplacing(src, dest)).resolves.toBeUndefined();

    vi.mocked(fs.promises.rm).mockRestore();
    expect(fs.readFileSync(path.join(dest, "new.txt"), "utf-8")).toBe(
      "new content",
    );
  });

  // ==================== 残留清扫（上一次调用遗留的目录） ====================

  it("清除上次中断留下的 .new-* 暂存残留（它们永远是垃圾）", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "x");
    writeDir(src, { "new.txt": "new content" });
    writeDir(dest, { "old.txt": "old content" });
    const residue = path.join(root, ".x.new-deadbeef");
    writeDir(residue, { "garbage.txt": "stale staging content" });

    await copyDirReplacing(src, dest);

    expect(fs.existsSync(residue)).toBe(false);
    expect(fs.readFileSync(path.join(dest, "new.txt"), "utf-8")).toBe(
      "new content",
    );
    expectNoResidue(root);
  });

  it("换入成功后顺带清掉 .old-* 残留（dest 已是新内容）", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "x");
    writeDir(src, { "new.txt": "new content" });
    writeDir(dest, { "old.txt": "old content" });
    const residue = path.join(root, ".x.old-deadbeef");
    writeDir(residue, { "stale.txt": "stale old content" });

    await copyDirReplacing(src, dest);

    expect(fs.existsSync(residue)).toBe(false);
    expect(fs.readFileSync(path.join(dest, "new.txt"), "utf-8")).toBe(
      "new content",
    );
    expectNoResidue(root);
  });

  it("复制失败时不动 .old-* 残留（那里可能是原内容唯一的一份）", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "missing-src");
    const dest = path.join(root, "x");
    writeDir(dest, { "old.txt": "old content" });
    const residue = path.join(root, ".x.old-deadbeef");
    writeDir(residue, { "stale.txt": "stale old content" });

    await expect(copyDirReplacing(src, dest)).rejects.toThrow();
    // dest 原内容原样保留；.old-* 残留原样保留
    expect(fs.readFileSync(path.join(dest, "old.txt"), "utf-8")).toBe(
      "old content",
    );
    expect(fs.existsSync(residue)).toBe(true);
    expect(
      fs.readFileSync(path.join(residue, "stale.txt"), "utf-8"),
    ).toBe("stale old content");
  });

  it("回滚也失败时：错误带 .old 完整路径、cause 是回滚错误、onLeftover 收到 .old 目录", async () => {
    const root = makeTmpRoot();
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    writeDir(src, { "new.txt": "new content" });
    writeDir(dest, { "old.txt": "old content" });

    // 注入的 rename：让位（dest→.old）成功、换入（staging→dest）失败、
    // 把旧目录改回 dest 也失败——原内容只剩 .old 目录里的一份
    const realRename = fs.promises.rename;
    const rollbackError = new Error("rollback rename boom");
    let calls = 0;
    const rename: typeof fs.promises.rename = async (from, to) => {
      calls += 1;
      if (calls === 2) throw new Error("swap-in rename boom");
      if (calls === 3) throw rollbackError;
      await realRename(from, to);
    };
    const onLeftover = vi.fn();

    let caught: unknown;
    await copyDirReplacing(src, dest, { rename, onLeftover }).catch((err) => {
      caught = err;
    });

    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toContain(
      "atomic dir replace rollback failed; original content preserved at",
    );
    expect(error.cause).toBe(rollbackError);
    // 残留的 .old 目录：原内容唯一的一份还在
    const leftovers = fs
      .readdirSync(root)
      .filter((n) => /^\.dest\.old-[0-9a-f]{8}$/.test(n));
    expect(leftovers).toHaveLength(1);
    const oldDirAbs = path.join(root, leftovers[0]);
    expect(error.message).toContain(oldDirAbs);
    expect(onLeftover).toHaveBeenCalledTimes(1);
    expect(onLeftover.mock.calls[0][0]).toBe(oldDirAbs);
    expect(
      fs.readFileSync(path.join(oldDirAbs, "old.txt"), "utf-8"),
    ).toBe("old content");
    // 换入失败且回滚失败：dest 已不存在，只有 .old 里有原内容
    expect(fs.existsSync(dest)).toBe(false);
  });
});
