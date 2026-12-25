import { createHash } from "node:crypto";
import { diffTrees, listPathsAtTree, readFileAtTree } from "./git.ts";
import type { CommitmentEvent, CommitmentKind, TaskPolicy } from "./types.ts";

export function makeFingerprint(kind: CommitmentKind, file: string, subject: string): string {
  return createHash("sha256")
    .update(`${kind}|${file}|${subject}`)
    .digest("hex")
    .slice(0, 16);
}

function parsePackageJsonDeps(raw: string | null): Map<string, string> {
  const deps = new Map<string, string>();
  if (!raw) return deps;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const obj = parsed[section];
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          deps.set(`${section}:${k}`, String(v));
        }
      }
    }
  } catch {
    // Ignore malformed JSON here; tests/build catch syntax errors
  }
  return deps;
}

function parseCargoTomlDeps(raw: string | null): Map<string, string> {
  const deps = new Map<string, string>();
  if (!raw) return deps;
  let inDeps = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inDeps = /^\[(dev-|build-)?dependencies(\.[^\]]+)?\]$/.test(trimmed);
      continue;
    }
    if (!inDeps || !trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const name = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      deps.set(name, val);
    }
  }
  return deps;
}

function parseGoModDeps(raw: string | null): Map<string, string> {
  const deps = new Map<string, string>();
  if (!raw) return deps;
  let inBlock = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("require (")) {
      inBlock = true;
      continue;
    }
    if (inBlock && trimmed === ")") {
      inBlock = false;
      continue;
    }
    const single = trimmed.startsWith("require ") ? trimmed.slice("require ".length).trim() : inBlock ? trimmed : null;
    if (single && !single.startsWith("//")) {
      const parts = single.split(/\s+/);
      if (parts.length >= 2) deps.set(parts[0], parts[1]);
    }
  }
  return deps;
}

/**
 * Extract exported TypeScript/JavaScript symbol signatures deterministically.
 * Ignores internal function bodies so refactoring internals does NOT trigger a false positive.
 */
export function extractExportedSignatures(source: string | null): Map<string, string> {
  const exports = new Map<string, string>();
  if (!source) return exports;
  const lines = source.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*(\([^)]*\)(?:\s*:\s*[^{;]+)?)/))) {
      exports.set(`fn:${m[1]}`, `function ${m[1]}${m[2].trim()}`);
    } else if ((m = line.match(/^export\s+(?:interface|type|class)\s+([A-Za-z0-9_$]+)(.*?)(\{|=|$)/))) {
      exports.set(`type:${m[1]}`, `${m[0].replace(/\{$/, "").trim()}`);
    } else if ((m = line.match(/^export\s+const\s+([A-Za-z0-9_$]+)\s*(?::\s*([^=]+))?=/))) {
      exports.set(`const:${m[1]}`, `const ${m[1]}${m[2] ? ": " + m[2].trim() : ""}`);
    }
  }
  return exports;
}

function matchesAnyPrefix(filePath: string, prefixes: string[]): boolean {
  if (prefixes.length === 0) return true;
  return prefixes.some((p) => filePath === p || filePath.startsWith(p.endsWith("/") ? p : `${p}/`));
}

function getTopLevelModule(filePath: string, roots: string[]): string | null {
  for (const root of roots) {
    const prefix = root.endsWith("/") ? root : `${root}/`;
    if (filePath.startsWith(prefix)) {
      const rest = filePath.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash > 0) return `${prefix}${rest.slice(0, slash)}`;
    }
  }
  return null;
}

