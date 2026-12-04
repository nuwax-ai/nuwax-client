import { describe, expect, it } from "vitest";
import { localizedAppName } from "./localizedAppName";

describe("commercial visible name", () => {
  it.each([
    [undefined, "女娲伙伴"], ["zh-CN", "女娲伙伴"], ["zh-Hans-SG", "女娲伙伴"],
    ["zh-TW", "女媧夥伴"], ["zh-Hant-HK", "女媧夥伴"], ["zh-MO", "女媧夥伴"],
    ["en-US", "Nuwax"], ["ja-JP", "Nuwax"], ["ko-KR", "Nuwax"],
  ])("resolves %s to %s", (language, expected) => {
    expect(localizedAppName(language, "nuwax")).toBe(expected);
  });
});
