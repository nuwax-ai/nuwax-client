/** Bind a polkit agent to this process and present its prompts in a local dialog. */
import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { showLinuxAuthDialog, type LinuxAuthDialog } from "./linuxDebAuthDialog";

export interface LinuxDebAuthAgent {
  readonly canceled: boolean;
  readonly credentialSubmitted: boolean;
  dispose(): Promise<void>;
}

function quote(value: string): string { return `'${value.replace(/'/g, "'\\''")}'`; }

/** No graphical terminal is opened. `script` supplies the controlling PTY required by pkttyagent. */
export async function startLinuxDebAuthAgent(
  findCommand: (name: string) => string | null,
  showDialog: (attempt: number, identityPrompt?: string) => LinuxAuthDialog = showLinuxAuthDialog,
): Promise<LinuxDebAuthAgent | null> {
  const script = findCommand("script");
  const agentCommand = findCommand("pkttyagent");
  const mkfifo = findCommand("mkfifo");
  const cat = findCommand("cat");
  if (!script || !agentCommand || !mkfifo || !cat) return null;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwax-polkit-"));
  const fifo = path.join(dir, "ready");
  const made = spawnSync(mkfifo, [fifo], { stdio: "ignore" });
  if (made.status !== 0) { fs.rmSync(dir, { recursive: true, force: true }); throw new Error("Cannot prepare polkit agent"); }
  // The shell redirects fd 3 inside script's PTY child. The FIFO closes when
  // pkttyagent has registered, without exposing credentials through files.
  const command = `stty -echo || exit 1
${quote(agentCommand)} --process ${process.pid} --notify-fd 3 3>${quote(fifo)} &
agent=$!
(while kill -0 ${process.pid} 2>/dev/null; do sleep 2; done; kill "$agent" 2>/dev/null || :) &
guard=$!
wait "$agent"; code=$?
kill "$guard" 2>/dev/null || :
if ! kill -0 ${process.pid} 2>/dev/null; then rm -rf -- ${quote(dir)}; fi
exit "$code"`;
  const child = spawn(script, ["-q", "-f", "-c", command, "/dev/null"], {
    stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" },
  });
  const reader = spawn(cat, [fifo], { stdio: "ignore" });
  let canceled = false;
  let credentialSubmitted = false;
  let disposed = false;
  let activeDialog: LinuxAuthDialog | undefined;
  let prompt = "";
  let prompting = false;
  let passwordAttempts = 0;
  const cancel = () => {
    if (disposed) return;
    canceled = true;
    if (!child.stdin.destroyed) child.stdin.write("\x03");
  };
  child.stdout.on("data", (chunk: Buffer) => {
    // PTY echo is disabled before the agent starts. Never log its output or answers.
    prompt = (prompt + chunk.toString("utf8")).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").slice(-8192);
    if (prompting || disposed) return;
    const identity = /choose identity[^\n]*:\s*$/i.test(prompt);
    if (!identity && !/(?:password|passphrase|verification code|otp):\s*$/i.test(prompt)) return;
    const systemPrompt = identity ? prompt.trim() : undefined;
    prompt = "";
    prompting = true;
    let dialog: LinuxAuthDialog;
    try { dialog = showDialog(identity ? 0 : passwordAttempts++, systemPrompt); }
    catch { prompting = false; cancel(); return; }
    activeDialog = dialog;
    void dialog.result.then((answer) => {
      if (activeDialog === dialog) activeDialog = undefined;
      if (disposed) return;
      if (answer === null || /[\r\n]/.test(answer)) cancel();
      else if (!child.stdin.destroyed) {
        if (!identity) credentialSubmitted = true;
        child.stdin.write(`${answer}\n`);
      }
      prompting = false;
    }).catch(cancel);
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.once("exit", () => activeDialog?.close());
  const registered = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timeout); resolve(ok); } };
    const timeout = setTimeout(() => finish(false), 10_000);
    reader.once("error", () => finish(false));
    // A failed agent also closes fd 3. Give its script wrapper time to exit
    // before treating EOF as successful registration.
    reader.once("exit", (code) => {
      if (code !== 0) return finish(false);
      setTimeout(() => finish(child.exitCode === null), 100);
    });
    child.once("error", () => finish(false));
    child.once("exit", () => finish(false));
  });
  if (!registered) {
    disposed = true;
    reader.kill(); child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error("Cannot start system authorization agent");
  }
  return {
    get canceled() { return canceled; },
    get credentialSubmitted() { return credentialSubmitted; },
    async dispose() {
      disposed = true;
      activeDialog?.close();
      reader.kill(); child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
