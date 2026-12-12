import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  configureWebAuthn: vi.fn(),
  showMessageBox: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { configureWebAuthn: mocks.configureWebAuthn, on: vi.fn() },
  dialog: { showMessageBox: mocks.showMessageBox },
  session: { defaultSession: { on: vi.fn() } },
}));
vi.mock("electron-log", () => ({ default: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("./i18n", () => ({ t: (key: string) => key }));

import {
  chooseWebAuthnAccount,
  configurePlatformWebAuthn,
} from "./webauthn";
import macPasskey from "@shared/features/browser/macPasskey.json";

afterEach(() => {
  mocks.configureWebAuthn.mockReset();
  mocks.showMessageBox.mockReset();
});

describe("platform authenticator configuration", () => {
  it("enables the Touch ID authenticator with the signed keychain group", () => {
    expect(
      configurePlatformWebAuthn({
        platform: "darwin",
        configure: mocks.configureWebAuthn,
        hasProvisioningProfile: true,
      }),
    ).toBe(true);
    expect(mocks.configureWebAuthn).toHaveBeenCalledWith({
      touchID: { keychainAccessGroup: macPasskey.keychainAccessGroup },
    });
  });

  it("skips platforms without a platform authenticator", () => {
    expect(
      configurePlatformWebAuthn({
        platform: "win32",
        configure: mocks.configureWebAuthn,
        hasProvisioningProfile: true,
      }),
    ).toBe(false);
    expect(mocks.configureWebAuthn).not.toHaveBeenCalled();
  });

  it("skips a Mac build without an embedded provisioning profile", () => {
    expect(configurePlatformWebAuthn({
      platform: "darwin",
      configure: mocks.configureWebAuthn,
      hasProvisioningProfile: false,
    })).toBe(false);
    expect(mocks.configureWebAuthn).not.toHaveBeenCalled();
  });

  it("keeps startup alive when the runtime rejects the configuration", () => {
    mocks.configureWebAuthn.mockImplementation(() => {
      throw new Error("unsupported");
    });
    expect(
      configurePlatformWebAuthn({
        platform: "darwin",
        configure: mocks.configureWebAuthn,
        hasProvisioningProfile: true,
      }),
    ).toBe(false);
  });
});

describe("passkey account selection", () => {
  it("reuses the only discoverable credential without prompting", async () => {
    await expect(
      chooseWebAuthnAccount(
        {
          relyingPartyId: "github.com",
          accounts: [{ credentialId: "a", name: "alice" }],
        },
        mocks.showMessageBox,
      ),
    ).resolves.toBe("a");
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it("cancels when the authenticator returns no usable account", async () => {
    await expect(
      chooseWebAuthnAccount(
        { relyingPartyId: "github.com", accounts: [] },
        mocks.showMessageBox,
      ),
    ).resolves.toBeNull();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it("lists every account and returns the chosen credential", async () => {
    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    await expect(
      chooseWebAuthnAccount(
        {
          relyingPartyId: "github.com",
          accounts: [
            { credentialId: "a", name: "alice@example.com" },
            { credentialId: "b", displayName: "Bob" },
          ],
        },
        mocks.showMessageBox,
      ),
    ).resolves.toBe("b");
    const options = mocks.showMessageBox.mock.calls[0][0];
    expect(options.buttons).toEqual([
      "alice@example.com",
      "Bob",
      "Claw.Browser.passkeyCancel",
    ]);
    expect(options.detail).toContain("github.com");
  });

  it("cancels on the cancel button and on dialog failure", async () => {
    mocks.showMessageBox.mockResolvedValue({ response: 2 });
    await expect(
      chooseWebAuthnAccount(
        {
          relyingPartyId: "github.com",
          accounts: [{ credentialId: "a" }, { credentialId: "b" }],
        },
        mocks.showMessageBox,
      ),
    ).resolves.toBeNull();

    mocks.showMessageBox.mockRejectedValue(new Error("no window"));
    await expect(
      chooseWebAuthnAccount(
        {
          relyingPartyId: "github.com",
          accounts: [{ credentialId: "a" }, { credentialId: "b" }],
        },
        mocks.showMessageBox,
      ),
    ).resolves.toBeNull();
  });
});
