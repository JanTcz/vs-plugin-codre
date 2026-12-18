import * as vscode from "vscode";

function lang(): string {
  return vscode.workspace.getConfiguration("codre").get<string>("language") || "čeština";
}

export function system(): string {
  return `Jsi zkušený senior vývojář, který pomáhá číst, chápat a reviewovat kód přímo v editoru.
Odpovídej v jazyce: ${lang()}. Piš věcně a hutně, bez úvodních zdvořilostí; markdown.
Když odkazuješ na místo v kódu, piš čísla řádků přesně ve tvaru L12 nebo L12-L40 (podle čísel v dodaném výpisu) – editor z nich dělá odkazy.
Nevymýšlej si, co v kódu není; když něco nevíš (chybí kontext jiného souboru), řekni to.
Když kontext obsahuje <forbidden-patterns>, jsou to závazná pravidla projektu (zakázané vzory): nenavrhuj kód, který je porušuje, a porušení v rozsahu úkolu oprav nebo aspoň zmiň.`;
}

export const explainFile = `Vysvětli tento soubor pro člověka, který ho čte poprvé:
1. **Účel** – k čemu soubor je a jakou roli hraje v projektu (1–3 věty).
2. **Klíčové části** – nejdůležitější funkce/třídy/bloky s odkazy na řádky a jednou až dvěma větami, co dělají a proč jsou důležité. Triviality vynech.
3. **Tok** – jak spolu části souvisí (data, volání, životní cyklus).
4. **Na co si dát pozor** – netriviální chování, předpoklady, vedlejší efekty, místa náchylná k chybám.`;

export const explainChange = `Toto je změna souboru proti základu (diff) a aktuální podoba souboru. Pomoz s review:
1. **Co se mění** – shrnutí změny v 1–3 větách.
2. **Proč (odhad)** – jaký je pravděpodobný záměr; když nejde odhadnout, řekni to.
3. **Klíčové úpravy** – jednotlivé podstatné změny s odkazy na řádky aktuální verze.
4. **Rizika a na co se při review zaměřit** – možné chyby, nepokryté případy, dopad na ostatní kód, chybějící testy.`;

export function explainSelection(label: string): string {
  return `Vysvětli vybraný blok ${label}: co dělá, proč je napsaný takhle, jak zapadá do zbytku souboru a na co si dát pozor. Buď stručný.`;
}

export function evaluate(scope: string): string {
  return `Ohodnoť kvalitu kódu: ${scope}.
Posuzuj správnost, čitelnost, pojmenování, strukturu, ošetření chyb, výkon a bezpečnost. Nálezy musí být konkrétní a odkazovat na řádky; nevypisuj vkusové drobnosti, pokud kód jinak nemá problém.
- score: celé číslo 1–10 (10 = nemám co vytknout).
- summary: 1–3 věty celkového dojmu.
- findings: nálezy; start_line/end_line jsou čísla řádků z výpisu, severity je "error" (chyba), "warning" (riziko) nebo "info" (doporučení), suggestion je konkrétní návrh opravy.
- alternatives: markdown – lepší možná konstrukce celého bloku, pokud nějakou vidíš (klidně s ukázkou kódu); jinak prázdný řetězec.`;
}

export const evaluateSchema = {
  type: "object",
  properties: {
    score: { type: "integer" },
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          start_line: { type: "integer" },
          end_line: { type: "integer" },
          severity: { type: "string", enum: ["error", "warning", "info"] },
          title: { type: "string" },
          detail: { type: "string" },
          suggestion: { type: "string" },
        },
        required: ["start_line", "end_line", "severity", "title", "detail", "suggestion"],
        additionalProperties: false,
      },
    },
    alternatives: { type: "string" },
  },
  required: ["score", "summary", "findings", "alternatives"],
  additionalProperties: false,
} as const;

