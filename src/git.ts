import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runGit(repo: string, args: string[], envExtra?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd: repo,
    env: { ...process.env, ...envExtra },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * Snapshot the entire working tree (tracked + untracked, excluding .steergate/ and .git/)
 * into a real git tree object using an isolated temporary index so the repo's real index is untouched.
 */
export function snapshotWorkingTree(repo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "steergate-idx-"));
  const tmpIndex = join(dir, "index");
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    // Stage all non-ignored files, then remove .steergate if present
    runGit(repo, ["add", "-A", "--", ".", ":!.steergate"], env);
    return runGit(repo, ["write-tree"], env).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ChangedFile {
  status: "A" | "M" | "D" | "R";
  path: string;
}

export function diffTrees(repo: string, baseTreeSha: string, targetTreeSha: string): ChangedFile[] {
  if (baseTreeSha === targetTreeSha) return [];
  const out = runGit(repo, ["diff-tree", "-r", "--name-status", "--no-renames", baseTreeSha, targetTreeSha]).trim();
  if (!out) return [];
  return out.split("\n").map((line) => {
    const [rawStatus, ...rest] = line.split("\t");
    const path = rest.join("\t");
    const status = (rawStatus?.[0] ?? "M") as ChangedFile["status"];
    return { status, path };
  });
}

export function readFileAtTree(repo: string, treeSha: string, filePath: string): string | null {
  try {
    return runGit(repo, ["show", `${treeSha}:${filePath}`]);
  } catch {
    return null;
  }
}

export function listPathsAtTree(repo: string, treeSha: string): string[] {
  const out = runGit(repo, ["ls-tree", "-r", "--name-only", treeSha]).trim();
  if (!out) return [];
  return out.split("\n").filter(Boolean);
}

/**
 * Restore the working tree cleanly to an exact git tree SHA (preserving .steergate/ and .git/).
 */
export function restoreWorkingTree(repo: string, targetTreeSha: string): void {
  const dir = mkdtempSync(join(tmpdir(), "steergate-restore-"));
  const tmpIndex = join(dir, "index");
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    // Remove untracked files outside .steergate first
    runGit(repo, ["clean", "-fd", "-e", ".steergate"]);
    // Load targetTreeSha into temp index and check out all files
    runGit(repo, ["read-tree", targetTreeSha], env);
    runGit(repo, ["checkout-index", "-a", "-f"], env);
    // Remove any tracked files that exist in current worktree but not in targetTreeSha
    const currentTree = snapshotWorkingTree(repo);
    const diffs = diffTrees(repo, targetTreeSha, currentTree);
    for (const d of diffs) {
      if (d.status === "A") {
        rmSync(join(repo, d.path), { force: true });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Create a standalone git branch pointing to a commit built from treeSha (for SPLIT decisions).
 */
export function createSplitBranch(repo: string, branchName: string, treeSha: string, message: string): string {
  const head = runGit(repo, ["rev-parse", "HEAD"]).trim();
  const commitSha = runGit(repo, ["commit-tree", treeSha, "-p", head, "-m", message]).trim();
  runGit(repo, ["branch", "-f", branchName, commitSha]);
  return commitSha;
}
