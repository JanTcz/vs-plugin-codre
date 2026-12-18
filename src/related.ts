import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { numbered, symbols } from "./context";
import { Session } from "./session";

/**
 * Širší kontext pro Refactor:
 *  - usages: kde se symboly z cílového bloku používají (reference z jazykového serveru),
 *  - definitions: definice toho, co blok používá z jiných souborů (go-to-definition),
 *  - impact: dosah změny přes víc úrovní a dotčené procesy z GitNexus, pokud je repozitář zaindexovaný.
 */
export type GitNexusStatus = "off" | "unavailable" | "not-indexed" | "stale" | "ok";

export interface Related {
  text: string;
  files: string[];
  summary: string;
  gitnexus: GitNexusStatus;
}

const MAX_SCOPE_SYMBOLS = 15;
const MAX_USAGES_PER_SYMBOL = 8;
const MAX_IDENTIFIERS = 60;
const MAX_DEF_LINES = 60;
const BUDGET = 80_000; // znaků na celý kontext navíc

const SCOPE_KINDS = new Set([
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
  vscode.SymbolKind.Enum,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Property,
  vscode.SymbolKind.Field,
  vscode.SymbolKind.Constant,
  vscode.SymbolKind.Variable,
]);

const KEYWORDS = new Set(
  `abstract as async await boolean break case catch class const constructor continue default delete do else enum export extends false final finally for from function get if implements import in instanceof interface let new null number object of override private protected public readonly return self set static string super switch this throw true try type typeof undefined var void while with yield def elif lambda None True False pass raise not and or is func go defer chan struct package range map var val fun when using namespace void int long float double char bool decimal`.split(
    " ",
  ),
);

export async function gatherRelated(
  session: Session,
  doc: vscode.TextDocument,
  range: vscode.Range | undefined,
  report: (msg: string) => void,
): Promise<Related> {
  const rel = session.rel(doc.uri) ?? doc.uri.fsPath;
  const fileSymbols = await symbols(doc.uri);
  const scope = scopeSymbols(fileSymbols, range);

  report("hledám místa použití…");
  const usages = await findUsages(session, doc, scope, range);
  report("hledám definice…");
  const definitions = await findDefinitions(session, doc, range ?? new vscode.Range(0, 0, doc.lineCount, 0), fileSymbols);
  report("GitNexus…");
  const impact = await gitnexusImpact(session, rel, scope);

  const blocks: string[] = [];
  const files = new Set<string>();
  let used = 0;
  const push = (block: string, file?: string) => {
    if (used + block.length > BUDGET) return false;
    blocks.push(block);
    used += block.length;
    if (file) files.add(file);
    return true;
  };

  for (const u of usages) if (!push(u.block, u.file)) break;
  for (const d of definitions) if (!push(d.block, d.file)) break;
  if (impact.block) push(impact.block);

  const usageFiles = new Set(usages.map((u) => u.file)).size;
  const parts = [
    `${usages.length} míst použití v ${usageFiles} souborech`,
    `${definitions.length} definic z jiných souborů`,
    impact.summary,
  ].filter(Boolean);
  return {
    text: blocks.length ? `<related>\n${blocks.join("\n\n")}\n</related>` : "",
    files: [...files],
    summary: parts.join(", "),
    gitnexus: impact.status,
  };
}

// ---------------------------------------------------------------- symboly v rozsahu

