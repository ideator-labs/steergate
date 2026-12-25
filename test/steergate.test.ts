import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { CheckpointMismatchError, checkRun, listInbox, resumeRun, startRun, steerTicket } from "../src/engine.ts";
import type { TaskPolicy } from "../src/types.ts";

const CLI = resolve("src/cli.ts");

function makeFixtureRepo(): { repo: string; policy: TaskPolicy; cleanup: () => void } {
  const repo = mkdtempSync(join(tmpdir(), "steergate-test-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });

  mkdirSync(join(repo, "src/webhooks"), { recursive: true });
  mkdirSync(join(repo, "src/billing"), { recursive: true });

  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ name: "fixture-app", version: "1.0.0", dependencies: { zod: "^3.23.0" } }, null, 2) + "\n",
  );
  writeFileSync(
    join(repo, "src/public-api.ts"),
    "export function verifyWebhook(payload: string, sig: string): boolean {\n  return payload.length > 0 && sig.length > 0;\n}\n",
  );
  writeFileSync(
    join(repo, "src/webhooks/handler.ts"),
    "export function handleEvent(body: string): string {\n  return body;\n}\n",
  );
  writeFileSync(
    join(repo, "src/billing/ledger.ts"),
    "export function recordCharge(cents: number): number {\n  return cents;\n}\n",
  );

  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

  const policy: TaskPolicy = {
    allowedPaths: ["src/webhooks/", "src/public-api.ts", "package.json"],
    publicApiPaths: ["src/public-api.ts"],
    topLevelRoots: ["src"],
    triggers: {
      dependencyAdded: true,
      publicApiChanged: true,
      scopeBoundaryCrossed: true,
      newTopLevelModule: true,
    },
  };

  return {
    repo,
    policy,
    cleanup: () => rmSync(repo, { recursive: true, force: true }),
  };
}

test("routine internal edits pass without interruption; structural commitments park", () => {
  const { repo, policy, cleanup } = makeFixtureRepo();
  try {
    startRun(repo, "run-1", "T-100", policy);

    // Routine internal edit inside allowed path -> PASS
    writeFileSync(
      join(repo, "src/webhooks/handler.ts"),
      "export function handleEvent(body: string): string {\n  return body.trim();\n}\n",
    );
    const pass1 = checkRun(repo, "run-1");
    assert.equal(pass1.outcome, "PASS");

    // Internal body edit in public-api.ts (signature unchanged) -> PASS
    writeFileSync(
      join(repo, "src/public-api.ts"),
      "export function verifyWebhook(payload: string, sig: string): boolean {\n  return Boolean(payload && sig);\n}\n",
    );
    const pass2 = checkRun(repo, "run-1");
    assert.equal(pass2.outcome, "PASS");

    // Adding a new dependency -> PARKED
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "fixture-app", version: "1.0.0", dependencies: { zod: "^3.23.0", axios: "^1.7.0" } }, null, 2) + "\n",
    );
    const parked = checkRun(repo, "run-1");
    assert.equal(parked.outcome, "PARKED");
    assert.equal(parked.events.length, 1);
    assert.equal(parked.events[0].kind, "dependency_added");
    assert.equal(parked.events[0].subject, "axios");
    assert.ok(parked.ticketId);

    // Human redirects and promotes rule
    const steered = steerTicket({
      repo,
      ticketId: parked.ticketId!,
      decision: "REDIRECT",
      note: "Use Node built-in fetch/crypto; do not add axios",
      promoteRule: true,
    });
    assert.equal(steered.applied, true);
    assert.equal(steered.promotedRules.length, 1);

    // Resume rolls back package.json while preserving earlier clean edit to handler.ts
    const resumed = resumeRun(repo, "run-1");
    assert.equal(resumed.action, "CONTINUE_WITH_DIRECTIVE");
    assert.match(resumed.directive ?? "", /built-in/);
    const pkgAfter = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    assert.equal(pkgAfter.dependencies.axios, undefined);
    assert.match(readFileSync(join(repo, "src/webhooks/handler.ts"), "utf8"), /trim/);

    // If agent ignores redirect and re-adds axios, check deterministically fails with CONSTRAINT_VIOLATION
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "fixture-app", version: "1.0.0", dependencies: { zod: "^3.23.0", axios: "^1.7.0" } }, null, 2) + "\n",
    );
    const violation = checkRun(repo, "run-1");
    assert.equal(violation.outcome, "CONSTRAINT_VIOLATION");
    assert.equal(violation.violations?.length, 1);
  } finally {
    cleanup();
  }
});