export interface Evaluation {
  score: number;
  summary: string;
  findings: {
    start_line: number;
    end_line: number;
    severity: "error" | "warning" | "info";
    title: string;
    detail: string;
    suggestion: string;
  }[];
  alternatives: string;
}

export function refactor(scope: string, hasRelated: boolean): string {
  return `Navrhni refaktoring: ${scope}.
Podívej se šířeji – na strukturu, duplicity, pojmenování, rozdělení odpovědností, ošetření chyb. Navrhni jen změny, které mají jasný přínos; chování kódu zachovej.${
    hasRelated
      ? `
V <related> máš místa, kde se symboly z cíle používají (<usage>), definice toho, co cíl používá z jiných souborů (<definition>), a případně dosah změny z grafu závislostí (<impact>). Využij je:
- Když měníš signaturu, název nebo chování veřejného symbolu, uprav i všechna místa použití z <usage> – jinak takovou změnu nenavrhuj.
- Když <impact> ukazuje závislosti, které v <usage> nemáš, zmiň je v rationale jako místa k ručnímu ověření.
- Nepřepisuj kód, který v kontextu nevidíš celý.`
      : ""
  }
- summary: 1–2 věty, co navrhuješ.
- rationale: markdown – proč, jaké jsou přínosy a rizika, co dalšího by stálo za to udělat.
- edits: úpravy jako trojice path/find/replace. "path" je cesta souboru tak, jak je uvedená v kontextu (pro hlavní soubor jeho cesta). "find" je PŘESNÝ úsek aktuálního obsahu toho souboru (bez čísel řádků z výpisu, se zachovaným odsazením), který se v něm vyskytuje právě jednou – raději delší než kratší. "replace" je nový text. Úpravy v jednom souboru se nesmí překrývat.
Když refaktoring nedává smysl, vrať prázdné edits a vysvětli proč.`;
}

export const refactorSchema = {
  type: "object",
  properties: {
    summary: { type: "string" },
    rationale: { type: "string" },
    edits: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          find: { type: "string" },
          replace: { type: "string" },
        },
        required: ["path", "find", "replace"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "rationale", "edits"],
  additionalProperties: false,
} as const;

export interface Refactor {
  summary: string;
  rationale: string;
  edits: { path: string; find: string; replace: string }[];
}

export function chatIntro(label: string): string {
  return `Budeme spolu diskutovat o bloku ${label} v tomto souboru. Odpovídej k věci a stručně.`;
}

export function forbid(label: string, snippet: string, ext: string, reason: string): string {
  return `Ze vzoru v bloku ${label} udělej pravidlo pro opengrep (kompatibilní se Semgrep syntaxí), které ho v projektu zakáže.
Vybraný kód:
\`\`\`
${snippet}
\`\`\`
Důvod zákazu: ${reason.trim() || "(neuveden – odvoď ho z kódu)"}

Požadavky:
- Pravidlo musí zachytit vybraný kód, ale má být obecné: zachyť stejný anti-vzor i jinde (metaproměnné $X, ..., pattern-either), ne jen tento konkrétní text. Zároveň ne tak obecné, aby chytalo legitimní kód – na to použij pattern-not / pattern-inside.
- languages: jazyk podle přípony souboru (${ext}), názvy jako v Semgrepu (typescript, javascript, python, java, csharp, go, rust, php, ruby, kotlin, c, cpp, bash…).
- message: krátké vysvětlení, proč je vzor zakázaný a čím ho nahradit – v jazyce odpovědí.
- severity: ERROR, WARNING nebo INFO.
Vrať:
- id: krátké kebab-case id (anglicky), stejné jako id v YAML,
- rule_yaml: celý YAML soubor ve tvaru \`rules:\` s právě jedním pravidlem (id, languages, severity, message, pattern/patterns),
- explanation: 1–2 věty, co pravidlo chytá a co ne.`;
}

export const forbidSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    rule_yaml: { type: "string" },
    explanation: { type: "string" },
  },
  required: ["id", "rule_yaml", "explanation"],
  additionalProperties: false,
} as const;
