import { describe, expect, it } from "vitest";
import {
  isConversationDisplayLevel,
  toHostConversationConfig,
} from "./conversationDisplay";

describe("会话显示档位映射", () => {
  it("三档映射到 PC Web 的 preset/disclosure 组合", () => {
    expect(toHostConversationConfig("folded")).toEqual({
      preset: "balanced",
      disclosure: "collapsed",
    });
    expect(toHostConversationConfig("standard")).toEqual({
      preset: "balanced",
      disclosure: "standard",
    });
    expect(toHostConversationConfig("detailed")).toEqual({
      preset: "detailed",
      disclosure: "standard",
    });
  });

  it("非法或缺失值回落默认折叠，避免坏配置把过程全展开", () => {
    for (const value of [null, undefined, "", "v2", 1, {}, []]) {
      expect(toHostConversationConfig(value)).toEqual({
        preset: "balanced",
        disclosure: "collapsed",
      });
    }
  });

  it("档位校验只认三档", () => {
    expect(isConversationDisplayLevel("folded")).toBe(true);
    expect(isConversationDisplayLevel("standard")).toBe(true);
    expect(isConversationDisplayLevel("detailed")).toBe(true);
    expect(isConversationDisplayLevel("standard ")).toBe(false);
    expect(isConversationDisplayLevel(undefined)).toBe(false);
  });
});