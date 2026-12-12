/**
 * 会话过程展示档位（设置页「会话显示」）。
 *
 * 对外只有三档，按「看多少过程」命名，不暴露渲染器版本：
 * - folded：折叠，只保留每轮的最终回答，过程点开才看（默认）
 * - standard：标准，运行中的过程自动展开，结束后收起
 * - detailed：详尽，过程展开且工具明细更完整
 */

/** SQLite settings 表键名 */
export const CONVERSATION_DISPLAY_SETTING = "nuwax.conversation.display";

/** 设置变更后广播，宿主 webview 据此重新注入，无需刷新页面 */
export const CONVERSATION_DISPLAY_EVENT = "nuwax:conversation-display-changed";

export type ConversationDisplayLevel = "folded" | "standard" | "detailed";

/** PC Web 消费的注入结构（window.__NUWAX_HOST_CONFIG__.conversation） */
export interface ConversationHostConfig {
  preset: "balanced" | "detailed";
  disclosure: "collapsed" | "standard";
}

export const isConversationDisplayLevel = (
  value: unknown,
): value is ConversationDisplayLevel =>
  value === "folded" || value === "standard" || value === "detailed";

/**
 * 对外档位映射到 PC Web 的两个内部维度。
 * 非法或缺失值一律按默认折叠处理，避免坏配置把过程全展开。
 */
export const toHostConversationConfig = (
  value: unknown,
): ConversationHostConfig => {
  if (value === "detailed") {
    return { preset: "detailed", disclosure: "standard" };
  }
  if (value === "standard") {
    return { preset: "balanced", disclosure: "standard" };
  }
  return { preset: "balanced", disclosure: "collapsed" };
};