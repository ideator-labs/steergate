# AGENTS.md

Handoff guide for downstream coding agents working on SteerGate with no prior context.

## Goal and Claim

SteerGate provides deterministic structural-commitment steering gates for unattended coding-agent factories. Instead of asking humans to approve every tool call or letting background agents run completely unchecked until PR review, SteerGate lets routine edits pass silently and durably parks a run only when a diff crosses a structural commitment boundary (new dependency, public API change, scope crossing, or new top-level module). Humans steer asynchronously (`approve`, `redirect`, `split`, `abort`), and SteerGate enforces the resulting directive across crash/restart and future runs.

## Real vs Stubbed Status

- **Real and verified:**
  - Isolated git working-tree snapshotting (`git add -A -- . :!.steergate` + `git write-tree` on a temp `GIT_INDEX_FILE`) and exact rollback (`git read-tree` + `git checkout-index`).
  - Durable SQLite WAL state machine (`.steergate/state.db`) via Node 24 built-in `node:sqlite` (`DatabaseSync`).
  - Optimistic concurrency guard on `decideTicket` (`WHERE status = 'OPEN'`) and idempotent `resumeRun`.
  - Checkpoint integrity check on resume (`CheckpointMismatchError`, exit code 4).
  - Deterministic detectors for `package.json`, `Cargo.toml`, `go.mod` dependency additions, exported TS/JS symbol changes, `allowedPaths` scope crossings, and new top-level modules.
  - Active run constraint enforcement (exit code 3) and repo-level rule promotion (`.steergate/decisions.jsonl`).
  - `SPLIT` decision creating a real git branch (`steergate/split-<ticketId>`) from the parked tree SHA.
- **Synthetic / Not yet built:**
  - `demo.sh` simulates agent edits using shell scripts; no live LLM or harness integration is invoked in the POC.
  - No Claude Code / Codex / Hivemind OS PreToolUse adapter binary wrapper yet (the CLI exit codes 0/2/3/4 are designed for direct hook integration).
  - No Slack, GitHub issue comment, or web UI inbox adapter yet.

## Core Data Shape

Defined in `src/types.ts`:
- `TaskPolicy`: `allowedPaths`, `publicApiPaths`, `topLevelRoots`, `triggers`.
- `CommitmentEvent`: `kind`, `fingerprint` (SHA-256 of kind|file|subject), `file`, `subject`, `summary`, `detail`.
- `RunRecord`: durable state (`RUNNING | PARKED | RESUMED | SPLIT | ABORTED | COMPLETED`), `baseTreeSha`, `parkedTreeSha`, `activeTicketId`, `directives[]`.
- `SteeringTicket`: `OPEN | DECIDED`, `checkpointTreeSha`, `rollbackTreeSha`, `events[]`, `decision`, `note`, `forbidFingerprints[]`, `promotedRuleId`, `splitBranch`.
- `DecisionRule`: append-only JSONL record in `.steergate/decisions.jsonl` with `fingerprint`, `effect` (`ALLOW | FORBID`), `rationale`.

## Repo Map

- `src/types.ts` - All core domain types and state machine unions.
- `src/git.ts` - Isolated git tree snapshotting, tree diffing, restoration, and split-branch creation.
- `src/detect.ts` - Deterministic structural commitment detectors and fingerprinting.
- `src/store.ts` - SQLite WAL persistence (`runs` and `tickets` tables) and JSONL rule ledger.
- `src/engine.ts` - Orchestration logic (`startRun`, `checkRun`, `steerTicket`, `resumeRun`, `listInbox`, `getRunStatus`).
- `src/cli.ts` - CLI entrypoint with semantic exit codes (0=PASS/OK, 2=PARKED, 3=CONSTRAINT_VIOLATION, 4=CHECKPOINT_MISMATCH, 1=ERROR).
- `test/steergate.test.ts` - Unit, rollback, tamper, split-branch, crash/restart, and concurrency tests.
- `demo.sh` - Observable end-to-end demo with `--break` mode.

## Fresh-Clone Setup, Run, and Verify

Prerequisites: Node.js 24+ and `git`. Zero npm install required.

```bash
node --test test/*.test.ts
./demo.sh
./demo.sh --break && echo "ERROR: break mode should have failed" || echo "OK: break mode failed as expected"
```

## Design Decisions

1. **Zero external dependencies on Node 24:** Uses built-in `node:sqlite`, `node:test`, and native TypeScript type-stripping so fresh clones work offline and inside restricted corporate networks.
2. **Isolated `GIT_INDEX_FILE` for snapshots:** Never mutates the repo's real git staging area or creates noisy WIP commits while snapshotting working trees.
3. **Rollback to `rollbackTreeSha`, not `HEAD`:** When a human chooses `REDIRECT` or `SPLIT`, only the triggering step is undone; all earlier clean edits that passed previous `check` calls are preserved.
4. **Separate `decisions.jsonl` from `state.db`:** Ephemeral run state stays local in SQLite (`.steergate/state.db`), while promoted architectural rules live in plain append-only JSONL (`.steergate/decisions.jsonl`) that teams can commit to git.

## Known Limits

- `extractExportedSignatures` in `src/detect.ts` uses single-line regexes for TS/JS exports; multiline signatures, re-exports (`export { a } from ...`), and Go/Rust/Python public API diffs are not parsed yet.
- `pyproject.toml` dependency diffing is not implemented yet.
- `restoreWorkingTree` removes untracked files outside `.steergate/`; repos with large ignored build caches should keep them in `.gitignore` (already respected by `git clean -fd`).
- No TTL or escalation policy on parked tickets yet.

## Prioritized Next Steps

1. **Tree-sitter or compiler-API public API diffing (TS, Go, Rust, Python):**
   - *Done when:* Multiline exported function signatures, struct/interface field changes, and `export { ... }` re-exports trigger `public_api_changed` accurately, while internal refactors and comments do not, covered by fixture tests for all 4 languages.
2. **Claude Code / OpenCode / Hivemind OS hook adapter:**
   - *Done when:* A `steergate hook --harness claude-code` subcommand reads PreToolUse/PostToolUse JSON on stdin, maps exit codes 0/2/3 to harness-native park/block payloads, and passes an integration test against recorded hook transcripts.
3. **Workflow Core / graphrun durable wait-event bridge:**
   - *Done when:* `PARKED` emits a durable wait-for-event token and `steer` signals the workflow engine to resume the worker without polling, verified by a crash-mid-wait restart test.
4. **Async inbox adapters (GitHub PR/Issue comment + Slack):**
   - *Done when:* Open tickets post a compact diff card with fingerprint and accept `/steer approve|redirect|split` replies idempotently.

## Working Rules

- Keep core detectors deterministic and fast (<50ms); never require an LLM call to decide whether a structural boundary was crossed.
- Preserve exit code semantics (0, 2, 3, 4) so external harnesses can automate against the CLI.
- Never silently swallow `CheckpointMismatchError`.

## Sources

- Chen, Zhu, and Zheng, *Who Is Watching Now, LLM or Human? How People Supervise AI Agents Once Approval Is Automated*, arXiv:2612.36092 (Dec 22, 2026): https://arxiv.org/abs/2612.36092
- Vinci Rufus, *The State of Software Factories: December 2026* (Dec 16, 2026): https://www.vincirufus.com/en/posts/state-of-software-factories/
- PostHog TasteLab (Dec 2026): https://github.com/postHog/tastelab
- Salerno et al., *How Practitioners Oversee Coding Agents*, arXiv:2610.06047 (Oct 2026): https://arxiv.org/abs/2610.06047
