import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { fileBlock, rangeLabel } from "./context";
import { Llm, Msg } from "./llm";
import { Opengrep, shortId } from "./opengrep";
import * as prompts from "./prompts";
import { Session } from "./session";

export const RULE_SCHEME = "codre-rule";
const MAX_ATTEMPTS = 3;

interface Draft {
  id: string;
  rule_yaml: string;
  explanation: string;
}

/**
 * „Zakázat tento vzor“: model z vybraného kódu napíše opengrep pravidlo, Codre ho ověří (musí zachytit výběr,
 * ukáže kolik dalších výskytů najde v repu) a po potvrzení ho uloží do `.codre/rules/<id>.yml`.
 */
export class Forbid implements vscode.Disposable {
  private readonly previews = new Map<string, string>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly session: Session,
    private readonly llm: Llm,
    private readonly og: Opengrep,
  ) {
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(RULE_SCHEME, {
        provideTextDocumentContent: (uri) => this.previews.get(uri.path) ?? "",
      }),
      vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new ForbidActions(), {
        providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
      }),
    );
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }

  async fromSelection(doc: vscode.TextDocument, range: vscode.Range, reasonHint?: string): Promise<void> {
    if (!(await this.og.bin())) {
      await this.og.offerInstall(true);
      return;
    }
    const reason = await vscode.window.showInputBox({
      title: `Zakázat vzor ${rangeLabel(range)}`,
      prompt: "Proč je tento vzor zakázaný? Pomůže to modelu vzor správně zobecnit (nepovinné).",
      value: reasonHint ?? "",
      ignoreFocusOut: true,
    });
    if (reason === undefined) return;
    const rel = this.session.rel(doc.uri);
    if (!rel) return;

    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Codre: píšu pravidlo opengrep", cancellable: true },
      (progress, token) => this.draft(doc, rel, range, reason, token, (m) => progress.report({ message: m })),
    ).then(undefined, (err: Error) => {
      void vscode.window.showErrorMessage(`Codre: ${err.message}`);
      return undefined;
    });
    if (!result) return;
    const { draft, total, files } = result;

    const id = slug(draft.id) || "codre-rule";
    const previewPath = `/${id}.yml`;
    this.previews.set(previewPath, draft.rule_yaml);
    await vscode.window.showTextDocument(vscode.Uri.from({ scheme: RULE_SCHEME, path: previewPath }), {
      viewColumn: vscode.ViewColumn.Beside,
      preview: true,
      preserveFocus: true,
    });
    const others = total - 1;
    const pick = await vscode.window.showInformationMessage(
      `Pravidlo „${id}“ zachytí vybraný kód${others > 0 ? ` a dalších ${others} výskytů (celkem ${files} souborů)` : " a jinde v repu nic"}.`,
      { modal: true, detail: draft.explanation },
      "Uložit pravidlo",
    );
    if (pick !== "Uložit pravidlo") return;

    const dir = this.og.rulesDir;
    await vscode.workspace.fs.createDirectory(dir);
    let name = id;
    for (let i = 2; fs.existsSync(path.join(dir.fsPath, `${name}.yml`)); i++) name = `${id}-${i}`;
    const target = vscode.Uri.joinPath(dir, `${name}.yml`);
    await vscode.workspace.fs.writeFile(target, Buffer.from(draft.rule_yaml, "utf8"));
    const count = await this.og.scanWorkspace();
    const open = await vscode.window.showInformationMessage(
      `Codre: pravidlo uloženo do .codre/rules/${name}.yml – v repu ${count} nálezů zakázaných vzorů.`,
      "Otevřít pravidlo",
      "Problems",
    );
    if (open === "Otevřít pravidlo") await vscode.window.showTextDocument(target);
    if (open === "Problems") await vscode.commands.executeCommand("workbench.actions.view.problems");
  }

  /** Smyčka model → opengrep: pravidlo musí jít načíst a zachytit výběr; chyby jdou zpět modelu. */
  private async draft(
    doc: vscode.TextDocument,
    rel: string,
    range: vscode.Range,
    reason: string,
    token: vscode.CancellationToken,
    report: (m: string) => void,
  ): Promise<{ draft: Draft; total: number; files: number } | undefined> {
    const messages: Msg[] = [
      {
        role: "user",
        content: [
          { type: "text", text: fileBlock(rel, doc), cache_control: { type: "ephemeral" } },
          { type: "text", text: prompts.forbid(rangeLabel(range), doc.getText(range), path.extname(rel), reason) },
        ],
      },
    ];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codre-rule-"));
    const ruleFile = path.join(tmp, "rule.yml");
    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (token.isCancellationRequested) return undefined;
        report(attempt === 1 ? "model navrhuje pravidlo…" : `oprava pravidla (pokus ${attempt}/${MAX_ATTEMPTS})…`);
        const draft = await this.llm.json<Draft>({
          system: prompts.system(),
          messages,
          schema: prompts.forbidSchema,
          token,
          effort: "high",
        });
        fs.writeFileSync(ruleFile, draft.rule_yaml);

        report("ověřuji pravidlo na vybraném kódu…");
        let problem: string | undefined;
        try {
          const res = await this.og.scan(ruleFile, [rel]);
          const errors = res.errors.filter((e) => (e.level ?? "error") === "error");
          const hit = res.results.some((r) => r.start.line <= range.end.line + 1 && r.end.line >= range.start.line + 1);
          if (errors.length) problem = `opengrep hlásí chybu pravidla:\n${errors.map((e) => e.long_msg || e.message || e.short_msg).join("\n")}`;
          else if (!hit) {
            const where = res.results.map((r) => `L${r.start.line}-L${r.end.line}`).join(", ") || "nic";
            problem = `Pravidlo nezachytilo vybraný kód (${rangeLabel(range)}). V souboru zachytilo: ${where}.`;
          }
        } catch (err) {
          problem = `opengrep pravidlo nenačetl: ${(err as Error).message}`;
        }

        if (!problem) {
          report("hledám výskyty v repozitáři…");
          const all = await this.og.scan(ruleFile, ["."]);
          return { draft, total: all.results.length, files: new Set(all.results.map((r) => r.path)).size };
        }
        messages.push(
          { role: "assistant", content: JSON.stringify(draft) },
          { role: "user", content: `${problem}\nOprav pravidlo a vrať ho znovu celé.` },
        );
      }
      throw new Error(`Pravidlo se nepodařilo sestavit ani na ${MAX_ATTEMPTS} pokusy.`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

/** Quick fix „Zakázat tento vzor“ u nálezů z Evaluate. */
class ForbidActions implements vscode.CodeActionProvider {
  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range, ctx: vscode.CodeActionContext): vscode.CodeAction[] {
    return ctx.diagnostics
      .filter((d) => d.source === "Codre")
      .map((d) => {
        const action = new vscode.CodeAction("Codre: zakázat tento vzor…", vscode.CodeActionKind.QuickFix);
        action.diagnostics = [d];
        action.command = {
          command: "codre.forbidPattern",
          title: "Zakázat vzor",
          arguments: [doc.uri, d.range, d.message.split("\n")[0]],
        };
        return action;
      });
  }
}

function slug(s: string): string {
  return shortId(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