function scopeSymbols(all: vscode.DocumentSymbol[], range: vscode.Range | undefined): vscode.DocumentSymbol[] {
  const MEMBER = new Set([
    vscode.SymbolKind.Class,
    vscode.SymbolKind.Interface,
    vscode.SymbolKind.Function,
    vscode.SymbolKind.Method,
    vscode.SymbolKind.Constructor,
    vscode.SymbolKind.Property,
    vscode.SymbolKind.Field,
    vscode.SymbolKind.Enum,
    vscode.SymbolKind.Struct,
  ]);
  const out: vscode.DocumentSymbol[] = [];
  const walk = (list: vscode.DocumentSymbol[], depth: number) => {
    for (const s of list) {
      if (range && !range.intersection(s.range)) continue;
      // Na nejvyšší úrovni cokoli exportovatelného, hlouběji jen členy (ne lokální proměnné).
      if (depth === 0 ? SCOPE_KINDS.has(s.kind) : MEMBER.has(s.kind)) out.push(s);
      if (depth < (range ? 2 : 1)) walk(s.children, depth + 1);
    }
  };
  walk(all, 0);
  return out.slice(0, MAX_SCOPE_SYMBOLS);
}

// ---------------------------------------------------------------- místa použití (incoming)

interface Block {
  file: string;
  block: string;
}

