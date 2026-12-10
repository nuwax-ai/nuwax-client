export const BROWSER_SETTING = "nuwax.linkOpenMode";
export const BROWSER_FEATURE_SETTING = "features.browser.enabled";
export const BROWSER_AGENT_ENABLED_SETTING = "features.browser.agent.enabled";
export const isBrowserAgentEnabled = (value: unknown): boolean => value === true;
export const BROWSER_TOOLBAR_HEIGHT = 48;
export const BROWSER_AUXILIARY_BAR_HEIGHT = 42;
/** Collapsed chrome keeps only this hover handle so the page owns the rest of the window. */
export const BROWSER_CHROME_HANDLE_HEIGHT = 8;
/** Height reserved above the page for toolbar chrome and its auxiliary bars. */
export const browserChromeHeight = (
  expanded: boolean,
  auxiliaryBars = 0,
): number =>
  (expanded ? BROWSER_TOOLBAR_HEIGHT : BROWSER_CHROME_HANDLE_HEIGHT) +
  BROWSER_AUXILIARY_BAR_HEIGHT * auxiliaryBars;
export type LinkOpenMode = "in-app" | "system";
export const linkOpenMode = (value: unknown): LinkOpenMode =>
  value === "system" ? "system" : "in-app";
export const BROWSER_IPC = {
  capabilities: "browser:capabilities",
  hostCapabilities: "browser:host-capabilities",
  state: "browser-window:state",
  command: "browser-window:command",
  changed: "browser-window:changed",
} as const;
export interface BrowserCapabilities {
  available: boolean;
}
export interface BrowserTab {
  id: number;
  title: string;
  loading: boolean;
  /** Page-declared favicon as a small data URL; the toolbar renders a fallback when absent. */
  icon?: string | null;
}
/** Host-owned agent binding state; the toolbar only needs to know it exists. */
export interface BrowserAgentState {
  controlled: boolean;
  origin?: string;
}
export interface BrowserState {
  tabs: BrowserTab[];
  activeTabId: number;
  title: string;
  url: string;
  domain: string;
  loading: boolean;
  initialLoading: boolean;
  /** The window belongs to an Agent session, including between turns. */
  agentOwned: boolean;
  agent: BrowserAgentState | null;
  canGoBack: boolean;
  canGoForward: boolean;
  zoom: number;
  pinned: boolean;
  platform: "darwin" | "win32" | "linux";
  maximized: boolean;
  fullscreen: boolean;
  addressOpen: boolean;
  /** The toolbar is revealed instead of collapsed to its hover handle. */
  chromeExpanded: boolean;
  error: string | null;
  finding: boolean;
  findText: string;
  /** An explicit Find command must focus the query even if the bar is already open. */
  findFocusRequest: number;
  matches: number;
  activeMatch: number;
  labels: Record<string, string>;
  dark: boolean;
}
export type BrowserCommand =
  | {
      type:
        | "back"
        | "forward"
        | "reload"
        | "force-reload"
        | "stop"
        | "copy"
        | "external"
        | "pin"
        | "print"
        | "zoom-in"
        | "zoom-out"
        | "zoom-reset"
        | "find-open"
        | "find-close"
        | "address-open"
        | "address-close"
        | "chrome-expand"
        | "agent-revoke"
        | "window-minimize"
        | "window-maximize"
        | "window-close";
    }
  | { type: "find"; text: string; forward?: boolean; next?: boolean }
  | { type: "tab-activate" | "tab-close"; id: number }
  | { type: "menu"; x?: number };
export interface BrowserWindowBridge {
  getState(): Promise<BrowserState | null>;
  command(command: BrowserCommand): Promise<boolean>;
  onState(listener: (state: BrowserState) => void): () => void;
}
export interface BrowserBridge {
  getCapabilities(): Promise<BrowserCapabilities>;
}
