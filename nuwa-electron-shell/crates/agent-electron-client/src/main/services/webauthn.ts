import { existsSync } from "node:fs";
import path from "node:path";
import { app, dialog, session as electronSession, type Session } from "electron";
import log from "electron-log";
import macPasskey from "@shared/features/browser/macPasskey.json";
import { t } from "./i18n";

export interface WebAuthnAccountInfo {
  credentialId: string;
  name?: string;
  displayName?: string;
}

export interface WebAuthnAccountRequest {
  relyingPartyId: string;
  accounts: WebAuthnAccountInfo[];
}

type ConfigureWebAuthn = (options: {
  touchID: { keychainAccessGroup: string };
}) => void;

type ShowMessageBox = (
  options: Electron.MessageBoxOptions,
) => Promise<{ response: number }>;

/**
 * The signed macOS app embeds the profile during final signing. Development
 * and unsigned packages have no access to this keychain group.
 */
export function configurePlatformWebAuthn(
  deps: {
    platform?: NodeJS.Platform;
    configure?: ConfigureWebAuthn;
    hasProvisioningProfile?: boolean;
  } = {},
): boolean {
  if ((deps.platform ?? process.platform) !== "darwin") return false;
  const provisioned = deps.hasProvisioningProfile ?? (
    app.isPackaged &&
    existsSync(path.join(process.resourcesPath, "..", "embedded.provisionprofile"))
  );
  if (!provisioned) return false;
  const configure =
    deps.configure ??
    (typeof app.configureWebAuthn === "function"
      ? app.configureWebAuthn.bind(app)
      : null);
  if (!configure) return false;
  try {
    configure({
      touchID: {
        keychainAccessGroup: macPasskey.keychainAccessGroup,
      },
    });
    log.info("[WebAuthn] Touch ID platform authenticator enabled");
    return true;
  } catch (error) {
    log.warn("[WebAuthn] Failed to enable platform authenticator", error);
    return false;
  }
}

function accountLabel(account: WebAuthnAccountInfo): string {
  return (
    account.displayName?.trim() ||
    account.name?.trim() ||
    account.credentialId
  );
}

/**
 * 平台认证器返回多条可发现凭据时，Electron 触发 select-webauthn-account；
 * 监听方必须回调恰好一次，未回调或回调未知 credentialId 都会取消请求
 * （页面收到 NotAllowedError）。单账号直接复用，多账号交给系统原生选择框。
 */
export async function chooseWebAuthnAccount(
  request: WebAuthnAccountRequest,
  showMessageBox: ShowMessageBox,
): Promise<string | null> {
  const accounts = (request.accounts ?? []).filter(
    (account): account is WebAuthnAccountInfo =>
      Boolean(account && account.credentialId),
  );
  if (!accounts.length) return null;
  if (accounts.length === 1) return accounts[0].credentialId;
  try {
    const { response } = await showMessageBox({
      type: "question",
      title: t("Claw.Browser.passkeyTitle"),
      message: t("Claw.Browser.passkeyMessage"),
      detail: `${request.relyingPartyId}\n\n${accounts
        .map((account) => `• ${accountLabel(account)}`)
        .join("\n")}`,
      buttons: [...accounts.map(accountLabel), t("Claw.Browser.passkeyCancel")],
      defaultId: 0,
      cancelId: accounts.length,
      noLink: true,
    });
    return response >= 0 && response < accounts.length
      ? accounts[response].credentialId
      : null;
  } catch (error) {
    log.warn("[WebAuthn] Account selection failed", error);
    return null;
  }
}

let registered = false;

/**
 * 账号选择事件按 Session 派发（凭据也是按 Session 分区的）：内置浏览器页面走
 * defaultSession，工具栏等其他分区走各自 Session，因此默认挂到 defaultSession，
 * 并为之后创建的每个 Session 补挂。
 */
export function registerWebAuthnAccountSelection(
  target: Session = electronSession.defaultSession,
): void {
  if (registered) return;
  registered = true;
  const attach = (current: Session) => {
    current.on("select-webauthn-account", (_event, details, callback) => {
      void chooseWebAuthnAccount(details, dialog.showMessageBox)
        .then(
          (credentialId) => callback(credentialId ?? undefined),
          () => callback(undefined),
        );
    });
  };
  attach(target);
  app.on("session-created", attach);
}
