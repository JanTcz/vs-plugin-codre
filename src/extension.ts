import * as vscode from "vscode";
import { Actions } from "./actions";
import { Lenses } from "./codelens";
import { wholeLines } from "./context";
import { changeOf, FileTree } from "./fileTree";
import { Forbid } from "./forbid";
import { Llm } from "./llm";
import { Opengrep } from "./opengrep";
import { Panel } from "./panel";
import { Session } from "./session";
import { Store } from "./store";
import { Threads } from "./threads";

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return;

  const session = new Session(folder.uri, ctx.workspaceState);
  const store = new Store(folder.uri);
  await store.load();
  const llm = new Llm(ctx.secrets, () => folder.uri.fsPath);
  const panel = new Panel(session, store, llm);
  const threads = new Threads(session, llm);
  const og = new Opengrep(session, ctx.workspaceState);
  const forbid = new Forbid(session, llm, og);
  const actions = new Actions(session, store, llm, panel, threads, ctx.workspaceState, og);
  const tree = new FileTree(session, store);
  const lenses = new Lenses();

  const view = vscode.window.createTreeView("codre.files", { treeDataProvider: tree, showCollapseAll: true });
  tree.view = view;

  const cmd = (id: string, fn: (...args: any[]) => unknown) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));

  /** Cíl akce na výběru: z CodeLens přijde (uri, range), jinak aktivní editor a jeho výběr. */
  const selectionTarget = async (uri?: unknown, range?: unknown) => {
    if (uri instanceof vscode.Uri && range instanceof vscode.Range) {
      const doc = await vscode.workspace.openTextDocument(uri);
      return { doc, range: wholeLines(doc, range) };
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor) return undefined;
    return { doc: editor.document, range: wholeLines(editor.document, editor.selection) };
  };

  /** Cíl akce na souboru: předaná uri, aktivní editor, nebo soubor zobrazený v panelu. */
  const fileTarget = async (uri?: unknown) => {
    const u =
      uri instanceof vscode.Uri && uri.scheme === "file"
        ? uri
        : vscode.window.activeTextEditor?.document.uri.scheme === "file"
          ? vscode.window.activeTextEditor.document.uri
          : panel.currentUri;
    return u ? vscode.workspace.openTextDocument(u) : undefined;
  };

  ctx.subscriptions.push(
    view,
    threads,
    actions,
    og,
    forbid,
    vscode.window.registerWebviewViewProvider("codre.panel", panel, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, lenses),
    vscode.window.onDidChangeActiveTextEditor((e) => {
      if (e?.document.uri.scheme === "file") void panel.show(e.document.uri);
    }),
    vscode.workspace.onDidSaveTextDocument(() => {
      if (session.mode === "changes") void session.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("codre.codeLens")) lenses.refresh();
      if (e.affectsConfiguration("codre.baseRef")) void session.refresh();
    }),
  );

  // --- režimy a strom
  cmd("codre.modeBrowse", () => session.setMode("browse"));
  cmd("codre.modeChanges", () => session.setMode("changes"));
  cmd("codre.refreshFiles", async () => {
    await store.load();
    await session.refresh();
  });
  cmd("codre.setBaseRef", async () => {
    const current = vscode.workspace.getConfiguration("codre").get<string>("baseRef") || "";
    const value = await vscode.window.showInputBox({
      prompt: "Větev, tag nebo commit, proti kterému se ukazují změny (prázdné = automaticky main/master)",
      value: current,
    });
    if (value !== undefined) await vscode.workspace.getConfiguration("codre").update("baseRef", value.trim(), vscode.ConfigurationTarget.Workspace);
  });
  cmd("codre.toggleReviewed", async (node?: unknown) => {
    const file = changeOf(node) ?? (panel.currentUri && session.change(session.rel(panel.currentUri) ?? ""));
    if (file) await session.toggleReviewed(file);
  });
  cmd("codre.openDiff", async (node?: unknown) => {
    const file = changeOf(node);
    if (file) await actions.openDiff(file);
  });

  // --- soubor
  cmd("codre.explainFile", async (uri?: unknown) => {
    const doc = await fileTarget(uri);
    if (!doc) return;
    await vscode.commands.executeCommand("codre.panel.focus");
    await panel.show(doc.uri);
    await panel.explain(false);
  });
  cmd("codre.explainFileFresh", async (uri?: unknown) => {
    const doc = await fileTarget(uri);
    if (!doc) return;
    await panel.show(doc.uri);
    await panel.explain(true);
  });
  cmd("codre.evaluateFile", async (uri?: unknown) => {
    const doc = await fileTarget(uri);
    if (doc) await actions.evaluate(doc);
  });
  cmd("codre.refactorFile", async (uri?: unknown) => {
    const doc = await fileTarget(uri);
    if (doc) await actions.refactor(doc);
  });

  // --- výběr
  cmd("codre.explainSelection", async (uri?: unknown, range?: unknown) => {
    const t = await selectionTarget(uri, range);
    if (t) await threads.explain(t.doc, t.range);
  });
  cmd("codre.evaluateSelection", async (uri?: unknown, range?: unknown) => {
    const t = await selectionTarget(uri, range);
    if (t) await actions.evaluate(t.doc, t.range);
  });
  cmd("codre.refactorSelection", async (uri?: unknown, range?: unknown) => {
    const t = await selectionTarget(uri, range);
    if (t) await actions.refactor(t.doc, t.range);
  });
  cmd("codre.askSelection", async (uri?: unknown, range?: unknown) => {
    const t = await selectionTarget(uri, range);
    if (t) threads.ask(t.doc, t.range);
  });

  // --- vlákna, refaktoring, ostatní
  cmd("codre.chatReply", (reply: vscode.CommentReply) => threads.reply(reply));
  cmd("codre.deleteThread", (thread: vscode.CommentThread) => thread.dispose());
  cmd("codre.forbidPattern", async (uri?: unknown, range?: unknown, reason?: unknown) => {
    const t = await selectionTarget(uri, range);
    if (t) await forbid.fromSelection(t.doc, t.range, typeof reason === "string" ? reason : undefined);
  });
  cmd("codre.scanRules", async () => {
    og.resetBinary();
    const n = await og.scanWorkspace();
    if (og.hasRules()) void vscode.window.showInformationMessage(`Codre: ${n} nálezů zakázaných vzorů.`);
  });
  cmd("codre.gitnexusAnalyze", () => {
    const bin = vscode.workspace.getConfiguration("codre").get<string>("gitnexusPath") || "gitnexus";
    const term = vscode.window.createTerminal({ name: "GitNexus", cwd: session.cwd });
    term.show();
    term.sendText(`${bin} analyze`);
  });
  cmd("codre.clearDiagnostics", () => actions.diagnostics.clear());
  cmd("codre.reveal", async (uri: string, line: number, end: number) => {
    const range = new vscode.Range(line - 1, 0, (end || line) - 1, Number.MAX_SAFE_INTEGER);
    await vscode.window.showTextDocument(vscode.Uri.parse(uri), { selection: range });
  });
  cmd("codre.setApiKey", async () => {
    const key = await vscode.window.showInputBox({
      prompt: "Anthropic API klíč (prázdné = smazat a použít ANTHROPIC_API_KEY / `ant auth login`)",
      password: true,
      ignoreFocusOut: true,
    });
    if (key !== undefined) await llm.setApiKey(key.trim() || undefined);
  });

  await session.refresh();
  void og.scanOpen();
}

export function deactivate(): void {}
