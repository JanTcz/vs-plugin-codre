import * as vscode from "vscode";
import { fileBlock, rangeLabel } from "./context";
import type Anthropic from "@anthropic-ai/sdk";
import { Llm, Msg } from "./llm";
import * as prompts from "./prompts";
import { Session } from "./session";

const USER: vscode.CommentAuthorInformation = { name: "Ty" };
const CLAUDE: vscode.CommentAuthorInformation = { name: "Claude" };

class Note implements vscode.Comment {
  mode = vscode.CommentMode.Preview;
  constructor(
    public body: string | vscode.MarkdownString,
    public author: vscode.CommentAuthorInformation,
  ) {}
}

interface ThreadState {
  messages: Msg[];
  busy?: boolean;
}

/**
 * Komentářová vlákna ukotvená k řádkům – jako review v PR. Explain na výběru otevře vlákno s vysvětlením,
 * do vlákna se dá odpovědět a pokračovat v diskusi s modelem. Evaluate a Refactor sem posílají shrnutí.
 */
export class Threads implements vscode.Disposable {
  private readonly controller: vscode.CommentController;
  private readonly states = new WeakMap<vscode.CommentThread, ThreadState>();

  constructor(
    private readonly session: Session,
    private readonly llm: Llm,
  ) {
    this.controller = vscode.comments.createCommentController("codre", "Codre");
    this.controller.options = { prompt: "Zeptej se Claude…", placeHolder: "Na co se chceš zeptat?" };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (doc) => (doc.uri.scheme === "file" ? [new vscode.Range(0, 0, Math.max(doc.lineCount - 1, 0), 0)] : []),
    };
  }

  dispose() {
    this.controller.dispose();
  }

  private create(doc: vscode.TextDocument, range: vscode.Range, label: string): vscode.CommentThread {
    const thread = this.controller.createCommentThread(doc.uri, range, []);
    thread.label = label;
    thread.canReply = true;
    thread.contextValue = "codre";
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return thread;
  }

  private context(doc: vscode.TextDocument): Anthropic.Beta.BetaTextBlockParam[] {
    const rel = this.session.rel(doc.uri) ?? doc.uri.fsPath;
    return [{ type: "text", text: fileBlock(rel, doc), cache_control: { type: "ephemeral" } }];
  }

  /** Explain na výběru: nové vlákno s vysvětlením od modelu. */
  async explain(doc: vscode.TextDocument, range: vscode.Range): Promise<void> {
    const label = rangeLabel(range);
    const thread = this.create(doc, range, `Explain ${label}`);
    const content = this.context(doc);
    const state: ThreadState = {
      messages: [{ role: "user", content: [...content, { type: "text", text: prompts.explainSelection(label) }] }],
    };
    this.states.set(thread, state);
    await this.respond(thread, state, doc.uri);
  }

  /** Prázdné vlákno pro otázku k výběru. */
  ask(doc: vscode.TextDocument, range: vscode.Range): void {
    const thread = this.create(doc, range, `Diskuse ${rangeLabel(range)}`);
    this.states.set(thread, { messages: [] });
  }

  /** Vlákno se shrnutím jiné akce (Evaluate, Refactor) – dá se na něj navázat diskusí. */
  post(doc: vscode.TextDocument, range: vscode.Range, label: string, taskPrompt: string, markdown: string): void {
    const thread = this.create(doc, range, label);
    const content = this.context(doc);
    this.states.set(thread, {
      messages: [
        { role: "user", content: [...content, { type: "text", text: taskPrompt }] },
        { role: "assistant", content: markdown },
      ],
    });
    thread.comments = [new Note(this.md(markdown, doc.uri), CLAUDE)];
  }

  /** Odpověď uživatele ve vlákně (tlačítko „Odeslat“). */
  async reply(reply: vscode.CommentReply): Promise<void> {
    const { thread, text } = reply;
    if (!text.trim()) return;
    let state = this.states.get(thread);
    if (!state) {
      state = { messages: [] };
      this.states.set(thread, state);
      thread.label = `Diskuse ${thread.range ? rangeLabel(thread.range) : ""}`;
      thread.canReply = true;
    }
    if (state.busy) {
      void vscode.window.showInformationMessage("Codre: počkej, až Claude dopíše odpověď.");
      return;
    }
    thread.comments = [...thread.comments, new Note(text, USER)];
    if (state.messages.length === 0) {
      // První otázka ve vlákně: přibal kontext souboru a vyznačený blok.
      const doc = await vscode.workspace.openTextDocument(thread.uri);
      const range = thread.range ?? new vscode.Range(0, 0, 0, 0);
      const content = this.context(doc);
      state.messages.push({
        role: "user",
        content: [...content, { type: "text", text: `${prompts.chatIntro(rangeLabel(range))}\n\n${text}` }],
      });
    } else {
      state.messages.push({ role: "user", content: text });
    }
    await this.respond(thread, state, thread.uri);
  }

  private async respond(thread: vscode.CommentThread, state: ThreadState, uri: vscode.Uri): Promise<void> {
    state.busy = true;
    const before = thread.comments;
    let last = 0;
    const show = (md: string, final: boolean) => {
      const now = Date.now();
      if (!final && now - last < 200) return;
      last = now;
      thread.comments = [...before, new Note(this.md(md || "_přemýšlím…_", uri), CLAUDE)];
    };
    show("", true);
    try {
      const answer = await this.llm.text({
        system: prompts.system(),
        messages: state.messages,
        onText: (md) => show(md, false),
        effort: "medium",
      });
      state.messages.push({ role: "assistant", content: answer });
      show(answer, true);
    } catch (err) {
      state.messages.pop(); // neúspěšnou otázku vrať, ať jde zopakovat
      thread.comments = [...before, new Note(`⚠️ ${(err as Error).message}`, CLAUDE)];
    } finally {
      state.busy = false;
    }
  }

  /** Markdown s klikacími odkazy L12 / L12-L40. */
  private md(text: string, uri: vscode.Uri): vscode.MarkdownString {
    const linked = text.replace(/(```[\s\S]*?```)|`?\bL(\d+)(?:\s*[-–]\s*L?(\d+))?\b`?/g, (m, code, a, b) => {
      if (code) return code;
      const args = encodeURIComponent(JSON.stringify([uri.toString(), Number(a), Number(b ?? a)]));
      return `[${m.replace(/`/g, "")}](command:codre.reveal?${args})`;
    });
    const md = new vscode.MarkdownString(linked);
    md.isTrusted = { enabledCommands: ["codre.reveal"] };
    return md;
  }
}
