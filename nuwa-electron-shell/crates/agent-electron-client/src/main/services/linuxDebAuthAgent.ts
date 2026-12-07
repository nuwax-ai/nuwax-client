/** A process-scoped polkit agent makes authorization visible on the current X display. */
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// pkttyagent needs a controlling terminal. The FIFO closes only after polkit has
// registered the agent; launching pkexec before that would use another session's agent.
const AGENT_SCRIPT = `
dir=$1
parent=$2
agent_command=$3
mkfifo "$dir/ready" || exit 1
"$agent_command" --process "$parent" --notify-fd 3 3>"$dir/ready" &
agent=$!
cat "$dir/ready" >/dev/null
if kill -0 "$agent" 2>/dev/null; then
  : > "$dir/registered"
  while kill -0 "$agent" 2>/dev/null && kill -0 "$parent" 2>/dev/null && [ ! -e "$dir/stop" ]; do sleep 0.2; done
  kill "$agent" 2>/dev/null || :
fi
wait "$agent" 2>/dev/null || :
: > "$dir/stopped"
if ! kill -0 "$parent" 2>/dev/null; then rm -rf -- "$dir"; fi
`;

export interface LinuxDebAuthAgent {
  dispose(): Promise<void>;
}

async function waitForFile(file: string, timeoutMs: number, abortFile?: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    if (abortFile && fs.existsSync(abortFile)) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fs.existsSync(file);
}

/** Return null when the optional terminal tools are unavailable. */
export async function startLinuxDebAuthAgent(
  findCommand: (name: string) => string | null,
): Promise<LinuxDebAuthAgent | null> {
  const terminal = findCommand("x-terminal-emulator");
  const agent = findCommand("pkttyagent");
  if (!terminal || !agent || !findCommand("mkfifo") || !process.env.DISPLAY) return null;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwax-polkit-"));
  const stopped = path.join(dir, "stopped");
  const stop = () => fs.writeFileSync(path.join(dir, "stop"), "");
  const cleanupLater = () => {
    // A terminal that delegates startup can appear after our startup deadline.
    // The stop marker tells it to exit; eventually remove its private directory.
    const timer = setTimeout(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }, 30_000);
    timer.unref();
  };
  try {
    const child = spawn(terminal, ["-e", "/bin/sh", "-c", AGENT_SCRIPT, "nuwax-auth", dir, String(process.pid), agent], {
      stdio: "ignore",
      detached: true,
    });
    // Some terminals delegate the window to an existing process and exit immediately.
    // Registration, rather than the terminal process exit, is the readiness signal.
    child.on("error", () => {});
    child.unref();
    const registered = await waitForFile(path.join(dir, "registered"), 10_000, stopped);
    if (!registered || fs.existsSync(stopped)) throw new Error("Cannot start the system authorization terminal");
    return {
      async dispose() {
        stop();
        if (await waitForFile(stopped, 2_000)) fs.rmSync(dir, { recursive: true, force: true });
        else cleanupLater();
      },
    };
  } catch (error) {
    stop();
    if (await waitForFile(stopped, 2_000)) fs.rmSync(dir, { recursive: true, force: true });
    else cleanupLater();
    throw error;
  }
}
