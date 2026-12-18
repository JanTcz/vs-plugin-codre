import { createHash } from "crypto";
import * as vscode from "vscode";

export type EntryKind = "explain-file" | "explain-change" | "evaluate-file";

export interface Entry {
  path: string;
  kind: EntryKind;
  /** Hash vstupu (obsah souboru, u změn i diff) – při neshodě je záznam zastaralý. */
  hash: string;
  markdown: string;
  model: string;
  createdAt: string;
}

export function sha1(...parts: string[]): string {
  const h = createHash("sha1");
  for (const p of parts) h.update(p).update("\0");
  return h.digest("hex");
}

/**
 * Trvalé výstupy v `<workspace>/.codre/cache/*.json`. Dají se commitnout a sdílet s týmem,
 * nebo přidat do .gitignore – podle toho, jestli mají sloužit jako dokumentace.
 */
export class Store {
  private readonly dir: vscode.Uri;
  private index = new Set<string>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(root: vscode.Uri) {
    this.dir = vscode.Uri.joinPath(root, ".codre", "cache");
  }

  async load(): Promise<void> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(this.dir);
      this.index = new Set(entries.map(([name]) => name.replace(/\.json$/, "")));
    } catch {
      this.index = new Set();
    }
  }

  private key(path: string, kind: EntryKind) {
    return sha1(path, kind).slice(0, 20);
  }

  has(path: string, kind: EntryKind): boolean {
    return this.index.has(this.key(path, kind));
  }

  async get(path: string, kind: EntryKind): Promise<Entry | undefined> {
    const key = this.key(path, kind);
    if (!this.index.has(key)) return undefined;
    try {
      const data = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(this.dir, `${key}.json`));
      return JSON.parse(Buffer.from(data).toString("utf8")) as Entry;
    } catch {
      return undefined;
    }
  }

  async put(entry: Entry): Promise<void> {
    const key = this.key(entry.path, entry.kind);
    await vscode.workspace.fs.createDirectory(this.dir);
    await vscode.workspace.fs.writeFile(
      vscode.Uri.joinPath(this.dir, `${key}.json`),
      Buffer.from(JSON.stringify(entry, null, 2), "utf8"),
    );
    this.index.add(key);
    this.changed.fire();
  }
}
