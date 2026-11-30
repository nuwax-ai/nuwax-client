/**
 * Benchmark tasks. Each task is a deterministic "programmatic agent" that behaves like a
 * typical model: it reacts only to what tool replies say, never to control-layer internals.
 *
 * Deliberate, documented agent habits (identical in every run):
 *  - Issues several writes in a row after one observation (form filling, button sequences).
 *  - When told to observe first, observes the same target and retries the same intent once.
 *  - On a driver refusal, re-observes and re-resolves the element before trying again.
 *
 * Only native-window tasks live here. Computer Use no longer exposes browser/CDP tools
 * (get_browser_state, browser_*, page), so web page flows belong to the session's browser
 * MCP (persistent chrome-devtools, or an explicitly enabled nuwax-browser).
 */
import type { CallResult } from "./harness";

export interface BenchContext {
  root: string;
  call(tool: string, args?: Record<string, unknown>): Promise<CallResult>;
  sleep(ms: number): Promise<void>;
}
type Outcome = { success: boolean; detail?: string };

// ---------------------------------------------------------------- shared agent habits
/** Generic loop: act; if told to observe, observe and retry; if refused, let caller re-resolve. */
async function act(ctx: BenchContext, tool: string, args: () => Record<string, unknown>, observe: () => Promise<unknown>) {
  let r: CallResult | undefined;
  for (let i = 0; i < 3; i++) {
    r = await ctx.call(tool, args());
    if (r.kind === "gateway" && r.code === "observationRequired") { await observe(); continue; }
    return r;
  }
  return r!;
}

function tokenFor(state: CallResult, labels: string[]) {
  const el = (state.sc?.elements ?? []).find((e: any) => labels.includes(e.label));
  if (!el) throw new Error(`element not found: ${labels.join("/")}`);
  return el.element_token as string;
}

// ---------------------------------------------------------------- tasks
export const TASKS: Record<string, (ctx: BenchContext) => Promise<Outcome>> = {
  /** N1: Calculator 6×7 by clicking buttons; verify the display reads 42. */
  async N1(ctx) {
    const launched = await act(ctx, "launch_app", () => ({ bundle_id: "com.apple.calculator" }),
      () => ctx.call("get_desktop_state", {}));
    const pid = launched.sc?.pid as number;
    if (!pid) return { success: false, detail: `launch_app: ${launched.kind} ${launched.code ?? ""}` };
    await ctx.sleep(800);
    const win = (await ctx.call("list_windows", { pid })).sc?.windows?.find((w: any) => w.is_on_screen);
    if (!win) return { success: false, detail: "calculator window not found" };
    let st!: CallResult;
    const observe = async () => { st = await ctx.call("get_window_state", { pid, window_id: win.window_id }); };
    await observe();
    for (const labels of [["全部清除", "清除"], ["6"], ["乘"], ["7"], ["等于"]]) {
      let r = await act(ctx, "click", () => ({ pid, window_id: win.window_id, element_token: tokenFor(st, labels) }), observe);
      if (r.kind !== "ok") { await observe(); r = await act(ctx, "click", () => ({ pid, window_id: win.window_id, element_token: tokenFor(st, labels) }), observe); }
    }
    await observe();
    const line = st.text.split("\n").find((l) => l.includes("编辑字段")) ?? "";
    return { success: /"42"/.test(line), detail: line.trim() };
  },
};

// Removed with the CUA browser channel: N2 (browser-loaded long page), W1/W2/W3 (browser form,
// browser scroll, stale-ref recovery) and WINDOW_TASKS.WS (window-mode browser bind + escapes).
