import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { startLinuxDebAuthAgent } from "./linuxDebAuthAgent";

describe.skipIf(process.platform === "win32")("Linux update authorization agent", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("waits for the agent to register and stops it after installation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwax-agent-test-"));
    dirs.push(dir);
    const terminal = path.join(dir, "terminal");
    const agent = path.join(dir, "agent");
    const pidFile = path.join(dir, "pid");
    fs.writeFileSync(terminal, '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o700 });
    fs.writeFileSync(agent, `#!/bin/sh\necho $$ > "$NUWAX_AGENT_TEST_PID"\nexec 3>&-\ntrap 'exit 0' TERM\nwhile :; do sleep 0.1; done\n`, { mode: 0o700 });
    vi.stubEnv("DISPLAY", ":test");
    vi.stubEnv("NUWAX_AGENT_TEST_PID", pidFile);
    const find = (name: string) => ({ "x-terminal-emulator": terminal, pkttyagent: agent, mkfifo: "/usr/bin/mkfifo" })[name] ?? null;

    const handle = await startLinuxDebAuthAgent(find);
    expect(handle).not.toBeNull();
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    await handle!.dispose();
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("uses the existing desktop agent when terminal tools are missing", async () => {
    vi.stubEnv("DISPLAY", ":test");
    expect(await startLinuxDebAuthAgent(() => null)).toBeNull();
  });
});
