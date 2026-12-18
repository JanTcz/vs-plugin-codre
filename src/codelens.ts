import * as vscode from "vscode";
import { symbols } from "./context";

const KINDS = new Set([
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Struct,
]);

/** „Vysvětlit · Ohodnotit · Zeptat se“ nad funkcemi a třídami (dvě úrovně zanoření). */
export class Lenses implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  refresh() {
    this.emitter.fire();
  }

  async provideCodeLenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    if (doc.uri.scheme !== "file" || !vscode.workspace.getConfiguration("codre").get<boolean>("codeLens")) return [];
    const lenses: vscode.CodeLens[] = [];
    const walk = (list: vscode.DocumentSymbol[], depth: number) => {
      for (const s of list) {
        if (KINDS.has(s.kind) && s.range.end.line > s.range.start.line) {
          const at = new vscode.Range(s.range.start, s.range.start);
          const args = [doc.uri, s.range];
          lenses.push(
            new vscode.CodeLens(at, { title: "Vysvětlit", command: "codre.explainSelection", arguments: args }),
            new vscode.CodeLens(at, { title: "Ohodnotit", command: "codre.evaluateSelection", arguments: args }),
            new vscode.CodeLens(at, { title: "Zeptat se", command: "codre.askSelection", arguments: args }),
          );
        }
        if (depth < 1) walk(s.children, depth + 1);
      }
    };
    walk(await symbols(doc.uri), 0);
    return lenses;
  }
}
