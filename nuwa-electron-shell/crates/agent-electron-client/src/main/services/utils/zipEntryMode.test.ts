import { describe, expect, it } from "vitest";
import { zipEntryMode } from "./zipEntryMode";

describe("ZIP entry permissions", () => {
  it("Windows 的目录 stat.mode（0o40666）要补上可进入位，否则解包后打不开", () => {
    expect(zipEntryMode(0o40666, true)).toBe(0o766);
    expect(zipEntryMode(0o40666, true) & 0o100).toBe(0o100);
  });

  it("Windows 的文件 stat.mode（0o100666）保持可读", () => {
    expect(zipEntryMode(0o100666, false)).toBe(0o666);
  });

  it("保留 POSIX 源权限，只丢弃文件类型位", () => {
    expect(zipEntryMode(0o40755, true)).toBe(0o755);
    expect(zipEntryMode(0o40700, true)).toBe(0o700);
    expect(zipEntryMode(0o100600, false)).toBe(0o600);
  });

  it("源权限缺可读位时补上所有者可读", () => {
    expect(zipEntryMode(0o100000, false)).toBe(0o400);
    expect(zipEntryMode(0o40000, true)).toBe(0o700);
  });
});
