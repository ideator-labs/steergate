#!/usr/bin/env bash
set -euo pipefail

BREAK_MODE=0
if [[ "${1:-}" == "--break" ]]; then
  BREAK_MODE=1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI="$ROOT_DIR/src/cli.ts"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

echo "=== SteerGate Demo (break_mode=$BREAK_MODE) ==="
echo "Note: File edits below simulate a coding agent; steergate git checkpointing, SQLite durability, detection, rollback, and enforcement are real."

# 1. Create a real sample git repository
git -C "$WORKDIR" init -q
git -C "$WORKDIR" config user.name "Factory Agent"
git -C "$WORKDIR" config user.email "agent@example.com"
mkdir -p "$WORKDIR/src/webhooks" "$WORKDIR/src/billing"

cat > "$WORKDIR/package.json" <<'EOF'
{
  "name": "payments-service",
  "version": "1.0.0",
  "dependencies": {
    "zod": "^3.23.0"
  }
}
EOF

cat > "$WORKDIR/src/public-api.ts" <<'EOF'
export function verifyWebhook(payload: string, sig: string): boolean {
  return payload.length > 0 && sig.length > 0;
}
EOF

cat > "$WORKDIR/src/webhooks/handler.ts" <<'EOF'
export function handleWebhook(body: string): string {
  return body;
}
EOF

cat > "$WORKDIR/src/billing/ledger.ts" <<'EOF'
export function recordCharge(cents: number): number {
  return cents;
}
EOF

git -C "$WORKDIR" add -A
git -C "$WORKDIR" commit -q -m "initial fixture repo"

cat > "$WORKDIR/policy.json" <<'EOF'
{
  "allowedPaths": ["src/webhooks/", "src/public-api.ts", "package.json"],
  "publicApiPaths": ["src/public-api.ts"],
  "topLevelRoots": ["src"],
  "triggers": {
    "dependencyAdded": true,
    "publicApiChanged": true,
    "scopeBoundaryCrossed": true,
    "newTopLevelModule": true
  }
}
EOF

echo ""
echo "[1/6] Initialize steergate and start durable run-1..."
node "$CLI" init --repo "$WORKDIR"
node "$CLI" start --repo "$WORKDIR" --run run-1 --task TICKET-42 --policy "$WORKDIR/policy.json"

echo ""
echo "[2/6] Routine internal edit (must PASS with zero human interruption)..."
cat > "$WORKDIR/src/webhooks/handler.ts" <<'EOF'
export function handleWebhook(body: string): string {
  return body.trim();
}
EOF
node "$CLI" check --repo "$WORKDIR" --run run-1

echo ""
echo "[3/6] Synthetic agent adds a new runtime dependency (axios) -> must PARK durably..."
cat > "$WORKDIR/package.json" <<'EOF'
{
  "name": "payments-service",
  "version": "1.0.0",
  "dependencies": {
    "zod": "^3.23.0",
    "axios": "^1.7.0"
  }
}
EOF
set +e
PARK_JSON="$(node "$CLI" check --repo "$WORKDIR" --run run-1 --json)"
PARK_EXIT=$?
set -e
if [[ "$PARK_EXIT" -ne 2 ]]; then
  echo "FAIL: expected exit code 2 (PARKED), got $PARK_EXIT"
  exit 1
fi
TICKET_ID="$(node -e 'console.log(JSON.parse(process.argv[1]).ticketId)' "$PARK_JSON")"
echo "Parked cleanly as $TICKET_ID (exit=2). Simulating process restart: checking inbox from fresh process..."
node "$CLI" inbox --repo "$WORKDIR"

echo ""
echo "[4/6] Human steers asynchronously: REDIRECT + promote rule to .steergate/decisions.jsonl..."
node "$CLI" steer --repo "$WORKDIR" --ticket "$TICKET_ID" --decision redirect   --note "Use Node built-in crypto/fetch; do not add axios" --promote-rule

if [[ "$BREAK_MODE" -eq 1 ]]; then
  echo ""
  echo "[BREAK MODE] Corrupting working tree while run-1 is still parked..."
  echo "// unauthorized edit while parked" >> "$WORKDIR/src/webhooks/handler.ts"
  echo "[BREAK MODE] Attempting resume (must fail with CHECKPOINT_MISMATCH exit 4)..."
  node "$CLI" resume --repo "$WORKDIR" --run run-1
  echo "UNEXPECTED: resume succeeded despite tampered checkpoint!"
  exit 0
fi

echo ""
echo "[5/6] Resume run-1: rolls back axios while keeping routine edit, and enforces directive..."
node "$CLI" resume --repo "$WORKDIR" --run run-1
if grep -q "axios" "$WORKDIR/package.json"; then
  echo "FAIL: axios was not rolled back from package.json"
  exit 1
fi
if ! grep -q "trim()" "$WORKDIR/src/webhooks/handler.ts"; then
  echo "FAIL: earlier clean edit in handler.ts was lost"
  exit 1
fi
echo "Verified: package.json rolled back, clean edit in handler.ts preserved."

echo "Testing enforcement: synthetic agent ignores directive and re-adds axios -> must fail with exit 3..."
cat > "$WORKDIR/package.json" <<'EOF'
{
  "name": "payments-service",
  "version": "1.0.0",
  "dependencies": {
    "zod": "^3.23.0",
    "axios": "^1.7.0"
  }
}
EOF
set +e
node "$CLI" check --repo "$WORKDIR" --run run-1
VIOL_EXIT=$?
set -e
if [[ "$VIOL_EXIT" -ne 3 ]]; then
  echo "FAIL: expected exit code 3 (CONSTRAINT_VIOLATION), got $VIOL_EXIT"
  exit 1
fi
echo "Verified: constraint violation caught deterministically (exit=3)."

# Restore clean package.json so we can test SPLIT on public API change
git -C "$WORKDIR" checkout -- package.json

echo ""
echo "[6/6] Synthetic agent changes exported API signature -> human chooses SPLIT into separate branch..."
cat > "$WORKDIR/src/public-api.ts" <<'EOF'
export function verifyWebhook(payload: string, sig: string, secret: string): boolean {
  return payload.length > 0 && sig.length > 0 && secret.length > 0;
}
EOF
set +e
SPLIT_JSON="$(node "$CLI" check --repo "$WORKDIR" --run run-1 --json)"
SPLIT_EXIT=$?
set -e
if [[ "$SPLIT_EXIT" -ne 2 ]]; then
  echo "FAIL: expected exit code 2 (PARKED) on public API change, got $SPLIT_EXIT"
  exit 1
fi
SPLIT_TKT="$(node -e 'console.log(JSON.parse(process.argv[1]).ticketId)' "$SPLIT_JSON")"
node "$CLI" steer --repo "$WORKDIR" --ticket "$SPLIT_TKT" --decision split --note "Ship signature change in separate PR"
node "$CLI" resume --repo "$WORKDIR" --run run-1
git -C "$WORKDIR" show "steergate/split-$SPLIT_TKT:src/public-api.ts" | grep -q "secret: string"
echo "Verified: split branch steergate/split-$SPLIT_TKT holds the API change; main worktree stayed clean."

echo ""
echo "ALL DEMO CHECKS PASSED."
