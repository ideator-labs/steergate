import { randomUUID } from "node:crypto";
import { detectCommitments } from "./detect.ts";
import { createSplitBranch, restoreWorkingTree, snapshotWorkingTree } from "./git.ts";
import { SteerStore } from "./store.ts";
import type {
  CheckResult,
  CommitmentEvent,
  DecisionRule,
  RunRecord,
  SteeringDecision,
  SteeringDirective,
  SteeringTicket,
  TaskPolicy,
} from "./types.ts";

export interface ResumeResult {
  action: "CONTINUE" | "CONTINUE_WITH_DIRECTIVE" | "SPLIT_AND_CONTINUE" | "ABORTED" | "ALREADY_RESUMED";
  runId: string;
  ticketId: string;
  directive?: string;
  splitBranch?: string;
  activeTreeSha: string;
}

export class CheckpointMismatchError extends Error {
  readonly expected: string;
  readonly actual: string;
  constructor(expected: string, actual: string) {
    super(`CHECKPOINT_MISMATCH: working tree changed while parked (expected ${expected.slice(0, 10)}, got ${actual.slice(0, 10)})`);
    this.name = "CheckpointMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

export function startRun(repo: string, runId: string, taskId: string, policy: TaskPolicy): RunRecord {
  const store = new SteerStore(repo);
  try {
    const baseTreeSha = snapshotWorkingTree(repo);
    return store.createRun(runId, taskId, policy, baseTreeSha);
  } finally {
    store.close();
  }
}

export function checkRun(repo: string, runId: string): CheckResult {
  const store = new SteerStore(repo);
  try {
    const run = store.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status === "PARKED") {
      throw new Error(`Run ${runId} is already PARKED on ticket ${run.activeTicketId}. Steer and resume first.`);
    }
    if (run.status === "ABORTED") {
      throw new Error(`Run ${runId} was ABORTED and cannot continue.`);
    }

    const currentTreeSha = snapshotWorkingTree(repo);
    const rawEvents = detectCommitments(repo, run.baseTreeSha, currentTreeSha, run.policy);
    const rules = store.loadRules();

    // 1. Check active run directives (from prior REDIRECTs) and promoted FORBID rules
    const violations: { event: CommitmentEvent; reason: string }[] = [];
    const remaining: CommitmentEvent[] = [];
    const autoAllowedByRules: string[] = [];

    for (const ev of rawEvents) {
      // Check active run directives first
      const matchingDirective = run.directives.find((d) =>
        d.forbidFingerprints.includes(ev.fingerprint),
      );
      if (matchingDirective) {
        violations.push({
          event: ev,
          reason: `Violates steering directive from ${matchingDirective.ticketId}: "${matchingDirective.note}"`,
        });
        continue;
      }

      // Check repo-level promoted rules (newest wins)
      const matchingRule = [...rules].reverse().find((r) => r.fingerprint === ev.fingerprint);
      if (matchingRule) {
        if (matchingRule.effect === "FORBID") {
          violations.push({
            event: ev,
            reason: `Violates promoted repo rule ${matchingRule.ruleId}: "${matchingRule.rationale}"`,
          });
          continue;
        }
        if (matchingRule.effect === "ALLOW") {
          autoAllowedByRules.push(`${matchingRule.ruleId} (${ev.summary})`);
          continue;
        }
      }

      remaining.push(ev);
    }

    if (violations.length > 0) {
      return {
        outcome: "CONSTRAINT_VIOLATION",
        runId,
        treeSha: currentTreeSha,
        events: rawEvents,
        autoAllowedByRules,
        violations,
      };
    }

    // 2. If no unapproved commitments remain, advance baseTreeSha cleanly
    if (remaining.length === 0) {
      store.updateRun(runId, { baseTreeSha: currentTreeSha, status: "RUNNING" });
      return {
        outcome: "PASS",
        runId,
        treeSha: currentTreeSha,
        events: [],
        autoAllowedByRules,
      };
    }

    // 3. Otherwise, durably park the run with a steering ticket
    const ticketId = `tkt_${randomUUID().slice(0, 8)}`;
    store.createTicket({
      ticketId,
      runId,
      taskId: run.taskId,
      checkpointTreeSha: currentTreeSha,
      rollbackTreeSha: run.baseTreeSha,
      events: remaining,
    });
    store.updateRun(runId, {
      status: "PARKED",
      parkedTreeSha: currentTreeSha,
      activeTicketId: ticketId,
    });

    return {
      outcome: "PARKED",
      runId,
      treeSha: currentTreeSha,
      events: remaining,
      autoAllowedByRules,
      ticketId,
    };
  } finally {
    store.close();
  }
}

export function steerTicket(input: {
  repo: string;
  ticketId: string;
  decision: SteeringDecision;
  note?: string;
  promoteRule?: boolean;
}): { applied: boolean; ticket: SteeringTicket; promotedRules: DecisionRule[] } {
  const store = new SteerStore(input.repo);
  try {
    const existing = store.getTicket(input.ticketId);
    if (!existing) throw new Error(`Ticket not found: ${input.ticketId}`);

    const note = input.note?.trim() ?? "";
    const forbidFingerprints =
      input.decision === "REDIRECT" || input.decision === "ABORT"
        ? existing.events.map((e) => e.fingerprint)
        : [];

    const firstRuleId = input.promoteRule && (input.decision === "APPROVE" || input.decision === "REDIRECT")
      ? `rule_${randomUUID().slice(0, 8)}`
      : null;

    const { applied, ticket } = store.decideTicket({
      ticketId: input.ticketId,
      decision: input.decision,
      note,
      forbidFingerprints,
      promotedRuleId: firstRuleId,
    });

    const promotedRules: DecisionRule[] = [];
    if (applied && input.promoteRule && (input.decision === "APPROVE" || input.decision === "REDIRECT")) {
      const effect: "ALLOW" | "FORBID" = input.decision === "APPROVE" ? "ALLOW" : "FORBID";
      for (let i = 0; i < ticket.events.length; i++) {
        const ev = ticket.events[i];
        const rule: DecisionRule = {
          ruleId: i === 0 && firstRuleId ? firstRuleId : `rule_${randomUUID().slice(0, 8)}`,
          kind: ev.kind,
          fingerprint: ev.fingerprint,
          subject: ev.subject,
          effect,
          rationale: note || `Promoted from ${ticket.ticketId} (${input.decision})`,
          sourceTicketId: ticket.ticketId,
          createdAt: new Date().toISOString(),
        };
        store.appendRule(rule);
        promotedRules.push(rule);
      }
    }

    return { applied, ticket, promotedRules };
  } finally {
    store.close();
  }
}

export function resumeRun(repo: string, runId: string): ResumeResult {
  const store = new SteerStore(repo);
  try {
    const run = store.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);

    // Idempotent resume if already resumed
    if (run.status === "RESUMED" || run.status === "RUNNING") {
      return {
        action: "ALREADY_RESUMED",
        runId,
        ticketId: run.activeTicketId ?? "none",
        activeTreeSha: run.baseTreeSha,
      };
    }

    if (run.status !== "PARKED" || !run.activeTicketId) {
      throw new Error(`Run ${runId} is in state ${run.status} and cannot be resumed.`);
    }

    const ticket = store.getTicket(run.activeTicketId);
    if (!ticket) throw new Error(`Active ticket missing: ${run.activeTicketId}`);
    if (ticket.status !== "DECIDED" || !ticket.decision) {
      throw new Error(`Ticket ${ticket.ticketId} is still OPEN. Run "steergate steer" first.`);
    }

    // Verify working tree integrity against checkpointTreeSha before applying any action
    const actualTreeSha = snapshotWorkingTree(repo);
    if (actualTreeSha !== ticket.checkpointTreeSha) {
      throw new CheckpointMismatchError(ticket.checkpointTreeSha, actualTreeSha);
    }

    const directiveEntry: SteeringDirective = {
      ticketId: ticket.ticketId,
      decision: ticket.decision,
      note: ticket.note ?? "",
      forbidFingerprints: ticket.forbidFingerprints,
      createdAt: new Date().toISOString(),
    };
    const nextDirectives = [...run.directives, directiveEntry];

    if (ticket.decision === "APPROVE") {
      store.updateRun(runId, {
        status: "RESUMED",
        baseTreeSha: ticket.checkpointTreeSha,
        parkedTreeSha: null,
        activeTicketId: null,
        directives: nextDirectives,
      });
      return {
        action: "CONTINUE",
        runId,
        ticketId: ticket.ticketId,
        directive: ticket.note ?? undefined,
        activeTreeSha: ticket.checkpointTreeSha,
      };
    }

    if (ticket.decision === "REDIRECT") {
      restoreWorkingTree(repo, ticket.rollbackTreeSha);
      store.updateRun(runId, {
        status: "RESUMED",
        baseTreeSha: ticket.rollbackTreeSha,
        parkedTreeSha: null,
        activeTicketId: null,
        directives: nextDirectives,
      });
      return {
        action: "CONTINUE_WITH_DIRECTIVE",
        runId,
        ticketId: ticket.ticketId,
        directive: ticket.note ?? "",
        activeTreeSha: ticket.rollbackTreeSha,
      };
    }

    if (ticket.decision === "SPLIT") {
      const branchName = `steergate/split-${ticket.ticketId}`;
      createSplitBranch(
        repo,
        branchName,
        ticket.checkpointTreeSha,
        `steergate split from ${runId} (${ticket.ticketId}): ${ticket.note || "split into separate PR"}`,
      );
      store.setTicketSplitBranch(ticket.ticketId, branchName);
      restoreWorkingTree(repo, ticket.rollbackTreeSha);
      store.updateRun(runId, {
        status: "RESUMED",
        baseTreeSha: ticket.rollbackTreeSha,
        parkedTreeSha: null,
        activeTicketId: null,
        directives: nextDirectives,
      });
      return {
        action: "SPLIT_AND_CONTINUE",
        runId,
        ticketId: ticket.ticketId,
        directive: ticket.note ?? undefined,
        splitBranch: branchName,
        activeTreeSha: ticket.rollbackTreeSha,
      };
    }

    // ABORT
    restoreWorkingTree(repo, ticket.rollbackTreeSha);
    store.updateRun(runId, {
      status: "ABORTED",
      baseTreeSha: ticket.rollbackTreeSha,
      parkedTreeSha: null,
      activeTicketId: null,
      directives: nextDirectives,
    });
    return {
      action: "ABORTED",
      runId,
      ticketId: ticket.ticketId,
      directive: ticket.note ?? undefined,
      activeTreeSha: ticket.rollbackTreeSha,
    };
  } finally {
    store.close();
  }
}

export function listInbox(repo: string): SteeringTicket[] {
  const store = new SteerStore(repo);
  try {
    return store.listOpenTickets();
  } finally {
    store.close();
  }
}

export function getRunStatus(repo: string, runId: string): { run: RunRecord; openTicket: SteeringTicket | null; ruleCount: number } {
  const store = new SteerStore(repo);
  try {
    const run = store.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const openTicket = run.activeTicketId ? store.getTicket(run.activeTicketId) : null;
    const ruleCount = store.loadRules().length;
    return { run, openTicket, ruleCount };
  } finally {
    store.close();
  }
}
