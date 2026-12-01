import { describe, expect, it } from "vitest";
import { zipEntryMode } from "./zipEntryMode";

/**
 * 与 `main/services/utils/zipEntryMode.test.ts` 同表：两处实现必须给出相同结果，
 * 任一处改了权限位规则而另一处没跟上时，这条用例会先红。
 */
describe("local-files zipEntryMode", () => {
  it("keeps rwx bits and drops file-type / suid bits", () => {
    expect(zipEntryMode(0o40666, true)).toBe(0o766);
    expect(zipEntryMode(0o100666, false)).toBe(0o666);
  });

  it("gives directories an owner-execute bit even when the source lacks it", () => {
    expect(zipEntryMode(0o0, true) & 0o100).toBe(0o100);
  });

  it("gives files an owner-read bit even when the source lacks it", () => {
    expect(zipEntryMode(0o0, false) & 0o400).toBe(0o400);
  });
});
