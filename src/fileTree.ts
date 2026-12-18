import * as path from "path";
import * as vscode from "vscode";
import * as git from "./git";
import { Session } from "./session";
import { Store } from "./store";

type Node =
  | { kind: "dir"; path: string; children: Map<string, Node> }
  | { kind: "file"; path: string }
  | { kind: "change"; file: git.ChangedFile };

const STATUS_LABEL: Record<git.ChangeStatus, string> = {
  M: "upraven",
  A: "přidán",
  D: "smazán",
  R: "přejmenován",
  U: "nový",
};

/** Strom souborů: v režimu Procházení celý repozitář, v režimu Změny jen změněné soubory. */
export class FileTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private browseRoot?: Node & { kind: "dir" };
  view?: vscode.TreeView<Node>;

  constructor(
    private readonly session: Session,
    private readonly store: Store,
  ) {
    session.onDidChange(() => {
      this.browseRoot = undefined;
      this.emitter.fire(undefined);
      void this.updateDescription();
    });
    store.onDidChange(() => this.emitter.fire(undefined));
  }

  private async updateDescription() {
    if (!this.view) return;
    if (this.session.mode === "browse") {
      this.view.description = "Procházení";
      this.view.message = this.session.repo ? undefined : "Workspace není git repozitář – seznam souborů je omezený.";
      return;
    }
    const total = this.session.changes.length;
    let done = 0;
    for (const c of this.session.changes) if (await this.session.isReviewed(c)) done++;
    this.view.description = `Změny proti ${this.session.base.label} · ${done}/${total}`;
    this.view.message = total === 0 ? "Žádné změny proti základu." : undefined;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      if (this.session.mode === "changes") return this.session.changes.map((file) => ({ kind: "change", file }));
      return sortNodes([...(await this.loadBrowse()).children.values()]);
    }
    return node.kind === "dir" ? sortNodes([...node.children.values()]) : [];
  }

  private async loadBrowse(): Promise<Node & { kind: "dir" }> {
    if (this.browseRoot) return this.browseRoot;
    let files: string[];
    if (this.session.repo) files = await git.listFiles(this.session.cwd);
    else {
      const uris = await vscode.workspace.findFiles("**/*", "**/{node_modules,.git,dist,out,build}/**", 5000);
      files = uris.map((u) => vscode.workspace.asRelativePath(u, false));
    }
    const root: Node & { kind: "dir" } = { kind: "dir", path: "", children: new Map() };
    for (const f of files) {
      const parts = f.split("/");
      let cur = root;
      parts.forEach((part, i) => {
        const p = parts.slice(0, i + 1).join("/");
        if (i === parts.length - 1) cur.children.set(part, { kind: "file", path: p });
        else {
          let next = cur.children.get(part);
          if (!next || next.kind !== "dir") {
            next = { kind: "dir", path: p, children: new Map() };
            cur.children.set(part, next);
          }
          cur = next as Node & { kind: "dir" };
        }
      });
    }
    this.browseRoot = root;
    return root;
  }

  async getTreeItem(node: Node): Promise<vscode.TreeItem> {
    if (node.kind === "dir") {
      const item = new vscode.TreeItem(path.basename(node.path), vscode.TreeItemCollapsibleState.Collapsed);
      item.resourceUri = this.session.abs(node.path);
      item.iconPath = vscode.ThemeIcon.Folder;
      return item;
    }
    if (node.kind === "file") {
      const uri = this.session.abs(node.path);
      const item = new vscode.TreeItem(uri, vscode.TreeItemCollapsibleState.None);
      item.iconPath = vscode.ThemeIcon.File;
      if (this.store.has(node.path, "explain-file")) item.description = "✦";
      item.tooltip = this.store.has(node.path, "explain-file") ? `${node.path}\nMá uložené vysvětlení` : node.path;
      item.command = { command: "vscode.open", title: "Otevřít", arguments: [uri] };
      return item;
    }
    const { file } = node;
    const uri = this.session.abs(file.path);
    const reviewed = await this.session.isReviewed(file);
    const item = new vscode.TreeItem(path.basename(file.path), vscode.TreeItemCollapsibleState.None);
    item.resourceUri = uri;
    const dir = path.dirname(file.path);
    item.description = `${file.status}${dir === "." ? "" : ` · ${dir}`}`;
    item.tooltip = `${file.path} – ${STATUS_LABEL[file.status]}${file.oldPath ? ` (z ${file.oldPath})` : ""}${reviewed ? "\n✓ zreviewováno" : ""}`;
    item.iconPath = reviewed
      ? new vscode.ThemeIcon("pass-filled", new vscode.ThemeColor("testing.iconPassed"))
      : new vscode.ThemeIcon("circle-large-outline");
    item.contextValue = reviewed ? "changed reviewed" : "changed";
    item.command =
      file.status === "D"
        ? { command: "codre.openDiff", title: "Diff", arguments: [node] }
        : { command: "vscode.open", title: "Otevřít", arguments: [uri] };
    return item;
  }
}

function sortNodes(nodes: Node[]): Node[] {
  const name = (n: Node) => (n.kind === "change" ? n.file.path : n.path);
  return nodes.sort((a, b) => {
    if (a.kind === "dir" && b.kind !== "dir") return -1;
    if (b.kind === "dir" && a.kind !== "dir") return 1;
    return name(a).localeCompare(name(b));
  });
}

export function changeOf(node: unknown): git.ChangedFile | undefined {
  return node && typeof node === "object" && (node as Node).kind === "change" ? (node as { file: git.ChangedFile }).file : undefined;
}
