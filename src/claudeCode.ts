import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { CallOptions, Msg } from "./llm";

/**
 * Backend přes lokální Claude Code (`claude -p`): používá přihlášení Claude Code (předplatné),
 * žádný API klíč. Nástroje i MCP servery jsou vypnuté – model dostane jen to, co mu Codre pošle.
 */
export class ClaudeCode {
  private binary?: string | null;

  constructor(private readonly cwd: () => string) {}

  async bin(): Promise<string | undefined> {
    if (this.binary !== undefined) return this.binary ?? undefined;
    const configured = vscode.workspace.getConfiguration("codre").get<string>("claudePath");
    const candidates = [configured, "claude", path.join(os.homedir(), ".local", "bin", "claude"), path.join(os.homedir(), ".claude", "local", "claude")].filter(
      (c): c is string => !!c,
    );
    for (const c of candidates) {
      if (c.includes(path.sep) && !fs.existsSync(c)) continue;
      if (await run(c, ["--version"]).then(() => true, () => false)) {
        this.binary = c;
        return c;
      }
    }
    this.binary = null;
    return undefined;
  }

  async call(opts: CallOptions & { model: string; effort: string }, schema?: Record<string, unknown>): Promise<string> {
    const bin = await this.bin();
    if (!bin) throw new Error("Claude Code (claude) nebyl nalezen – nastav codre.claudePath, nebo přepni codre.backend na api.");
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--system-prompt",
      opts.system,
      "--model",
      opts.model,
      "--effort",
      opts.effort,
    ];
    if (opts.onText && !schema) args.push("--include-partial-messages");
    if (schema) args.push("--json-schema", JSON.stringify(schema));

    return new Promise<string>((resolve, reject) => {
      const child = spawn(bin, args, { cwd: this.cwd(), env: process.env, stdio: ["pipe", "pipe", "pipe"] });
      const sub = opts.token?.onCancellationRequested(() => child.kill());
      let buf = "";
      let full = "";
      let stderr = "";
      let result: { is_error?: boolean; result?: string; structured_output?: unknown; subtype?: string } | undefined;

      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let ev: any;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev.type === "stream_event" && ev.event?.type === "content_block_delta" && ev.event.delta?.type === "text_delta") {
            full += ev.event.delta.text;
            opts.onText?.(full);
          } else if (ev.type === "result") {
            result = ev;
          }
        }
      });
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("error", (err) => {
        sub?.dispose();
        reject(err);
      });
      child.on("close", (code) => {
        sub?.dispose();
        if (opts.token?.isCancellationRequested) return reject(new Error("Zrušeno."));
        if (!result) return reject(new Error(explain(stderr, code)));
        if (result.is_error) return reject(new Error(explain(result.result ?? stderr, code)));
        if (schema) {
          resolve(result.structured_output !== undefined ? JSON.stringify(result.structured_output) : (result.result ?? ""));
        } else resolve(result.result ?? full);
      });
      child.stdin.end(prompt(opts.messages));
    });
  }
}

/** Konverzaci (vlákna) převede na jeden prompt – Claude Code v režimu -p dostává jednu zprávu. */
function prompt(messages: Msg[]): string {
  const text = (m: Msg) =>
    typeof m.content === "string"
      ? m.content
      : (m.content ?? [])
          .map((b) => (b.type === "text" ? b.text : ""))
          .filter(Boolean)
          .join("\n\n");
  if (messages.length === 1) return text(messages[0]);
  const turns = messages.map((m) => `<${m.role}>\n${text(m)}\n</${m.role}>`).join("\n\n");
  return `Toto je dosavadní průběh rozhovoru:\n\n<conversation>\n${turns}\n</conversation>\n\nOdpověz na poslední zprávu uživatele.`;
}

function explain(msg: string, code: number | null): string {
  const m = msg.trim();
  if (/login|log in|authenticat|not logged|\/login/i.test(m)) return "Claude Code není přihlášený – v terminálu spusť `claude` a přihlas se přes /login.";
  return m ? `Claude Code: ${m.slice(0, 500)}` : `Claude Code skončil s kódem ${code}.`;
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(String(code)))));
  });
}
