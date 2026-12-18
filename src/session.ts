import * as vscode from "vscode";
import * as git from "./git";
import { sha1 } from "./store";

export type Mode = "browse" | "changes";

/**
 * Sdílený stav: režim, kořen workspace, základ pro změny, seznam změněných souborů a stav „zreviewováno“.
 * Zatím pracuje jen s první složkou workspace.
 */
export class Session {
  mode: Mode;
  base = { ref: "HEAD", label: "HEAD" };
  changes: git.ChangedFile[] = [];
  repo = false;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(
    readonly root: vscode.Uri,
    private readonly state: vscode.Memento,
  ) {
    this.mode = state.get<Mode>("codre.mode", "browse");
    void vscode.commands.executeCommand("setContext", "codre.mode", this.mode);
  }

  get cwd(): string {
    return this.root.fsPath;
  }

  rel(uri: vscode.Uri): string | undefined {
    if (uri.scheme !== "file") return undefined;
    const r = vscode.workspace.asRelativePath(uri, false);
    return r === uri.fsPath ? undefined : r;
  }

  abs(rel: string): vscode.Uri {
    return vscode.Uri.joinPath(this.root, rel);
  }

  async setMode(mode: Mode): Promise<void> {
    this.mode = mode;
    await this.state.update("codre.mode", mode);
    await vscode.commands.executeCommand("setContext", "codre.mode", mode);
    await this.refresh();
  }

  async refresh(): Promise<void> {
    this.repo = await git.isRepo(this.cwd);
    if (this.repo && this.mode === "changes") {
      const configured = vscode.workspace.getConfiguration("codre").get<string>("baseRef") || "";
      try {
        this.base = await git.resolveBase(this.cwd, configured);
        this.changes = await git.changedFiles(this.cwd, this.base.ref);
      } catch (err) {
        this.changes = [];
        void vscode.window.showErrorMessage(`Codre: ${(err as Error).message}`);
      }
    }
    this.changed.fire();
  }

  change(rel: string): git.ChangedFile | undefined {
    return this.mode === "changes" ? this.changes.find((c) => c.path === rel) : undefined;
  }

  async diff(file: git.ChangedFile): Promise<string> {
    return git.fileDiff(this.cwd, this.base.ref, file);
  }

  // --- zreviewováno: klíčem je base + cesta, hodnotou hash diffu; když se diff změní, stav se zruší ---

  private reviewKey(rel: string) {
    return `codre.reviewed:${this.base.ref}:${rel}`;
  }

  async isReviewed(file: git.ChangedFile): Promise<boolean> {
    const stored = this.state.get<string>(this.reviewKey(file.path));
    if (!stored) return false;
    return stored === (await this.diffHash(file));
  }

  async toggleReviewed(file: git.ChangedFile): Promise<void> {
    const reviewed = await this.isReviewed(file);
    await this.state.update(this.reviewKey(file.path), reviewed ? undefined : await this.diffHash(file));
    this.changed.fire();
  }

  private async diffHash(file: git.ChangedFile): Promise<string> {
    if (file.status === "U") {
      const bytes = await vscode.workspace.fs.readFile(this.abs(file.path)).then(
        (b) => Buffer.from(b).toString("utf8"),
        () => "",
      );
      return sha1(bytes);
    }
    return sha1(await this.diff(file));
  }
}
