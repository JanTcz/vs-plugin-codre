# Codre – čtení a review kódu s Claude

Rozšíření pro VS Code se dvěma režimy nad stejnými akcemi:

| Režim | Strom „Soubory“ | Panel „Vysvětlení“ |
|---|---|---|
| **Procházení** | celý repozitář (`git ls-files`), ✦ = soubor má uložené vysvětlení | účel souboru, klíčové části s odkazy na řádky, tok, na co si dát pozor |
| **Změny** | soubory změněné proti základu (merge-base s `origin/main`/`main`/`master`, nebo `codre.baseRef`) včetně necommitnutých; ✓ zreviewováno, počítadlo `x/y` | co se mění, odhad záměru, klíčové úpravy, rizika pro review |

Akce (pravý klik → **Codre**, CodeLens nad funkcemi, tlačítka v panelu):

- **Vysvětlit** (výběr) → komentářové vlákno u kódu; dá se na něj odpovídat a pokračovat v diskusi.
- **Ohodnotit** (výběr / soubor) → skóre, nálezy jako diagnostiky (vlnovky + panel Problems), lepší konstrukce.
- **Refaktorovat** (výběr / soubor) → model dostane i širší kontext: místa použití symbolů z cíle (reference), definice toho, co cíl používá z jiných souborů, a pokud je repozitář zaindexovaný, dosah změny z GitNexus. Úpravy můžou zasáhnout i místa volání v jiných souborech; ukážou se v nativním **Refactor Preview**, kde jde každou odškrtnout. Zdůvodnění je ve vlákně.
- **Zeptat se** → prázdné vlákno pro otázku k výběru (nebo „+“ v okraji editoru).
- **Zakázat vzor** (výběr, nebo quick fix 💡 u nálezu z hodnocení) → model napíše obecné opengrep pravidlo, Codre ho ověří (musí zachytit výběr; chyby a minutí jdou zpět modelu, max. 3 pokusy), ukáže YAML a počet výskytů v repu a po potvrzení ho uloží do `.codre/rules/<id>.yml`.

## Zakázané vzory (opengrep)

Pravidla v `.codre/rules/*.yml` (Semgrep syntaxe) jsou projektová – commitni je. Codre je pouští při otevření a uložení souboru a po změně pravidel; nálezy jsou diagnostiky se zdrojem `opengrep`. Celý repozitář: **Codre: Zkontrolovat zakázané vzory v repozitáři**. Nálezy dostává i Evaluate a Refactor jako závazná pravidla; Refactor navíc ověří, že jeho návrh nepřidává nová porušení (a ve vlákně je vypíše).

Instalace opengrepu: `curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash` (do `~/.opengrep/cli`, odkaz v `~/.local/bin`). Když chybí a projekt pravidla má, Codre instalaci nabídne.

Výstupy panelu se ukládají do `.codre/cache/` s hashem vstupu – znovu se generují jen na požádání a po změně souboru se označí jako *zastaralé*. Složku můžeš commitnout (sdílená dokumentace) nebo dát do `.gitignore`.

## Spuštění

```bash
npm install
npm run build
```

Ve VS Code otevři tuto složku a stiskni **F5** (spustí se okno „Extension Development Host“).

Přihlášení k Claude API (jedno z):
- `ant auth login` (přihlášení v prohlížeči do Claude Console, bez klíče),
- proměnná `ANTHROPIC_API_KEY` (pozor: VS Code spuštěný z Docku nedědí proměnné ze shellu),
- příkaz **Codre: Nastavit Anthropic API klíč** (uloží se do SecretStorage).

Balíček: `npm run package` → `codre-0.1.0.vsix` (`code --install-extension codre-0.1.0.vsix`).

## Nastavení

`codre.model` (výchozí `claude-opus-5-5`), `codre.effort`, `codre.language`, `codre.baseRef`, `codre.codeLens`, `codre.autoExplain`, `codre.gitnexus`, `codre.gitnexusPath`, `codre.opengrepPath`.

## Omezení MVP

- Jen první složka workspace.
- Explain/Evaluate vidí jeden soubor (+ osnova, + diff); širší kontext má zatím jen Refactor.
- GitNexus: když je nainstalovaný a repozitář nemá index (nebo je zastaralý), Codre jednou nabídne `gitnexus analyze` (nebo příkaz **Codre: Zaindexovat repozitář přes GitNexus**). Vypnutí: `codre.gitnexus: off`.
- Vlákna se neukládají mezi restarty.