export function detectCommitments(
  repo: string,
  baseTreeSha: string,
  targetTreeSha: string,
  policy: TaskPolicy,
): CommitmentEvent[] {
  const changes = diffTrees(repo, baseTreeSha, targetTreeSha);
  const events: CommitmentEvent[] = [];

  const existingModules = new Set<string>();
  if (policy.triggers.newTopLevelModule && policy.topLevelRoots.length > 0) {
    for (const p of listPathsAtTree(repo, baseTreeSha)) {
      const mod = getTopLevelModule(p, policy.topLevelRoots);
      if (mod) existingModules.add(mod);
    }
  }
  const reportedNewModules = new Set<string>();

  for (const change of changes) {
    const before = readFileAtTree(repo, baseTreeSha, change.path);
    const after = change.status === "D" ? null : readFileAtTree(repo, targetTreeSha, change.path);

    // 1. Dependency addition detector
    if (policy.triggers.dependencyAdded) {
      let beforeDeps: Map<string, string> | null = null;
      let afterDeps: Map<string, string> | null = null;
      if (change.path.endsWith("package.json")) {
        beforeDeps = parsePackageJsonDeps(before);
        afterDeps = parsePackageJsonDeps(after);
      } else if (change.path.endsWith("Cargo.toml")) {
        beforeDeps = parseCargoTomlDeps(before);
        afterDeps = parseCargoTomlDeps(after);
      } else if (change.path.endsWith("go.mod")) {
        beforeDeps = parseGoModDeps(before);
        afterDeps = parseGoModDeps(after);
      }
      if (beforeDeps && afterDeps) {
        for (const [depKey, ver] of afterDeps.entries()) {
          if (!beforeDeps.has(depKey)) {
            const pkgName = depKey.includes(":") ? depKey.split(":")[1] : depKey;
            events.push({
              kind: "dependency_added",
              fingerprint: makeFingerprint("dependency_added", change.path, pkgName),
              file: change.path,
              subject: pkgName,
              summary: `Added dependency "${pkgName}" (${ver}) in ${change.path}`,
              detail: `+ ${depKey}: ${ver}`,
            });
          }
        }
      }
    }

    // 2. Public API signature change detector
    if (policy.triggers.publicApiChanged && policy.publicApiPaths.includes(change.path)) {
      const beforeSigs = extractExportedSignatures(before);
      const afterSigs = extractExportedSignatures(after);
      for (const [sym, beforeSig] of beforeSigs.entries()) {
        const afterSig = afterSigs.get(sym);
        if (!afterSig) {
          events.push({
            kind: "public_api_changed",
            fingerprint: makeFingerprint("public_api_changed", change.path, sym),
            file: change.path,
            subject: sym,
            summary: `Removed exported symbol ${sym} in ${change.path}`,
            detail: `- ${beforeSig}`,
          });
        } else if (afterSig !== beforeSig) {
          events.push({
            kind: "public_api_changed",
            fingerprint: makeFingerprint("public_api_changed", change.path, sym),
            file: change.path,
            subject: sym,
            summary: `Changed exported signature ${sym} in ${change.path}`,
            detail: `- ${beforeSig}\n+ ${afterSig}`,
          });
        }
      }
      for (const [sym, afterSig] of afterSigs.entries()) {
        if (!beforeSigs.has(sym)) {
          events.push({
            kind: "public_api_changed",
            fingerprint: makeFingerprint("public_api_changed", change.path, sym),
            file: change.path,
            subject: sym,
            summary: `Added exported symbol ${sym} in ${change.path}`,
            detail: `+ ${afterSig}`,
          });
        }
      }
    }

    // 3. Scope boundary crossing detector
    if (policy.triggers.scopeBoundaryCrossed && !matchesAnyPrefix(change.path, policy.allowedPaths)) {
      // Do not double-report manifest files if dependency_added already caught them and no other change happened
      const alreadyDep = events.some((e) => e.kind === "dependency_added" && e.file === change.path);
      if (!alreadyDep) {
        events.push({
          kind: "scope_boundary_crossed",
          fingerprint: makeFingerprint("scope_boundary_crossed", change.path, change.status),
          file: change.path,
          subject: change.path,
          summary: `Modified file outside declared ticket scope: ${change.path} (${change.status})`,
          detail: `Allowed paths: ${policy.allowedPaths.join(", ")}`,
        });
      }
    }

    // 4. New top-level module detector
    if (policy.triggers.newTopLevelModule && change.status === "A") {
      const mod = getTopLevelModule(change.path, policy.topLevelRoots);
      if (mod && !existingModules.has(mod) && !reportedNewModules.has(mod)) {
        reportedNewModules.add(mod);
        events.push({
          kind: "new_top_level_module",
          fingerprint: makeFingerprint("new_top_level_module", mod, mod),
          file: change.path,
          subject: mod,
          summary: `Introduced new top-level module "${mod}"`,
          detail: `First file: ${change.path}`,
        });
      }
    }
  }

  return events;
}