test("checkpoint tamper while parked fails loudly on resume", () => {
  const { repo, policy, cleanup } = makeFixtureRepo();
  try {
    startRun(repo, "run-tamper", "T-101", policy);
    writeFileSync(join(repo, "src/billing/ledger.ts"), "export function recordCharge(c: number): number { return c * 2; }\n");
    const parked = checkRun(repo, "run-tamper");
    assert.equal(parked.outcome, "PARKED");
    assert.equal(parked.events[0].kind, "scope_boundary_crossed");

    steerTicket({ repo, ticketId: parked.ticketId!, decision: "APPROVE", note: "ok" });

    // Tamper with worktree after parking
    writeFileSync(join(repo, "src/webhooks/handler.ts"), "// tampered while parked\n");
    assert.throws(() => resumeRun(repo, "run-tamper"), CheckpointMismatchError);
  } finally {
    cleanup();
  }
});

test("SPLIT decision creates a separate git branch and rolls back current worktree", () => {
  const { repo, policy, cleanup } = makeFixtureRepo();
  try {
    startRun(repo, "run-split", "T-102", policy);
    writeFileSync(
      join(repo, "src/public-api.ts"),
      "export function verifyWebhook(payload: string, sig: string, secret: string): boolean {\n  return Boolean(payload && sig && secret);\n}\n",
    );
    const parked = checkRun(repo, "run-split");
    assert.equal(parked.outcome, "PARKED");
    assert.equal(parked.events[0].kind, "public_api_changed");

    steerTicket({ repo, ticketId: parked.ticketId!, decision: "SPLIT", note: "Move signature change to follow-up PR" });
    const resumed = resumeRun(repo, "run-split");
    assert.equal(resumed.action, "SPLIT_AND_CONTINUE");
    assert.ok(resumed.splitBranch);

    // Current worktree has original signature restored
    assert.doesNotMatch(readFileSync(join(repo, "src/public-api.ts"), "utf8"), /secret: string/);
    // Split branch preserves the proposed signature change
    const splitContent = execFileSync("git", ["show", `${resumed.splitBranch}:src/public-api.ts`], { cwd: repo, encoding: "utf8" });
    assert.match(splitContent, /secret: string/);
  } finally {
    cleanup();
  }
});

test("crash/restart durability across separate CLI processes and concurrent steer idempotency", () => {
  const { repo, policy, cleanup } = makeFixtureRepo();
  try {
    const policyFile = join(repo, "policy.json");
    writeFileSync(policyFile, JSON.stringify(policy));

    // Process 1: init + start + edit + check (parks and exits)
    assert.equal(spawnSync("node", [CLI, "init", "--repo", repo]).status, 0);
    assert.equal(spawnSync("node", [CLI, "start", "--repo", repo, "--run", "run-crash", "--task", "T-200", "--policy", policyFile]).status, 0);
    writeFileSync(join(repo, "src/billing/ledger.ts"), "export function recordCharge(c: number): number { return c + 1; }\n");
    const chk = spawnSync("node", [CLI, "check", "--repo", repo, "--run", "run-crash", "--json"], { encoding: "utf8" });
    assert.equal(chk.status, 2); // PARKED
    const chkOut = JSON.parse(chk.stdout);
    const ticketId = chkOut.ticketId as string;

    // Process 2 (after process 1 exited): inbox still shows open ticket
    const openTickets = listInbox(repo);
    assert.equal(openTickets.length, 1);
    assert.equal(openTickets[0].ticketId, ticketId);

    // Concurrent/duplicate steer: first wins, second is a clean no-op (applied: false)
    const first = steerTicket({ repo, ticketId, decision: "APPROVE", note: "needed for webhook fee", promoteRule: true });
    const second = steerTicket({ repo, ticketId, decision: "ABORT", note: "late conflicting decision" });
    assert.equal(first.applied, true);
    assert.equal(second.applied, false);
    assert.equal(second.ticket.decision, "APPROVE");

    // Process 3: resume succeeds and second resume is idempotent
    const r1 = spawnSync("node", [CLI, "resume", "--repo", repo, "--run", "run-crash", "--json"], { encoding: "utf8" });
    assert.equal(r1.status, 0);
    assert.equal(JSON.parse(r1.stdout).action, "CONTINUE");

    const r2 = spawnSync("node", [CLI, "resume", "--repo", repo, "--run", "run-crash", "--json"], { encoding: "utf8" });
    assert.equal(r2.status, 0);
    assert.equal(JSON.parse(r2.stdout).action, "ALREADY_RESUMED");
  } finally {
    cleanup();
  }
});