async function findUsages(
  session: Session,
  doc: vscode.TextDocument,
  scope: vscode.DocumentSymbol[],
  range: vscode.Range | undefined,
): Promise<Block[]> {
  const seen = new Set<string>();
  const results: Block[] = [];
  await Promise.all(
    scope.map(async (s) => {
      const locations =
        (await vscode.commands
          .executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", doc.uri, s.selectionRange.start)
          .then(undefined, () => [])) ?? [];
      let count = 0;
      for (const loc of locations) {
        const rel = session.rel(loc.uri);
        if (!rel || isVendored(rel)) continue;
        const sameFile = loc.uri.toString() === doc.uri.toString();
        // Definice samotná a výskyty uvnitř cíle nás nezajímají; u celého souboru ani ostatní výskyty v něm.
        if (sameFile && (!range || range.contains(loc.range) || s.selectionRange.contains(loc.range))) continue;
        const key = `${rel}:${loc.range.start.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (++count > MAX_USAGES_PER_SYMBOL) break;
        const target = await vscode.workspace.openTextDocument(loc.uri);
        // Import/using řádky nic neříkají o tom, jak se symbol používá.
        if (/^\s*(import|from|using|require|#include|use)\b/.test(target.lineAt(loc.range.start.line).text)) continue;
        const from = Math.max(0, loc.range.start.line - 3);
        const to = Math.min(target.lineCount - 1, loc.range.start.line + 3);
        const snippet = target.getText(new vscode.Range(from, 0, to, target.lineAt(to).text.length));
        const where = enclosing(await symbols(loc.uri), loc.range.start);
        results.push({
          file: rel,
          block: `<usage of="${s.name}" path="${rel}" line="${loc.range.start.line + 1}"${where ? ` in="${where.name}"` : ""}>\n${numbered(snippet, from + 1)}\n</usage>`,
        });
      }
    }),
  );
  return results.sort((a, b) => a.file.localeCompare(b.file));
}

// ---------------------------------------------------------------- definice (outgoing)

async function findDefinitions(
  session: Session,
  doc: vscode.TextDocument,
  range: vscode.Range,
  fileSymbols: vscode.DocumentSymbol[],
): Promise<Block[]> {
  const localNames = new Set<string>();
  const collect = (list: vscode.DocumentSymbol[]) => list.forEach((s) => (localNames.add(s.name), collect(s.children)));
  collect(fileSymbols);

  // První výskyt každého identifikátoru v rozsahu (mimo komentáře to nerozlišujeme – jazykový server je prostě nenajde).
  const firstAt = new Map<string, vscode.Position>();
  const startOffset = doc.offsetAt(range.start);
  const text = doc.getText(range);
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const name = m[0];
    if (name.length < 3 || KEYWORDS.has(name) || localNames.has(name) || firstAt.has(name)) continue;
    firstAt.set(name, doc.positionAt(startOffset + m.index!));
    if (firstAt.size >= MAX_IDENTIFIERS) break;
  }

  const targets = new Map<string, { uri: vscode.Uri; rel: string; pos: vscode.Position; name: string }>();
  const entries = [...firstAt.entries()];
  for (let i = 0; i < entries.length; i += 10) {
    await Promise.all(
      entries.slice(i, i + 10).map(async ([name, pos]) => {
        const defs =
          (await vscode.commands
            .executeCommand<(vscode.Location | vscode.LocationLink)[]>("vscode.executeDefinitionProvider", doc.uri, pos)
            .then(undefined, () => [])) ?? [];
        for (const d of defs) {
          const uri = "targetUri" in d ? d.targetUri : d.uri;
          const r = "targetUri" in d ? (d.targetSelectionRange ?? d.targetRange) : d.range;
          const rel = session.rel(uri);
          if (!rel || isVendored(rel) || uri.toString() === doc.uri.toString()) continue;
          targets.set(`${rel}:${r.start.line}`, { uri, rel, pos: r.start, name });
          break;
        }
      }),
    );
  }

  const blocks = new Map<string, Block>();
  for (const t of targets.values()) {
    const target = await vscode.workspace.openTextDocument(t.uri);
    const sym = enclosing(await symbols(t.uri), t.pos);
    let from = t.pos.line;
    let to = Math.min(target.lineCount - 1, t.pos.line + 5);
    let label = t.name;
    if (sym) {
      from = sym.range.start.line;
      to = sym.range.end.line;
      label = sym.name;
    }
    const key = `${t.rel}:${from}`;
    if (blocks.has(key)) continue;
    const truncated = to - from + 1 > MAX_DEF_LINES;
    if (truncated) to = from + MAX_DEF_LINES - 1;
    const snippet = target.getText(new vscode.Range(from, 0, to, target.lineAt(to).text.length));
    blocks.set(key, {
      file: t.rel,
      block: `<definition of="${label}" path="${t.rel}" lines="L${from + 1}-L${to + 1}"${truncated ? ' truncated="true"' : ""}>\n${numbered(snippet, from + 1)}\n</definition>`,
    });
  }
  return [...blocks.values()];
}

/** Nejmenší symbol (funkce, metoda, třída…) obsahující pozici. */
function enclosing(list: vscode.DocumentSymbol[], pos: vscode.Position): vscode.DocumentSymbol | undefined {
  for (const s of list) {
    if (s.range.contains(pos)) return enclosing(s.children, pos) ?? (SCOPE_KINDS.has(s.kind) ? s : undefined);
  }
  return undefined;
}

function isVendored(rel: string): boolean {
  return /(^|\/)(node_modules|vendor|dist|out|build|\.venv|venv|target|bin|obj)\//.test(rel);
}

// ---------------------------------------------------------------- GitNexus

interface RegistryEntry {
  name: string;
  path: string;
  lastCommit?: string;
}

interface ImpactResult {
  error?: string;
  target?: { name: string; filePath: string };
  risk?: string;
  impactedCount?: number;
  affected_processes?: { name: string; filePath: string; affected_process_count?: number }[];
  byDepth?: Record<string, { name: string; filePath: string; relationType?: string; depth: number }[]>;
}

function run(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );
}

function gitnexusRepo(root: string): RegistryEntry | undefined {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".gitnexus", "registry.json"), "utf8")) as RegistryEntry[];
    return list.find((r) => path.resolve(r.path) === path.resolve(root));
  } catch {
    return undefined;
  }
}

let binaryOk: boolean | undefined;

function gitnexusBin(): string {
  return vscode.workspace.getConfiguration("codre").get<string>("gitnexusPath") || "gitnexus";
}

async function gitnexusAvailable(cwd: string): Promise<boolean> {
  if (binaryOk === undefined) binaryOk = await run(gitnexusBin(), ["--version"], cwd).then(() => true, () => false);
  return binaryOk;
}

async function gitnexusImpact(
  session: Session,
  rel: string,
  scope: vscode.DocumentSymbol[],
): Promise<{ block?: string; summary?: string; status: GitNexusStatus }> {
  if (vscode.workspace.getConfiguration("codre").get<string>("gitnexus") === "off") return { status: "off" };
  if (!(await gitnexusAvailable(session.cwd))) return { status: "unavailable" };
  const repo = gitnexusRepo(session.cwd);
  if (!repo) return { status: "not-indexed", summary: "GitNexus: repozitář není zaindexovaný" };

  const head = await run("git", ["rev-parse", "HEAD"], session.cwd).then((s) => s.trim(), () => "");
  const stale = !!repo.lastCommit && !!head && repo.lastCommit !== head;
  const status: GitNexusStatus = stale ? "stale" : "ok";

  const names = [...new Set(scope.filter((s) => s.kind !== vscode.SymbolKind.Variable).map((s) => s.name))].slice(0, 8);
  const lines: string[] = [];
  let found = 0;
  for (const name of names) {
    let res: ImpactResult;
    try {
      res = JSON.parse(await run(gitnexusBin(), ["impact", name, "-r", repo.name, "--depth", "2"], session.cwd)) as ImpactResult;
    } catch {
      return { status, summary: "GitNexus: volání selhalo" };
    }
    // impact hledá podle jména – cizí symbol stejného jména zahoď.
    if (res.error || !res.target || res.target.filePath !== rel) continue;
    found++;
    lines.push(`### ${name} — riziko ${res.risk ?? "?"}, dotčeno ${res.impactedCount ?? 0} symbolů`);
    for (const [depth, items] of Object.entries(res.byDepth ?? {})) {
      const shown = items.slice(0, 12).map((i) => `${i.name} (${i.filePath})`);
      lines.push(`- hloubka ${depth}: ${shown.join(", ")}${items.length > shown.length ? ` … +${items.length - shown.length}` : ""}`);
    }
    for (const p of res.affected_processes ?? []) lines.push(`- proces: ${p.name} (${p.filePath})`);
  }
  if (!found) return { status, summary: stale ? "GitNexus: nic nenalezeno (zastaralý index)" : "GitNexus: nic nenalezeno" };
  const note = stale ? "\nPozor: index GitNexus je zastaralý vůči HEAD – výsledky ber jako orientační." : "";
  return {
    status,
    block: `<impact source="gitnexus">\nKdo na symbolech z cíle závisí (upstream, přes volání/importy, do hloubky 2):${note}\n${lines.join("\n")}\n</impact>`,
    summary: `GitNexus: dosah ${found} symbolů${stale ? " (zastaralý index)" : ""}`,
  };
}

/**
 * Když GitNexus je nainstalovaný, ale repozitář nemá index (nebo je zastaralý), nabídni `gitnexus analyze`.
 * Ptá se jednou za stav a workspace; „Nepřipomínat“ to vypne natrvalo.
 */
export async function offerGitnexusIndex(session: Session, status: GitNexusStatus, state: vscode.Memento): Promise<void> {
  if (status !== "not-indexed" && status !== "stale") return;
  if (state.get<boolean>("codre.gitnexus.muted")) return;
  const askedKey = `codre.gitnexus.asked.${status}`;
  if (state.get<boolean>(askedKey)) return;
  await state.update(askedKey, true);

  const msg =
    status === "not-indexed"
      ? "Codre: Refactor může využít GitNexus (dosah změny přes celý repozitář), ale tento repozitář není zaindexovaný. Zaindexovat teď?"
      : "Codre: Index GitNexus je zastaralý vůči HEAD. Aktualizovat?";
  const yes = status === "not-indexed" ? "Zaindexovat" : "Aktualizovat";
  const pick = await vscode.window.showInformationMessage(msg, yes, "Teď ne", "Nepřipomínat");
  if (pick === "Nepřipomínat") await state.update("codre.gitnexus.muted", true);
  if (pick !== yes) return;
  const term = vscode.window.createTerminal({ name: "GitNexus", cwd: session.cwd });
  term.show();
  term.sendText(`${gitnexusBin()} analyze`);
  await state.update(askedKey, undefined);
}
