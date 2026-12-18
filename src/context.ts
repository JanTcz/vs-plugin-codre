import * as vscode from "vscode";

/** Obsah s čísly řádků (1-based), aby model mohl přesně odkazovat. */
export function numbered(text: string, firstLine = 1): string {
  const lines = text.split("\n");
  const width = String(firstLine + lines.length - 1).length;
  return lines.map((l, i) => `${String(firstLine + i).padStart(width)}| ${l}`).join("\n");
}

export function fileBlock(rel: string, doc: vscode.TextDocument): string {
  return `<file path="${rel}" language="${doc.languageId}">\n${numbered(doc.getText())}\n</file>`;
}

const INTERESTING = new Set([
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
  vscode.SymbolKind.Enum,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Module,
  vscode.SymbolKind.Namespace,
]);

export async function symbols(uri: vscode.Uri): Promise<vscode.DocumentSymbol[]> {
  try {
    const res = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
      "vscode.executeDocumentSymbolProvider",
      uri,
    );
    return (res ?? []).filter((s): s is vscode.DocumentSymbol => "children" in s);
  } catch {
    return [];
  }
}

/** Osnova souboru z jazykového serveru – dává modelu spolehlivé hranice funkcí a tříd. */
export async function outline(uri: vscode.Uri): Promise<string> {
  const lines: string[] = [];
  const walk = (list: vscode.DocumentSymbol[], depth: number) => {
    for (const s of list) {
      if (INTERESTING.has(s.kind)) {
        lines.push(
          `${"  ".repeat(depth)}${vscode.SymbolKind[s.kind]} ${s.name} (L${s.range.start.line + 1}-L${s.range.end.line + 1})`,
        );
      }
      if (depth < 3) walk(s.children, depth + 1);
    }
  };
  walk(await symbols(uri), 0);
  return lines.length ? `<outline>\n${lines.join("\n")}\n</outline>` : "";
}

export function rangeLabel(range: vscode.Range): string {
  const a = range.start.line + 1;
  const b = range.end.line + 1;
  return a === b ? `L${a}` : `L${a}-L${b}`;
}

/** Výběr roztažený na celé řádky; prázdný výběr = aktuální řádek. */
export function wholeLines(doc: vscode.TextDocument, range: vscode.Range): vscode.Range {
  let end = range.end;
  if (end.character === 0 && end.line > range.start.line) end = end.translate(-1);
  return new vscode.Range(range.start.line, 0, end.line, doc.lineAt(end.line).text.length);
}
