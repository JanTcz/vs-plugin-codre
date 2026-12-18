import * as path from "path";
import * as vscode from "vscode";
import { fileBlock, outline, rangeLabel } from "./context";
import * as git from "./git";
import { Llm } from "./llm";
import { Panel } from "./panel";
import * as prompts from "./prompts";
import { Session } from "./session";
import { sha1, Store } from "./store";
import { Opengrep } from "./opengrep";
import { gatherRelated, offerGitnexusIndex } from "./related";
import { Threads } from "./threads";

export const BASE_SCHEME = "codre-base";

const SEVERITY = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};
const ICON = { error: "🔴", warning: "🟠", info: "🔵" };

/** Evaluate (nálezy jako diagnostiky) a Refactor (úpravy přes víc souborů v Refactor Preview). */
export class Actions implements vscode.Disposable {
  readonly diagnostics = vscode.languages.createDiagnosticCollection("codre");
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly session: Session,
    private readonly store: Store,
    private readonly llm: Llm,
    private readonly panel: Panel,
    private readonly threads: Threads,
    private readonly state: vscode.Memento,
    private readonly og: Opengrep,
  ) {
    this.disposables.push(
      this.diagnostics,
      vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, {
        provideTextDocumentContent: (uri) => (uri.query ? git.showAt(session.cwd, uri.query, uri.path.replace(/^\//, "")) : ""),
      }),
    );
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }

  private async request(doc: vscode.TextDocument, task: string, related = "") {
    const rel = this.session.rel(doc.uri) ?? doc.uri.fsPath;
    const out = await outline(doc.uri);
    const ctx = [fileBlock(rel, doc), out, this.og.promptBlock(doc.uri), related].filter(Boolean).join("\n\n");
    return {
      rel,
      messages: [
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: ctx, cache_control: { type: "ephemeral" as const } },
            { type: "text" as const, text: task },
          ],
        },
      ],
    };
  }

  // ---------------------------------------------------------------- Evaluate

  async evaluate(doc: vscode.TextDocument, range?: vscode.Range): Promise<void> {
    const scope = range ? `pouze blok ${rangeLabel(range)} (zbytek souboru je kontext)` : "celý soubor";
    const task = prompts.evaluate(scope);
    const { rel, messages } = await this.request(doc, task);
    const run = async (token?: vscode.CancellationToken) => {
      const ev = await this.llm.json<prompts.Evaluation>({ system: prompts.system(), messages, schema: prompts.evaluateSchema, token });
      this.setDiagnostics(doc, ev, range);
      return formatEvaluation(ev);
    };

    if (!range) {
      await vscode.commands.executeCommand("codre.panel.focus");
      if (this.panel.currentUri?.toString() !== doc.uri.toString()) await this.panel.show(doc.uri);
      await this.panel.showEvaluation(rel, async (_onText, token) => {
        const md = await run(token);
        await this.store.put({
          path: rel,
          kind: "evaluate-file",
          hash: sha1(doc.getText()),
          markdown: md,
          model: modelName(),
          createdAt: new Date().toISOString(),
        });
        return md;
      });
      return;
    }

    const md = await withProgress(`Hodnocení ${rangeLabel(range)}`, run);
    if (md !== undefined) this.threads.post(doc, range, `Hodnocení ${rangeLabel(range)}`, task, md);
  }

  private setDiagnostics(doc: vscode.TextDocument, ev: prompts.Evaluation, range?: vscode.Range) {
    const keep = range ? (this.diagnostics.get(doc.uri) ?? []).filter((d) => !range.intersection(d.range)) : [];
    const fresh = ev.findings.map((f) => {
      const start = clamp(f.start_line, doc) - 1;
      const end = clamp(Math.max(f.end_line, f.start_line), doc) - 1;
      const d = new vscode.Diagnostic(
        new vscode.Range(start, doc.lineAt(start).firstNonWhitespaceCharacterIndex, end, doc.lineAt(end).text.length),
        `${f.title}: ${f.detail}${f.suggestion ? `\n→ ${f.suggestion}` : ""}`,
        SEVERITY[f.severity] ?? vscode.DiagnosticSeverity.Information,
      );
      d.source = "Codre";
      return d;
    });
    this.diagnostics.set(doc.uri, [...keep, ...fresh]);
  }

  // ---------------------------------------------------------------- Refactor

  async refactor(doc: vscode.TextDocument, range?: vscode.Range): Promise<void> {
    const label = range ? rangeLabel(range) : path.basename(doc.fileName);
    const scope = range
      ? `blok ${rangeLabel(range)} v souboru ${this.session.rel(doc.uri) ?? doc.fileName}; úpravy jinde navrhni jen tehdy, když s blokem přímo souvisí`
      : `celý soubor ${this.session.rel(doc.uri) ?? doc.fileName}`;

    const result = await withProgress(`Refactor ${label}`, async (token, report) => {
      report("sbírám kontext");
      const related = await gatherRelated(this.session, doc, range, (m) => report(m));
      const task = prompts.refactor(scope, !!related.text);
      const { messages } = await this.request(doc, task, related.text);
      report(`čekám na model (${related.summary})`);
      const out = await this.llm.json<prompts.Refactor>({
        system: prompts.system(),
        messages,
        schema: prompts.refactorSchema,
        token,
        effort: "high",
      });
      return { out, task, related };
    });
    if (!result) return;
    const { out, task, related } = result;
    void offerGitnexusIndex(this.session, related.gitnexus, this.state);

    const rel = this.session.rel(doc.uri) ?? doc.fileName;
    const allowed = new Set([rel, ...related.files]);
    const { edit, failed, files, proposed } = await this.buildEdit(doc, rel, out.edits, allowed);
    const violations = await this.og.newViolations(proposed).catch(() => []);

    let md = `**${out.summary}**\n\n${out.rationale}`;
    md += `\n\n_Kontext: ${related.summary || "jen tento soubor"}._`;
    if (files.length > 1) md += `\n\nÚpravy zasahují do ${files.length} souborů: ${files.map((f) => `\`${f}\``).join(", ")}.`;
    if (failed.length) {
      md += `\n\n⚠️ ${failed.length} z ${out.edits.length} úprav nešlo použít (text nenalezen jednoznačně nebo soubor mimo kontext): ${[
        ...new Set(failed.map((f) => `\`${f.path || rel}\``)),
      ].join(", ")}.`;
    }
    if (violations.length) {
      md += `\n\n🚫 **Návrh by přidal ${violations.length} porušení zakázaných vzorů** – zvaž ho před použitím upravit:\n${violations
        .map((v) => `- \`${v.path}\` [${v.id}] ${v.message}`)
        .join("\n")}`;
    }
    this.threads.post(doc, range ?? new vscode.Range(0, 0, 0, 0), `Refactor ${range ? rangeLabel(range) : "souboru"}`, task, md);

    if (edit.size === 0) {
      void vscode.window.showInformationMessage("Codre: model nenavrhl žádné použitelné úpravy – zdůvodnění je ve vlákně.");
      return;
    }
    // Každá úprava vyžaduje potvrzení → VS Code otevře Refactor Preview (diff po souborech, jde odškrtat).
    await vscode.workspace.applyEdit(edit, { isRefactoring: true });
  }

  private async buildEdit(
    doc: vscode.TextDocument,
    rel: string,
    edits: prompts.Refactor["edits"],
    allowed: Set<string>,
  ): Promise<{ edit: vscode.WorkspaceEdit; failed: prompts.Refactor["edits"]; files: string[]; proposed: Map<string, string> }> {
    const edit = new vscode.WorkspaceEdit();
    const failed: prompts.Refactor["edits"] = [];
    const byFile = new Map<string, prompts.Refactor["edits"]>();
    for (const e of edits) {
      const p = normalizePath(e.path) || rel;
      if (!allowed.has(p)) {
        failed.push(e);
        continue;
      }
      byFile.set(p, [...(byFile.get(p) ?? []), e]);
    }
    const files: string[] = [];
    const proposed = new Map<string, string>();
    for (const [p, list] of byFile) {
      const target = p === rel ? doc : await vscode.workspace.openTextDocument(this.session.abs(p)).then(undefined, () => undefined);
      if (!target) {
        failed.push(...list);
        continue;
      }
      const text = target.getText();
      const eol = target.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
      const taken: [number, number][] = [];
      const replaced: [number, number, string][] = [];
      let applied = 0;
      for (const e of list) {
        const find = e.find.replace(/\r?\n/g, eol);
        const at = text.indexOf(find);
        const overlaps = taken.some(([a, b]) => at < b && at + find.length > a);
        if (!find || at < 0 || text.indexOf(find, at + 1) >= 0 || overlaps) {
          failed.push(e);
          continue;
        }
        taken.push([at, at + find.length]);
        replaced.push([at, at + find.length, e.replace.replace(/\r?\n/g, eol)]);
        const range = new vscode.Range(target.positionAt(at), target.positionAt(at + find.length));
        edit.replace(target.uri, range, e.replace.replace(/\r?\n/g, eol), {
          label: p === rel ? "Refactor" : `Refactor – ${p}`,
          needsConfirmation: true,
        });
        applied++;
      }
      if (applied) {
        files.push(p);
        // Obsah souboru po úpravách (od konce, ať offsety platí) – pro kontrolu zakázaných vzorů.
        let next = text;
        for (const [a, b, r] of [...replaced].sort((x, y) => y[0] - x[0])) next = next.slice(0, a) + r + next.slice(b);
        proposed.set(p, next);
      }
    }
    return { edit, failed, files, proposed };
  }

  // ---------------------------------------------------------------- Diff proti základu

  async openDiff(file: git.ChangedFile): Promise<void> {
    const ref = this.session.base.ref;
    const left = vscode.Uri.from({
      scheme: BASE_SCHEME,
      path: "/" + (file.oldPath ?? file.path),
      query: file.status === "A" || file.status === "U" ? "" : ref,
    });
    const right =
      file.status === "D"
        ? vscode.Uri.from({ scheme: BASE_SCHEME, path: "/" + file.path, query: "" })
        : this.session.abs(file.path);
    await vscode.commands.executeCommand(
      "vscode.diff",
      left,
      right,
      `${path.basename(file.path)} (${this.session.base.label} ↔ pracovní kopie)`,
    );
  }
}

function normalizePath(p: string): string {
  return p.trim().replace(/^\.\//, "").replace(/\\/g, "/");
}

function formatEvaluation(ev: prompts.Evaluation): string {
  const lines = [`**Skóre: ${ev.score}/10** — ${ev.summary}`];
  if (ev.findings.length) {
    lines.push("", "#### Nálezy");
    for (const f of [...ev.findings].sort((a, b) => order(a.severity) - order(b.severity) || a.start_line - b.start_line)) {
      const loc = f.start_line === f.end_line ? `L${f.start_line}` : `L${f.start_line}-L${f.end_line}`;
      lines.push(`- ${ICON[f.severity] ?? ""} **${f.title}** (${loc}) — ${f.detail}${f.suggestion ? `  \n  → ${f.suggestion}` : ""}`);
    }
  } else lines.push("", "Bez nálezů.");
  if (ev.alternatives.trim()) lines.push("", "#### Lepší konstrukce", ev.alternatives);
  return lines.join("\n");
}

function order(s: string) {
  return s === "error" ? 0 : s === "warning" ? 1 : 2;
}

function clamp(line: number, doc: vscode.TextDocument): number {
  return Math.min(Math.max(1, Math.round(line) || 1), doc.lineCount);
}

function modelName(): string {
  return vscode.workspace.getConfiguration("codre").get<string>("model") || "claude-opus-5-5";
}

async function withProgress<T>(
  title: string,
  run: (token: vscode.CancellationToken, report: (message: string) => void) => Promise<T>,
): Promise<T | undefined> {
  try {
    return await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Codre: ${title}`, cancellable: true },
      (progress, token) => run(token, (message) => progress.report({ message })),
    );
  } catch (err) {
    void vscode.window.showErrorMessage(`Codre: ${(err as Error).message}`);
    return undefined;
  }
}
