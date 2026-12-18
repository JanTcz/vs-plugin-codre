import { marked } from "marked";
import * as vscode from "vscode";
import { fileBlock, outline } from "./context";
import * as git from "./git";
import { Llm } from "./llm";
import * as prompts from "./prompts";
import { Session } from "./session";
import { EntryKind, sha1, Store } from "./store";

interface Section {
  title: string;
  markdown: string;
  stale?: boolean;
  streaming?: boolean;
  error?: string;
}

/**
 * Sidebar „Vysvětlení“: ukazuje k aktivnímu souboru jeho vysvětlení (Procházení) nebo vysvětlení změny (Změny)
 * a poslední hodnocení celého souboru. Výstupy se ukládají do Store a znovu se generují jen na požádání.
 */
export class Panel implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private uri?: vscode.Uri;
  private rel?: string;
  private sections: Partial<Record<"explain" | "evaluate", Section>> = {};
  private running = new Map<string, vscode.CancellationTokenSource>();

  constructor(
    private readonly session: Session,
    private readonly store: Store,
    private readonly llm: Llm,
  ) {
    session.onDidChange(() => void this.reload());
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    view.onDidChangeVisibility(() => view.visible && this.render());
    void this.show(vscode.window.activeTextEditor?.document.uri);
  }

  get currentUri(): vscode.Uri | undefined {
    return this.uri;
  }

  async show(uri: vscode.Uri | undefined): Promise<void> {
    if (!uri || uri.scheme !== "file") return;
    const rel = this.session.rel(uri);
    if (!rel) return;
    this.uri = uri;
    this.rel = rel;
    await this.reload();
    const auto = vscode.workspace.getConfiguration("codre").get<boolean>("autoExplain");
    if (auto && !this.sections.explain) void this.explain(false);
  }

  private async reload(): Promise<void> {
    this.sections = {};
    if (!this.rel || !this.uri) return this.render();
    const { kind } = this.explainKind();
    const [explain, evaluate] = await Promise.all([this.store.get(this.rel, kind), this.store.get(this.rel, "evaluate-file")]);
    const input = await this.input().catch(() => undefined);
    if (explain) {
      this.sections.explain = { title: kindTitle(kind), markdown: explain.markdown, stale: input ? explain.hash !== input.hash : false };
    }
    if (evaluate) {
      const docHash = input ? sha1(input.text) : undefined;
      this.sections.evaluate = { title: "Hodnocení souboru", markdown: evaluate.markdown, stale: docHash ? evaluate.hash !== docHash : false };
    }
    this.render();
  }

  private explainKind(): { kind: EntryKind; change?: git.ChangedFile } {
    const change = this.rel ? this.session.change(this.rel) : undefined;
    return change ? { kind: "explain-change", change } : { kind: "explain-file" };
  }

  /** Vstup pro vysvětlení – text souboru, případně diff; hash slouží k poznání zastaralého výstupu. */
  private async input(): Promise<{ text: string; diff?: string; hash: string; doc?: vscode.TextDocument }> {
    const { change } = this.explainKind();
    if (change?.status === "D") {
      const text = await git.showAt(this.session.cwd, this.session.base.ref, change.path);
      const diff = await this.session.diff(change);
      return { text, diff, hash: sha1(text, diff) };
    }
    const doc = await vscode.workspace.openTextDocument(this.uri!);
    const text = doc.getText();
    if (!change) return { text, hash: sha1(text), doc };
    const diff = change.status === "U" ? "(nový, dosud nesledovaný soubor – celý obsah je změna)" : await this.session.diff(change);
    return { text, diff, hash: sha1(text, diff), doc };
  }

  async explain(fresh: boolean): Promise<void> {
    if (!this.rel || !this.uri) {
      void vscode.window.showInformationMessage("Codre: otevři soubor z workspace.");
      return;
    }
    const rel = this.rel;
    const { kind } = this.explainKind();
    const input = await this.input();
    if (!fresh) {
      const cached = await this.store.get(rel, kind);
      if (cached && cached.hash === input.hash) return this.reload();
    }
    const parts: string[] = [];
    if (input.doc) {
      parts.push(fileBlock(rel, input.doc));
      const out = await outline(this.uri);
      if (out) parts.push(out);
    } else parts.push(`<file path="${rel}" deleted="true">\n${input.text}\n</file>`);
    if (input.diff) parts.push(`<diff base="${this.session.base.label}">\n${input.diff}\n</diff>`);

    await this.generate("explain", kindTitle(kind), rel, async (onText, token) => {
      const markdown = await this.llm.text({
        system: prompts.system(),
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: parts.join("\n\n"), cache_control: { type: "ephemeral" } },
              { type: "text", text: kind === "explain-change" ? prompts.explainChange : prompts.explainFile },
            ],
          },
        ],
        onText,
        token,
        effort: "medium",
      });
      await this.store.put({ path: rel, kind, hash: input.hash, markdown, model: modelName(), createdAt: new Date().toISOString() });
      return markdown;
    });
  }

  /** Zobrazí výsledek hodnocení celého souboru (volá ho Actions). */
  async showEvaluation(rel: string, run: (onText: (md: string) => void, token: vscode.CancellationToken) => Promise<string>) {
    await this.generate("evaluate", "Hodnocení souboru", rel, run);
  }

  private async generate(
    slot: "explain" | "evaluate",
    title: string,
    rel: string,
    run: (onText: (md: string) => void, token: vscode.CancellationToken) => Promise<string>,
  ): Promise<void> {
    const key = `${slot}:${rel}`;
    this.running.get(key)?.cancel();
    const cts = new vscode.CancellationTokenSource();
    this.running.set(key, cts);
    const visible = () => this.rel === rel;
    let last = 0;
    const update = (md: string, streaming: boolean) => {
      if (!visible()) return;
      this.sections[slot] = { title, markdown: md, streaming };
      const now = Date.now();
      if (!streaming || now - last > 120) {
        last = now;
        this.render();
      }
    };
    update("", true);
    try {
      const md = await run((md) => update(md, true), cts.token);
      update(md, false);
    } catch (err) {
      if (visible()) {
        this.sections[slot] = { title, markdown: "", error: (err as Error).message };
        this.render();
      }
    } finally {
      if (this.running.get(key) === cts) this.running.delete(key);
    }
  }

  private render(): void {
    if (!this.view) return;
    const change = this.rel ? this.session.change(this.rel) : undefined;
    const sections = (["explain", "evaluate"] as const)
      .map((k) => this.sections[k])
      .filter((s): s is Section => !!s)
      .map((s) => ({ ...s, html: linkify(marked.parse(s.markdown || "", { async: false }) as string) }));
    void this.view.webview.postMessage({
      type: "state",
      file: this.rel,
      mode: this.session.mode,
      change: change ? { status: change.status, base: this.session.base.label } : undefined,
      sections,
    });
  }

  private async onMessage(m: { cmd: string; line?: number; end?: number }) {
    switch (m.cmd) {
      case "explain":
        return this.explain(false);
      case "regenerate":
        return this.explain(true);
      case "evaluate":
        return vscode.commands.executeCommand("codre.evaluateFile", this.uri);
      case "refactor":
        return vscode.commands.executeCommand("codre.refactorFile", this.uri);
      case "reviewed":
        if (this.rel) {
          const change = this.session.change(this.rel);
          if (change) await this.session.toggleReviewed(change);
        }
        return;
      case "diff":
        if (this.rel) {
          const change = this.session.change(this.rel);
          if (change) return vscode.commands.executeCommand("codre.openDiff", { kind: "change", file: change });
        }
        return;
      case "stop":
        for (const c of this.running.values()) c.cancel();
        return;
      case "reveal":
        if (this.uri && m.line) {
          const start = new vscode.Position(m.line - 1, 0);
          const end = new vscode.Position((m.end ?? m.line) - 1, Number.MAX_SAFE_INTEGER);
          await vscode.window.showTextDocument(this.uri, { selection: new vscode.Range(start, end), preserveFocus: false });
        }
        return;
    }
  }
}

