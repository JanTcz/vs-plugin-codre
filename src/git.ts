import { execFile } from "child_process";

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
  });
}

export type ChangeStatus = "M" | "A" | "D" | "R" | "U";

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  oldPath?: string;
}

export async function isRepo(cwd: string): Promise<boolean> {
  try {
    return (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch {
    return false;
  }
}

/** Základ pro režim Změny: zadaný ref, jinak merge-base s první existující hlavní větví. */
export async function resolveBase(cwd: string, configured: string): Promise<{ ref: string; label: string }> {
  if (configured) {
    const sha = (await git(cwd, ["merge-base", "HEAD", configured]).catch(() => git(cwd, ["rev-parse", configured]))).trim();
    return { ref: sha, label: configured };
  }
  for (const cand of ["origin/main", "origin/master", "main", "master"]) {
    try {
      const sha = (await git(cwd, ["merge-base", "HEAD", cand])).trim();
      const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
      // Na samotné hlavní větvi porovnáváme s HEAD (= jen necommitnuté změny).
      return sha === head ? { ref: "HEAD", label: "HEAD" } : { ref: sha, label: cand };
    } catch {
      /* zkus další */
    }
  }
  return { ref: "HEAD", label: "HEAD" };
}

/** Soubory změněné proti základu, včetně necommitnutých a nesledovaných. */
export async function changedFiles(cwd: string, base: string): Promise<ChangedFile[]> {
  const out = await git(cwd, ["diff", "--name-status", "-M", base]);
  const files: ChangedFile[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0][0];
    if (code === "R") files.push({ status: "R", oldPath: parts[1], path: parts[2] });
    else files.push({ status: (["M", "A", "D"].includes(code) ? code : "M") as ChangeStatus, path: parts[1] });
  }
  const untracked = await git(cwd, ["ls-files", "--others", "--exclude-standard"]);
  for (const p of untracked.split("\n")) if (p.trim()) files.push({ status: "U", path: p.trim() });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export async function fileDiff(cwd: string, base: string, file: ChangedFile): Promise<string> {
  if (file.status === "U") return ""; // nový nesledovaný soubor – celý obsah je změna
  const paths = file.oldPath ? [file.oldPath, file.path] : [file.path];
  return git(cwd, ["diff", "-M", "--unified=5", base, "--", ...paths]);
}

export async function showAt(cwd: string, ref: string, path: string): Promise<string> {
  try {
    return await git(cwd, ["show", `${ref}:${path}`]);
  } catch {
    return "";
  }
}

export async function listFiles(cwd: string): Promise<string[]> {
  const out = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  return out.split("\n").filter((p) => p.trim());
}
