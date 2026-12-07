import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { PassThrough } from "stream";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));
vi.mock("child_process", () => mocks);
vi.mock("./linuxDebAuthDialog", () => ({ showLinuxAuthDialog: vi.fn() }));
import { startLinuxDebAuthAgent } from "./linuxDebAuthAgent";

const find = (name: string) => ({ script: "/usr/bin/script", pkttyagent: "/usr/bin/pkttyagent", mkfifo: "/usr/bin/mkfifo", cat: "/bin/cat" })[name] ?? null;
function child() {
  return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, kill: vi.fn() });
}

describe("Linux graphical authorization agent", () => {
  beforeEach(() => { mocks.spawn.mockReset(); mocks.spawnSync.mockReset().mockReturnValue({ status: 0 }); });

  it("registers before showing the password dialog and sends its answer only to polkit", async () => {
    const agent = child(), reader = child();
    mocks.spawn.mockReturnValueOnce(agent).mockReturnValueOnce(reader);
    let answer!: (value: string | null) => void;
    const dialog = { result: new Promise<string | null>((resolve) => { answer = resolve; }), close: vi.fn() };
    const show = vi.fn(() => dialog);
    const start = startLinuxDebAuthAgent(find, show);
    reader.emit("exit", 0);
    const handle = await start;
    expect(handle).not.toBeNull();
    expect(mocks.spawn.mock.calls[0][0]).toBe("/usr/bin/script");
    expect(mocks.spawn.mock.calls[0][1]).toContain("/dev/null");
    expect(show).not.toHaveBeenCalled();
    agent.stdout.write("Authenticating as: user\r\nPass");
    agent.stdout.write("word: ");
    expect(show).toHaveBeenCalledWith(0, undefined);
    answer("test-secret");
    await vi.waitFor(() => expect(agent.stdin.read()?.toString()).toBe("test-secret\n"));
    expect(handle!.canceled).toBe(false);
    await handle!.dispose();
    expect(agent.kill).toHaveBeenCalled();
  });

  it("closing the dialog cancels the system prompt", async () => {
    const agent = child(), reader = child();
    mocks.spawn.mockReturnValueOnce(agent).mockReturnValueOnce(reader);
    const start = startLinuxDebAuthAgent(find, () => ({ result: Promise.resolve(null), close: vi.fn() }));
    reader.emit("exit", 0);
    const handle = (await start)!;
    agent.stdout.write("Password: ");
    await vi.waitFor(() => expect(handle.canceled).toBe(true));
    expect(agent.stdin.read()?.toString()).toBe("\x03");
    await handle.dispose();
  });

  it("shows the system administrator selection before asking for a password", async () => {
    const agent = child(), reader = child();
    mocks.spawn.mockReturnValueOnce(agent).mockReturnValueOnce(reader);
    const show = vi.fn()
      .mockReturnValueOnce({ result: Promise.resolve("2"), close: vi.fn() })
      .mockReturnValueOnce({ result: Promise.resolve("secret"), close: vi.fn() });
    const start = startLinuxDebAuthAgent(find, show);
    reader.emit("exit", 0);
    const handle = (await start)!;
    agent.stdout.write("1. alice\r\n2. bob\r\nChoose identity to authenticate as (1-2): ");
    await vi.waitFor(() => expect(agent.stdin.read()?.toString()).toBe("2\n"));
    expect(handle.credentialSubmitted).toBe(false);
    expect(show.mock.calls[0][1]).toContain("2. bob");
    agent.stdout.write("Password: ");
    await vi.waitFor(() => expect(agent.stdin.read()?.toString()).toBe("secret\n"));
    expect(handle.credentialSubmitted).toBe(true);
    await handle.dispose();
  });

  it("falls back to the desktop agent when system tools are missing", async () => {
    expect(await startLinuxDebAuthAgent(() => null)).toBeNull();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("does not start an unregistered agent when its readiness reader fails", async () => {
    const agent = child(), reader = child();
    mocks.spawn.mockReturnValueOnce(agent).mockReturnValueOnce(reader);
    const start = startLinuxDebAuthAgent(find);
    reader.emit("exit", 1);
    await expect(start).rejects.toThrow("Cannot start system authorization agent");
    expect(agent.kill).toHaveBeenCalled();
  });
});
