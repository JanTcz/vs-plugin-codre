import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { Session } from "./session";

/** Jeden nález opengrepu (podmnožina JSON výstupu `opengrep scan --json`). */
export interface Finding {
  check_id: string;
  path: string;
  start: { line: number; col: number };
  end: { line: number; col: number };
  extra: { message: string; severity: string };
}

interface ScanOutput {
  results: Finding[];
  errors: { message?: string; long_msg?: string; short_msg?: string; level?: string }[];
}

const INSTALL_CMD = "curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash";

/**
 * Zakázané vzory: opengrep pravidla v `.codre/rules/*.yml`. Nálezy jsou diagnostiky se zdrojem „opengrep“,
 * kontrola běží při otevření a uložení souboru a po změně pravidel.
 */
export class Opengrep implements vscode.Disposable {
  readonly diagnostics = vscode.languages.createDiagnosticCollection("codre-opengrep");
  private readonly disposables: vscode.Disposable[] = [this.diagnostics];
  private binary?: string | null;
  private pending = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly session: Session,
    private readonly state: vscode.Memento,
  ) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.rulesDir, "**/*.{yml,yaml}"));
    const rescan = () => void this.scanOpen();
    this.disposables.push(
      watcher,
      watcher.onDidChange(rescan),
      watcher.onDidCreate(rescan),
      watcher.onDidDelete(rescan),
      vscode.workspace.onDidSaveTextDocument((d) => this.schedule(d.uri)),
      vscode.workspace.onDidOpenTextDocument((d) => this.schedule(d.uri)),
      vscode.workspace.onDidCloseTextDocument((d) => this.diagnostics.delete(d.uri)),
    );
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }

  get rulesDir(): vscode.Uri {
    return vscode.Uri.joinPath(this.session.root, ".codre", "rules");
  }

  hasRules(): boolean {
    try {
      return fs.readdirSync(this.rulesDir.fsPath).some((f) => /\.ya?ml$/.test(f));
    } catch {
      return false;
    }
  }

  /** Najde binárku: nastavení, PATH, nebo výchozí umístění instalačního skriptu (VS Code z Docku nemusí mít ~/.local/bin v PATH). */
  async bin(): Promise<string | undefined> {
    if (this.binary !== undefined) return this.binary ?? undefined;
    const configured = vscode.workspace.getConfiguration("codre").get<string>("opengrepPath");
    const candidates = [
      configured,
      "opengrep",
      path.join(os.homedir(), ".local", "bin", "opengrep"),
      path.join(os.homedir(), ".opengrep", "cli", "latest", "opengrep"),
    ].filter((c): c is string => !!c);
    for (const c of candidates) {
      if (await exec(c, ["--version"], this.session.cwd).then(() => true, () => false)) {
        this.binary = c;
        return c;
      }
    }
    this.binary = null;
    return undefined;
  }

  resetBinary() {
    this.binary = undefined;
  }

  /** Spustí opengrep s danými pravidly nad cestami (relativními k cwd). */
  async scan(config: string, targets: string[], cwd = this.session.cwd): Promise<ScanOutput> {
    const bin = await this.bin();
    if (!bin) throw new Error("opengrep není nainstalovaný");
    const out = await exec(bin, ["scan", "--config", config, "--json", "--quiet", "--disable-version-check", ...targets], cwd, true);
    try {
      return JSON.parse(out) as ScanOutput;
    } catch {
      throw new Error(`opengrep vrátil neplatný výstup: ${out.slice(0, 300)}`);
    }
  }

  private schedule(uri: vscode.Uri) {
    if (uri.scheme !== "file" || !this.session.rel(uri) || !this.hasRules()) return;
    const key = uri.toString();
    clearTimeout(this.pending.get(key));
    this.pending.set(
      key,
      setTimeout(() => {
        this.pending.delete(key);
        void this.scanFile(uri);
      }, 300),
    );
  }

  async scanOpen(): Promise<void> {
    if (!this.hasRules()) {
      this.diagnostics.clear();
      return;
    }
    const uris = vscode.workspace.textDocuments.filter((d) => d.uri.scheme === "file" && this.session.rel(d.uri)).map((d) => d.uri);
    for (const u of uris) await this.scanFile(u);
  }

  async scanFile(uri: vscode.Uri): Promise<Finding[]> {
    const rel = this.session.rel(uri);
    if (!rel || !this.hasRules()) return [];
    if (!(await this.bin())) {
      void this.offerInstall();
      return [];
    }
    try {
      const res = await this.scan(this.rulesDir.fsPath, [rel]);
      this.setDiagnostics(res.results);
      if (!res.results.length) this.diagnostics.delete(uri);
      return res.results;
    } catch (err) {
      console.error("codre opengrep:", err);
      return [];
    }
  }

  async scanWorkspace(): Promise<number> {
    if (!(await this.bin())) {
      void this.offerInstall(true);
      return 0;
    }
    if (!this.hasRules()) {
      void vscode.window.showInformationMessage("Codre: zatím žádná pravidla v .codre/rules – přidej je akcí „Zakázat vzor“.");
      return 0;
    }
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "opengrep: kontroluji zakázané vzory…" },
      () => this.scan(this.rulesDir.fsPath, ["."]),
    );
    this.diagnostics.clear();
    this.setDiagnostics(res.results);
    return res.results.length;
  }

  private setDiagnostics(results: Finding[]) {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const r of results) {
      const d = new vscode.Diagnostic(
        new vscode.Range(r.start.line - 1, r.start.col - 1, r.end.line - 1, r.end.col - 1),
        r.extra.message,
        severity(r.extra.severity),
      );
      d.source = "opengrep";
      d.code = shortId(r.check_id);
      const key = this.session.abs(r.path).toString();
      byFile.set(key, [...(byFile.get(key) ?? []), d]);
    }
    for (const [key, list] of byFile) this.diagnostics.set(vscode.Uri.parse(key), list);
  }

  /** Nálezy pro soubor jako blok do promptu (Evaluate, Refactor). */
  promptBlock(uri: vscode.Uri): string {
    const list = this.diagnostics.get(uri) ?? [];
    if (!list.length) return "";
    const lines = list.map((d) => `- L${d.range.start.line + 1}${d.range.end.line > d.range.start.line ? `-L${d.range.end.line + 1}` : ""} [${d.code}] ${d.message}`);
    return `<forbidden-patterns source="opengrep">\nPorušení projektových pravidel (zakázané vzory) v tomto souboru:\n${lines.join("\n")}\n</forbidden-patterns>`;
  }

  /**
   * Kolik nových porušení by přinesl obsah souborů po úpravě. Soubory se zapíšou do dočasné složky
   * se stejnými relativními cestami a projedou stejnými pravidly.
   */
  async newViolations(files: Map<string, string>): Promise<{ path: string; message: string; id: string }[]> {
    if (!this.hasRules() || !(await this.bin()) || files.size === 0) return [];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codre-og-"));
    try {
      for (const [rel, text] of files) {
        const p = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, text);
      }
      const after = await this.scan(this.rulesDir.fsPath, [...files.keys()], tmp);
      const before = await this.scan(this.rulesDir.fsPath, [...files.keys()]);
      // check_id nese prefix podle cesty ke konfiguraci, která se v dočasné složce liší → porovnávej jen id.
      const key = (f: Finding) => `${f.path}|${shortId(f.check_id)}`;
      const count = (list: Finding[]) => {
        const m = new Map<string, number>();
        for (const f of list) m.set(key(f), (m.get(key(f)) ?? 0) + 1);
        return m;
      };
      const was = count(before.results);
      const out: { path: string; message: string; id: string }[] = [];
      for (const f of after.results) {
        const k = key(f);
        const left = was.get(k) ?? 0;
        if (left > 0) was.set(k, left - 1);
        else out.push({ path: f.path, message: f.extra.message, id: shortId(f.check_id) });
      }
      return out;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async offerInstall(force = false): Promise<void> {
    if (!force && this.state.get<boolean>("codre.opengrep.installAsked")) return;
    await this.state.update("codre.opengrep.installAsked", true);
    const pick = await vscode.window.showInformationMessage(
      "Codre: projekt má zakázané vzory (.codre/rules), ale opengrep není nainstalovaný. Nainstalovat?",
      "Nainstalovat",
      "Teď ne",
    );
    if (pick !== "Nainstalovat") return;
    const term = vscode.window.createTerminal({ name: "opengrep" });
    term.show();
    term.sendText(INSTALL_CMD);
    this.resetBinary();
  }
}

function severity(s: string): vscode.DiagnosticSeverity {
  switch (s.toUpperCase()) {
    case "ERROR":
    case "HIGH":
    case "CRITICAL":
      return vscode.DiagnosticSeverity.Error;
    case "WARNING":
    case "MEDIUM":
      return vscode.DiagnosticSeverity.Warning;
    default:
      return vscode.DiagnosticSeverity.Information;
  }
}

/** opengrep prefixuje id cestou ke konfiguraci („.codre.rules.no-foo“) – nech jen poslední část. */
export function shortId(checkId: string): string {
  return checkId.split(".").pop() ?? checkId;
}

/** Spustí příkaz; s allowFindings bere i nenulový exit (opengrep vrací 1, když něco najde). */
function exec(cmd: string, args: string[], cwd: string, allowFindings = false): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !(allowFindings && stdout.trim().startsWith("{"))) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    }),
  );
}
