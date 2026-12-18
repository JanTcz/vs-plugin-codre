import Anthropic from "@anthropic-ai/sdk";
import * as vscode from "vscode";
import { ClaudeCode } from "./claudeCode";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type Msg = Anthropic.Beta.BetaMessageParam;

const BETAS = ["server-side-fallback-2026-07-01"];
const SECRET_KEY = "codre.apiKey";

export interface CallOptions {
  system: string;
  messages: Msg[];
  /** Zavolá se s celým dosud vygenerovaným textem (pro průběžné vykreslování). */
  onText?: (full: string) => void;
  token?: vscode.CancellationToken;
  effort?: Effort;
}

/**
 * Tenká vrstva nad Claude API. Klient bere klíč z SecretStorage (příkaz „Nastavit API klíč“),
 * jinak ze standardního prostředí: ANTHROPIC_API_KEY nebo profil z `ant auth login`.
 */
export class Llm {
  private client?: Anthropic;
  readonly claudeCode: ClaudeCode;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    cwd: () => string,
  ) {
    this.claudeCode = new ClaudeCode(cwd);
    secrets.onDidChange((e) => {
      if (e.key === SECRET_KEY) this.client = undefined;
    });
  }

  async setApiKey(key: string | undefined): Promise<void> {
    if (key) await this.secrets.store(SECRET_KEY, key);
    else await this.secrets.delete(SECRET_KEY);
    this.client = undefined;
  }

  private async getClient(): Promise<Anthropic> {
    if (!this.client) {
      const key = await this.secrets.get(SECRET_KEY);
      this.client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
    }
    return this.client;
  }

  private config() {
    const c = vscode.workspace.getConfiguration("codre");
    return {
      model: c.get<string>("model") || "claude-opus-5-5",
      effort: (c.get<string>("effort") || "high") as Effort,
    };
  }

  /** Který backend použít: lokální Claude Code (výchozí, když je nainstalovaný), nebo přímo Claude API. */
  async backend(): Promise<"claude-code" | "api"> {
    const b = vscode.workspace.getConfiguration("codre").get<string>("backend") || "auto";
    if (b === "api" || b === "claude-code") return b;
    return (await this.claudeCode.bin()) ? "claude-code" : "api";
  }

  private async viaClaudeCode(opts: CallOptions, schema?: Record<string, unknown>): Promise<string> {
    const { model, effort } = this.config();
    return this.claudeCode.call({ ...opts, model, effort: opts.effort ?? effort }, schema);
  }

  /** Streamovaný textový (markdown) výstup. */
  async text(opts: CallOptions): Promise<string> {
    if ((await this.backend()) === "claude-code") return this.viaClaudeCode(opts);
    const msg = await this.run(opts);
    return textOf(msg);
  }

  /** Strukturovaný výstup podle JSON schématu (structured outputs). */
  async json<T>(opts: CallOptions & { schema: Record<string, unknown> }): Promise<T> {
    const raw =
      (await this.backend()) === "claude-code" ? await this.viaClaudeCode(opts, opts.schema) : textOf(await this.run(opts, opts.schema));
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new Error("Model nevrátil platný JSON.");
    }
  }

  private async run(opts: CallOptions, schema?: Record<string, unknown>): Promise<Anthropic.Beta.BetaMessage> {
    const client = await this.getClient();
    const { model, effort } = this.config();
    const stream = client.beta.messages.stream({
      model,
      max_tokens: 64000,
      betas: BETAS,
      fallbacks: "default",
      system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
      messages: opts.messages,
      output_config: schema
        ? { effort: opts.effort ?? effort, format: { type: "json_schema", schema } }
        : { effort: opts.effort ?? effort },
    });
    const sub = opts.token?.onCancellationRequested(() => stream.abort());
    if (opts.onText) {
      let full = "";
      stream.on("text", (delta) => {
        full += delta;
        opts.onText!(full);
      });
    }
    try {
      const msg = await stream.finalMessage();
      if (msg.stop_reason === "refusal") {
        throw new Error(`Model požadavek odmítl${msg.stop_details?.explanation ? `: ${msg.stop_details.explanation}` : "."}`);
      }
      if (msg.stop_reason === "max_tokens") {
        throw new Error("Odpověď byla useknuta (max_tokens).");
      }
      return msg;
    } catch (err) {
      throw new Error(describeError(err));
    } finally {
      sub?.dispose();
    }
  }
}

function textOf(msg: Anthropic.Beta.BetaMessage): string {
  return msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

const AUTH_HELP =
  "Chybí nebo neplatí přihlášení k Claude API. Spusť v terminálu `ant auth login` a znovu načti okno, nebo použij příkaz „Codre: Nastavit Anthropic API klíč“.";

/** Chyba přihlášení: z API (401) i z klienta, který nenašel žádné credentials. */
function isAuthError(err: unknown): boolean {
  if (err instanceof Anthropic.AuthenticationError) return true;
  return err instanceof Error && /could not resolve authentication method|api.?key|auth.?token/i.test(err.message) && !(err instanceof Anthropic.APIError && err.status !== undefined && err.status !== 401);
}

let authPromptShown = false;

function promptAuth() {
  if (authPromptShown) return;
  authPromptShown = true;
  void vscode.window
    .showWarningMessage("Codre: chybí přihlášení k Claude API.", "Nastavit API klíč", "Jak se přihlásit")
    .then((pick) => {
      authPromptShown = false;
      if (pick === "Nastavit API klíč") void vscode.commands.executeCommand("codre.setApiKey");
      if (pick === "Jak se přihlásit") {
        void vscode.window.showInformationMessage(
          "V terminálu spusť `ant auth login` (přihlášení do Claude Console v prohlížeči, bez klíče; CLI: brew install anthropics/tap/ant) a pak Developer: Reload Window. Nebo nastav API klíč z Claude Console příkazem „Codre: Nastavit Anthropic API klíč“.",
          { modal: true },
        );
      }
    });
}

function describeError(err: unknown): string {
  if (isAuthError(err)) {
    promptAuth();
    return AUTH_HELP;
  }
  if (err instanceof Anthropic.RateLimitError) return "Překročen limit požadavků – zkus to za chvíli.";
  if (err instanceof Anthropic.APIUserAbortError) return "Zrušeno.";
  if (err instanceof Anthropic.APIError) return `Chyba API ${err.status ?? ""}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}
