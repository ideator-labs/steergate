import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CommitmentEvent,
  DecisionRule,
  RunRecord,
  RunStatus,
  SteeringDecision,
  SteeringDirective,
  SteeringTicket,
  TaskPolicy,
} from "./types.ts";

export class SteerStore {
  readonly dir: string;
  readonly dbPath: string;
  readonly decisionsPath: string;
  private db: DatabaseSync;

  constructor(repo: string) {
    this.dir = join(repo, ".steergate");
    this.dbPath = join(this.dir, "state.db");
    this.decisionsPath = join(this.dir, "decisions.jsonl");
    mkdirSync(this.dir, { recursive: true });
    if (!existsSync(this.decisionsPath)) {
      writeFileSync(this.decisionsPath, "", "utf8");
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        base_tree_sha TEXT NOT NULL,
        parked_tree_sha TEXT,
        active_ticket_id TEXT,
        directives_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tickets (
        ticket_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        checkpoint_tree_sha TEXT NOT NULL,
        rollback_tree_sha TEXT NOT NULL,
        events_json TEXT NOT NULL,
        decision TEXT,
        note TEXT,
        forbid_fingerprints_json TEXT NOT NULL,
        promoted_rule_id TEXT,
        split_branch TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  createRun(runId: string, taskId: string, policy: TaskPolicy, baseTreeSha: string): RunRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO runs (
          run_id, task_id, status, policy_json, base_tree_sha,
          parked_tree_sha, active_ticket_id, directives_json, created_at, updated_at
        ) VALUES (?, ?, 'RUNNING', ?, ?, NULL, NULL, '[]', ?, ?)
      `)
      .run(runId, taskId, JSON.stringify(policy), baseTreeSha, now, now);
    return this.getRun(runId)!;
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      runId: String(row.run_id),
      taskId: String(row.task_id),
      status: String(row.status) as RunStatus,
      policy: JSON.parse(String(row.policy_json)) as TaskPolicy,
      baseTreeSha: String(row.base_tree_sha),
      parkedTreeSha: row.parked_tree_sha ? String(row.parked_tree_sha) : null,
      activeTicketId: row.active_ticket_id ? String(row.active_ticket_id) : null,
      directives: JSON.parse(String(row.directives_json)) as SteeringDirective[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  updateRun(
    runId: string,
    patch: Partial<{
      status: RunStatus;
      baseTreeSha: string;
      parkedTreeSha: string | null;
      activeTicketId: string | null;
      directives: SteeringDirective[];
    }>,
  ): RunRecord {
    const current = this.getRun(runId);
    if (!current) throw new Error(`Run not found: ${runId}`);
    const now = new Date().toISOString();
    this.db
      .prepare(`
        UPDATE runs
        SET status = ?, base_tree_sha = ?, parked_tree_sha = ?, active_ticket_id = ?, directives_json = ?, updated_at = ?
        WHERE run_id = ?
      `)
      .run(
        patch.status ?? current.status,
        patch.baseTreeSha ?? current.baseTreeSha,
        patch.parkedTreeSha !== undefined ? patch.parkedTreeSha : current.parkedTreeSha,
        patch.activeTicketId !== undefined ? patch.activeTicketId : current.activeTicketId,
        JSON.stringify(patch.directives ?? current.directives),
        now,
        runId,
      );
    return this.getRun(runId)!;
  }

  createTicket(input: {
    ticketId: string;
    runId: string;
    taskId: string;
    checkpointTreeSha: string;
    rollbackTreeSha: string;
    events: CommitmentEvent[];
  }): SteeringTicket {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO tickets (
          ticket_id, run_id, task_id, status, checkpoint_tree_sha, rollback_tree_sha,
          events_json, decision, note, forbid_fingerprints_json, promoted_rule_id, split_branch, created_at, decided_at
        ) VALUES (?, ?, ?, 'OPEN', ?, ?, ?, NULL, NULL, '[]', NULL, NULL, ?, NULL)
      `)
      .run(
        input.ticketId,
        input.runId,
        input.taskId,
        input.checkpointTreeSha,
        input.rollbackTreeSha,
        JSON.stringify(input.events),
        now,
      );
    return this.getTicket(input.ticketId)!;
  }

  getTicket(ticketId: string): SteeringTicket | null {
    const row = this.db.prepare("SELECT * FROM tickets WHERE ticket_id = ?").get(ticketId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.hydrateTicket(row);
  }

  listOpenTickets(): SteeringTicket[] {
    const rows = this.db
      .prepare("SELECT * FROM tickets WHERE status = 'OPEN' ORDER BY created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.hydrateTicket(r));
  }

  /**
   * Atomically record a human decision on an OPEN ticket (optimistic concurrency guard: WHERE status = 'OPEN').
   * Returns { applied: true, ticket } for the winning writer, or { applied: false, ticket } if already decided.
   */
  decideTicket(input: {
    ticketId: string;
    decision: SteeringDecision;
    note: string;
    forbidFingerprints: string[];
    promotedRuleId: string | null;
  }): { applied: boolean; ticket: SteeringTicket } {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`
        UPDATE tickets
        SET status = 'DECIDED', decision = ?, note = ?, forbid_fingerprints_json = ?, promoted_rule_id = ?, decided_at = ?
        WHERE ticket_id = ? AND status = 'OPEN'
      `)
      .run(
        input.decision,
        input.note,
        JSON.stringify(input.forbidFingerprints),
        input.promotedRuleId,
        now,
        input.ticketId,
      );
    const ticket = this.getTicket(input.ticketId);
    if (!ticket) throw new Error(`Ticket not found: ${input.ticketId}`);
    return { applied: Number(res.changes) === 1, ticket };
  }

  setTicketSplitBranch(ticketId: string, branchName: string): void {
    this.db.prepare("UPDATE tickets SET split_branch = ? WHERE ticket_id = ?").run(branchName, ticketId);
  }

  loadRules(): DecisionRule[] {
    if (!existsSync(this.decisionsPath)) return [];
    const raw = readFileSync(this.decisionsPath, "utf8").trim();
    if (!raw) return [];
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as DecisionRule);
  }

  appendRule(rule: DecisionRule): void {
    appendFileSync(this.decisionsPath, JSON.stringify(rule) + "\n", "utf8");
  }

  private hydrateTicket(row: Record<string, unknown>): SteeringTicket {
    return {
      ticketId: String(row.ticket_id),
      runId: String(row.run_id),
      taskId: String(row.task_id),
      status: String(row.status) as "OPEN" | "DECIDED",
      checkpointTreeSha: String(row.checkpoint_tree_sha),
      rollbackTreeSha: String(row.rollback_tree_sha),
      events: JSON.parse(String(row.events_json)) as CommitmentEvent[],
      decision: row.decision ? (String(row.decision) as SteeringDecision) : null,
      note: row.note ? String(row.note) : null,
      forbidFingerprints: JSON.parse(String(row.forbid_fingerprints_json)) as string[],
      promotedRuleId: row.promoted_rule_id ? String(row.promoted_rule_id) : null,
      splitBranch: row.split_branch ? String(row.split_branch) : null,
      createdAt: String(row.created_at),
      decidedAt: row.decided_at ? String(row.decided_at) : null,
    };
  }
}
