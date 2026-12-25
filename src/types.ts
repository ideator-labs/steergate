export type CommitmentKind =
  | "dependency_added"
  | "public_api_changed"
  | "scope_boundary_crossed"
  | "new_top_level_module"
  | "rule_violated";

export interface PolicyTriggers {
  dependencyAdded: boolean;
  publicApiChanged: boolean;
  scopeBoundaryCrossed: boolean;
  newTopLevelModule: boolean;
}

export interface TaskPolicy {
  allowedPaths: string[];
  publicApiPaths: string[];
  topLevelRoots: string[];
  triggers: PolicyTriggers;
}

export interface CommitmentEvent {
  kind: CommitmentKind;
  fingerprint: string;
  file: string;
  subject: string;
  summary: string;
  detail: string;
}

export type RunStatus =
  | "RUNNING"
  | "PARKED"
  | "RESUMED"
  | "SPLIT"
  | "ABORTED"
  | "COMPLETED";

export type SteeringDecision = "APPROVE" | "REDIRECT" | "SPLIT" | "ABORT";

export interface SteeringDirective {
  ticketId: string;
  decision: SteeringDecision;
  note: string;
  forbidFingerprints: string[];
  createdAt: string;
}

export interface RunRecord {
  runId: string;
  taskId: string;
  status: RunStatus;
  policy: TaskPolicy;
  baseTreeSha: string;
  parkedTreeSha: string | null;
  activeTicketId: string | null;
  directives: SteeringDirective[];
  createdAt: string;
  updatedAt: string;
}

export interface SteeringTicket {
  ticketId: string;
  runId: string;
  taskId: string;
  status: "OPEN" | "DECIDED";
  checkpointTreeSha: string;
  rollbackTreeSha: string;
  events: CommitmentEvent[];
  decision: SteeringDecision | null;
  note: string | null;
  forbidFingerprints: string[];
  promotedRuleId: string | null;
  splitBranch: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface DecisionRule {
  ruleId: string;
  kind: CommitmentKind;
  fingerprint: string;
  subject: string;
  effect: "ALLOW" | "FORBID";
  rationale: string;
  sourceTicketId: string;
  createdAt: string;
}

export interface CheckResult {
  outcome: "PASS" | "PARKED" | "CONSTRAINT_VIOLATION";
  runId: string;
  treeSha: string;
  events: CommitmentEvent[];
  autoAllowedByRules: string[];
  ticketId?: string;
  violations?: { event: CommitmentEvent; reason: string }[];
}
