#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CheckpointMismatchError, checkRun, getRunStatus, listInbox, resumeRun, startRun, steerTicket } from "./engine.ts";
import { SteerStore } from "./store.ts";
import type { SteeringDecision, TaskPolicy } from "./types.ts";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const [cmd = "help", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { cmd, flags };
}

function reqFlag(flags: Record<string, string | boolean>, name: string): string {
  const v = flags[name];
  if (typeof v !== "string" || !v) {
    throw new Error(`Missing required flag --${name}`);
  }
  return v;
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
const repo = resolve(typeof flags.repo === "string" ? flags.repo : process.cwd());
const jsonMode = Boolean(flags.json);

try {
  if (cmd === "init") {
    const store = new SteerStore(repo);
    store.close();
    const out = { ok: true, repo, db: ".steergate/state.db", decisions: ".steergate/decisions.jsonl" };
    console.log(jsonMode ? JSON.stringify(out) : `Initialized steergate in ${repo}`);
    process.exit(0);
  }

  if (cmd === "start") {
    const runId = reqFlag(flags, "run");
    const taskId = typeof flags.task === "string" ? flags.task : runId;
    const policyPath = reqFlag(flags, "policy");
    const policy = JSON.parse(readFileSync(resolve(policyPath), "utf8")) as TaskPolicy;
    const run = startRun(repo, runId, taskId, policy);
    console.log(jsonMode ? JSON.stringify(run) : `Started run ${run.runId} (task=${run.taskId}, baseTree=${run.baseTreeSha.slice(0, 10)})`);
    process.exit(0);
  }

  if (cmd === "check") {
    const runId = reqFlag(flags, "run");
    const res = checkRun(repo, runId);
    if (jsonMode) {
      console.log(JSON.stringify(res));
    } else if (res.outcome === "PASS") {
      const ruleInfo = res.autoAllowedByRules.length > 0 ? ` (auto-allowed by rules: ${res.autoAllowedByRules.join(", ")})` : "";
      console.log(`PASS run=${runId} tree=${res.treeSha.slice(0, 10)}${ruleInfo}`);
    } else if (res.outcome === "PARKED") {
      console.log(`PARKED run=${runId} ticket=${res.ticketId} checkpoint=${res.treeSha.slice(0, 10)}`);
      for (const ev of res.events) {
        console.log(`  [${ev.kind}] ${ev.summary}`);
        console.log(`    ${ev.detail.replace(/\n/g, "\n    ")}`);
      }
      console.log(`  Action: steergate steer --repo ${repo} --ticket ${res.ticketId} --decision <approve|redirect|split|abort> --note "..."`);
    } else {
      console.error(`CONSTRAINT_VIOLATION run=${runId} tree=${res.treeSha.slice(0, 10)}`);
      for (const v of res.violations ?? []) {
        console.error(`  [${v.event.kind}] ${v.event.summary}`);
        console.error(`    Reason: ${v.reason}`);
      }
    }
    if (res.outcome === "PASS") process.exit(0);
    if (res.outcome === "PARKED") process.exit(2);
    process.exit(3);
  }

  if (cmd === "inbox") {
    const tickets = listInbox(repo);
    if (jsonMode) {
      console.log(JSON.stringify(tickets));
    } else if (tickets.length === 0) {
      console.log("No open steering tickets.");
    } else {
      for (const t of tickets) {
        console.log(`${t.ticketId}  run=${t.runId}  task=${t.taskId}  checkpoint=${t.checkpointTreeSha.slice(0, 10)}`);
        for (const ev of t.events) {
          console.log(`  - [${ev.kind}] ${ev.summary}`);
        }
      }
    }
    process.exit(0);
  }

  if (cmd === "steer") {
    const ticketId = reqFlag(flags, "ticket");
    const rawDec = reqFlag(flags, "decision").toUpperCase();
    if (!["APPROVE", "REDIRECT", "SPLIT", "ABORT"].includes(rawDec)) {
      throw new Error(`Invalid decision "${rawDec}". Expected approve|redirect|split|abort.`);
    }
    const note = typeof flags.note === "string" ? flags.note : "";
    const promoteRule = Boolean(flags["promote-rule"]);
    const res = steerTicket({
      repo,
      ticketId,
      decision: rawDec as SteeringDecision,
      note,
      promoteRule,
    });
    if (jsonMode) {
      console.log(JSON.stringify(res));
    } else {
      console.log(
        res.applied
          ? `DECIDED ticket=${ticketId} decision=${res.ticket.decision} promotedRules=${res.promotedRules.length}`
          : `ALREADY_DECIDED ticket=${ticketId} decision=${res.ticket.decision}`,
      );
    }
    process.exit(0);
  }

  if (cmd === "resume") {
    const runId = reqFlag(flags, "run");
    const res = resumeRun(repo, runId);
    if (jsonMode) {
      console.log(JSON.stringify(res));
    } else {
      console.log(`RESUMED run=${runId} action=${res.action} tree=${res.activeTreeSha.slice(0, 10)}`);
      if (res.directive) console.log(`  Directive: ${res.directive}`);
      if (res.splitBranch) console.log(`  Split branch: ${res.splitBranch}`);
    }
    process.exit(0);
  }

  if (cmd === "status") {
    const runId = reqFlag(flags, "run");
    const res = getRunStatus(repo, runId);
    console.log(jsonMode ? JSON.stringify(res) : `run=${res.run.runId} status=${res.run.status} directives=${res.run.directives.length} rules=${res.ruleCount}`);
    process.exit(0);
  }

  console.log(`steergate - structural-commitment steering gates for coding-agent factories

Commands:
  init    --repo <dir>
  start   --repo <dir> --run <id> --task <id> --policy <policy.json>
  check   --repo <dir> --run <id> [--json]
  inbox   --repo <dir> [--json]
  steer   --repo <dir> --ticket <id> --decision <approve|redirect|split|abort> [--note "..."] [--promote-rule]
  resume  --repo <dir> --run <id> [--json]
  status  --repo <dir> --run <id> [--json]
`);
  process.exit(cmd === "help" ? 0 : 1);
} catch (err) {
  if (err instanceof CheckpointMismatchError) {
    console.error(err.message);
    process.exit(4);
  }
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