function kindTitle(kind: EntryKind): string {
  return kind === "explain-change" ? "Vysvětlení změny" : "Vysvětlení souboru";
}

function modelName(): string {
  return vscode.workspace.getConfiguration("codre").get<string>("model") || "claude-opus-5-5";
}

/** L12 / L12-L40 → klikací odkazy na řádky (mimo HTML tagy). */
function linkify(html: string): string {
  return html.replace(/(<[^>]+>)|\bL(\d+)(?:\s*[-–]\s*L?(\d+))?\b/g, (m, tag, a, b) =>
    tag ? tag : `<a href="#" class="line" data-line="${a}" data-end="${b ?? a}">${m}</a>`,
  );
}

function html(webview: vscode.Webview): string {
  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 12px 24px; line-height: 1.5; }
  .head { position: sticky; top: 0; background: var(--vscode-sideBar-background); padding: 8px 0; border-bottom: 1px solid var(--vscode-panel-border); z-index: 1; }
  .file { font-weight: 600; word-break: break-all; }
  .meta { opacity: .75; font-size: .9em; margin: 2px 0 6px; }
  .bar { display: flex; flex-wrap: wrap; gap: 4px; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 3px 8px; border-radius: 2px; cursor: pointer; font: inherit; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:hover { filter: brightness(1.15); }
  h2.sec { font-size: 1.05em; margin: 16px 0 4px; display: flex; gap: 8px; align-items: center; }
  .badge { font-size: .75em; font-weight: normal; padding: 1px 6px; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .badge.stale { background: var(--vscode-editorWarning-foreground); color: var(--vscode-editor-background); }
  .error { color: var(--vscode-errorForeground); }
  .empty { opacity: .75; margin-top: 16px; }
  a.line { color: var(--vscode-textLink-foreground); text-decoration: none; font-family: var(--vscode-editor-font-family); }
  a.line:hover { text-decoration: underline; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 8px; overflow-x: auto; }
  code { font-family: var(--vscode-editor-font-family); font-size: .95em; }
  .md h1, .md h2, .md h3 { font-size: 1em; margin: 12px 0 4px; }
  .cursor::after { content: "▍"; animation: blink 1s steps(2) infinite; }
  @keyframes blink { to { opacity: 0; } }
</style></head>
<body>
<div class="head"><div class="file" id="file">Otevři soubor</div><div class="meta" id="meta"></div><div class="bar" id="bar"></div></div>
<div id="body"></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const send = (cmd, extra) => vscode.postMessage({ cmd, ...extra });
  const btn = (label, cmd, primary) => { const b = document.createElement("button"); b.textContent = label; if (primary) b.className = "primary"; b.onclick = () => send(cmd); return b; };
  const STATUS = { M: "upraven", A: "přidán", D: "smazán", R: "přejmenován", U: "nový" };
  window.addEventListener("message", ({ data: s }) => {
    if (s.type !== "state") return;
    $("file").textContent = s.file || "Otevři soubor";
    $("meta").textContent = !s.file ? "" : s.change ? "Změna proti " + s.change.base + " · " + STATUS[s.change.status] : s.mode === "changes" ? "Beze změny – vysvětlení souboru" : "Procházení";
    const bar = $("bar"); bar.replaceChildren();
    const streaming = s.sections.some((x) => x.streaming);
    if (s.file) {
      const exp = s.sections.find((x) => x.title.startsWith("Vysvětlení"));
      if (streaming) bar.append(btn("■ Zastavit", "stop"));
      else bar.append(exp ? btn("↻ Znovu", "regenerate") : btn("✦ Vysvětlit", "explain", true));
      bar.append(btn("Ohodnotit", "evaluate"), btn("Refaktorovat", "refactor"));
      if (s.change) bar.append(btn("Diff", "diff"), btn("✓ Zreviewováno", "reviewed"));
    }
    const body = $("body"); body.replaceChildren();
    if (s.file && !s.sections.length) { const p = document.createElement("p"); p.className = "empty"; p.textContent = "Zatím bez vysvětlení."; body.append(p); }
    for (const sec of s.sections) {
      const h = document.createElement("h2"); h.className = "sec"; h.textContent = sec.title;
      if (sec.stale) { const b = document.createElement("span"); b.className = "badge stale"; b.textContent = "zastaralé"; h.append(b); }
      if (sec.streaming) { const b = document.createElement("span"); b.className = "badge"; b.textContent = "generuji…"; h.append(b); }
      const div = document.createElement("div"); div.className = "md" + (sec.streaming ? " cursor" : "");
      if (sec.error) { div.className = "error"; div.textContent = sec.error; } else div.innerHTML = sec.html;
      body.append(h, div);
    }
  });
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a.line");
    if (a) { e.preventDefault(); send("reveal", { line: +a.dataset.line, end: +a.dataset.end }); }
  });
</script></body></html>`;
}
