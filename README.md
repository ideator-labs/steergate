# SteerGate

Deterministic structural-commitment steering gates for unattended coding-agent factories.

See [AGENTS.md](./AGENTS.md) for architecture, design decisions, known limits, and handoff instructions for coding agents.

## The Problem

Coding-agent factories face two bad defaults:
1. Ask-on-every-tool-call permission prompts cause approval fatigue and block parallel background fleets.
2. Full auto-mode with safety classifiers only blocks dangerous commands. As Chen, Zhu, and Zheng (arXiv:2612.36092, Dec 2026) showed across 88,787 real Claude Code tasks, 64% of typed human refusals are not safety blocks; they are mid-flight specification steering (choosing a library, narrowing scope, splitting a PR, keeping a public signature intact). When auto-mode removes those pauses, unvetted design choices burn an entire run and surface hours later as rejected PRs.

## What SteerGate Does

SteerGate lets routine internal edits run unattended at full speed and durably parks a run only when a working-tree diff crosses a structural commitment boundary:
- `dependency_added`: new package added to `package.json`, `Cargo.toml`, or `go.mod` (version bumps or script edits do not trigger).
- `public_api_changed`: exported symbol signature added, modified, or removed in configured public entrypoint files (internal body refactors do not trigger).
- `scope_boundary_crossed`: edit outside the ticket's declared `allowedPaths`.
- `new_top_level_module`: new directory introduced under configured source roots.

When a trigger fires, SteerGate:
1. Snapshots the working tree into a real git tree object using an isolated temporary index (leaving the repo's real git index untouched).
2. Parks the run durably in SQLite WAL (`.steergate/state.db`) with a steering ticket that survives process crashes and restarts.
3. Lets a human steer asynchronously with `approve`, `redirect`, `split`, or `abort`, with optional `--promote-rule` to append reusable repo rules to `.steergate/decisions.jsonl`.
4. Verifies the parked checkpoint SHA on `resume`, rolls back rejected commitments cleanly while preserving earlier clean edits, creates a separate git branch on `split`, and deterministically blocks future constraint violations.

## Quickstart

Requires Node.js 24+ (uses built-in `node:sqlite` and native TypeScript execution; zero external npm dependencies) and `git`.

```bash
# Run unit, crash/restart, and concurrency tests
node --test test/*.test.ts

# Run end-to-end demo (simulated agent edits + real steergate engine)
./demo.sh

# Run deliberate failure mode (tampered checkpoint must fail with exit 4)
./demo.sh --break
```

## Honest Status and Limits

- **Real:** git tree snapshotting and rollback via isolated `GIT_INDEX_FILE`, SQLite WAL durable state machine, optimistic concurrency on ticket decisions, deterministic commitment detectors, constraint enforcement, split-branch creation, and JSONL rule promotion.
- **Simulated in demo:** `demo.sh` simulates coding-agent file edits with shell commands rather than invoking a live LLM API.
- **Current limits:** Export signature extraction uses line-level regex matching for TypeScript/JavaScript rather than a full compiler AST (multiline exported signatures and non-JS/TS public APIs are next steps). No Slack/GitHub/webhook inbox adapter yet; steering happens via the CLI.
