#!/usr/bin/env bash
set -euo pipefail
# Run from WSL: bash scripts/soroban/deploy-seed.sh
# Requires: stellar-cli, a funded testnet identity named "vf-deployer".
#
# Deploys the plain DeFi yield-farming stack on Soroban testnet:
#   - reuses the live 1a registry + demo agent account (does NOT redeploy them)
#   - deploys a plain SAC asset (no auth_required) as the yield-farming token
#   - deploys the yield vault wired to that token
#   - authorizes the demo agent in the registry via authorize(agent) (new ABI)
# No RWA/KYC/compliance/guardrail (that layer was removed — plain yield farming).
NET=testnet
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SOROBAN="$ROOT/soroban"
OUT="$ROOT/deployments/stellar-testnet.json"

stellar keys address vf-deployer >/dev/null 2>&1 || \
  stellar keys generate vf-deployer --network "$NET" --fund
ADMIN=$(stellar keys address vf-deployer)

( cd "$SOROBAN" && stellar contract build )
WASM_DIR="$SOROBAN/target/wasm32v1-none/release"
[ -f "$WASM_DIR/autofarm_vault.wasm" ] || WASM_DIR="$SOROBAN/target/wasm32-unknown-unknown/release"

# 1a (registry + demo agent account) + the relayer pubkey already live on testnet —
# reuse, do NOT redeploy (would orphan the existing 1a contracts and churn addresses).
REGISTRY=$(python3 -c "import json;print(json.load(open('$OUT'))['registry'])")
ACCT_HASH=$(python3 -c "import json;print(json.load(open('$OUT'))['agentAccountWasmHash'])")
DEMO_AGENT=$(python3 -c "import json;print(json.load(open('$OUT'))['demoAgentAccount'])")
RELAYER=$(python3 -c "import json;print(json.load(open('$OUT')).get('relayer',''))")

# ---- token: plain SAC asset (no auth_required = open holding, plain DeFi) ----
# Default: deploy a self-minted VFUSD SAC (deployer = issuer + SAC admin → can mint the demo
# treasury, works offline with mock drip() yield).
# Real-yield cutover (sub-project #2, spec §4.1): set USDC_TOKEN to Blend testnet USDC so the
# vault's underlying IS the asset Blend lends — a mock SAC cannot be supplied. The deployer must
# already hold faucet'd Blend USDC (it is NOT the USDC issuer, so it can't mint it here).
if [ -n "${USDC_TOKEN:-}" ]; then
  TOKEN="$USDC_TOKEN"
  echo "Using external token as vault underlying: $TOKEN (real-yield cutover)"
else
  ASSET="VFUSD:$ADMIN"
  if ! stellar contract asset deploy --asset "$ASSET" --source vf-deployer --network "$NET"; then
    TOKEN=$(stellar contract id asset --asset "$ASSET" --network "$NET" 2>/dev/null) || {
      echo "ERROR: failed to deploy asset $ASSET and could not derive an existing asset id" >&2
      exit 1
    }
    if ! stellar contract invoke --id "$TOKEN" --source vf-deployer --network "$NET" -- decimals >/dev/null 2>&1; then
      echo "ERROR: failed to deploy or reach existing asset contract $TOKEN for $ASSET" >&2
      exit 1
    fi
    echo "Asset $ASSET already deployed at $TOKEN"
  else
    TOKEN=$(stellar contract id asset --asset "$ASSET" --network "$NET") || {
      echo "ERROR: asset deploy succeeded but asset id could not be derived for $ASSET" >&2
      exit 1
    }
  fi
  [ -n "$TOKEN" ] || { echo "ERROR: empty asset contract id for $ASSET" >&2; exit 1; }
fi

# ---- yield vault (stable-NAV, daily-dividend yield) ----
VAULT=$(stellar contract deploy --wasm "$WASM_DIR/autofarm_vault.wasm" \
  --source vf-deployer --network "$NET" \
  -- --admin "$ADMIN" --token "$TOKEN" --name "Vibing Vault" --symbol "vfVLT")

# ---- wire the demo agent in the registry (new ABI: authorize(agent) derives the record) ----
# The 1a deploy created the demo agent ACCOUNT but never gave it a registry record. Authorize
# it here AFTER the deployment addresses are durably recorded below. If this fails the new
# addresses are already saved; exit non-zero and say so so an operator can retry just this step.

# ---- attestation contract (F5; additive) ----
# Leaf contract, no constructor args. Reuse an already-recorded address so a reseed never
# re-deploys it (would orphan the on-chain counters). Deploy only when absent.
ATTESTATION=$(python3 -c "import json;print(json.load(open('$OUT')).get('attestation',''))" 2>/dev/null || true)
if [ -z "$ATTESTATION" ]; then
  ATTESTATION=$(stellar contract deploy --wasm "$WASM_DIR/attestation.wasm" \
    --source vf-deployer --network "$NET")
fi

REGISTRY="$REGISTRY" ACCT_HASH="$ACCT_HASH" DEMO_AGENT="$DEMO_AGENT" RELAYER="$RELAYER" \
TOKEN="$TOKEN" VAULT="$VAULT" BLEND_POOL="${BLEND_POOL:-}" ATTESTATION="$ATTESTATION" OUT="$OUT" \
python3 <<'PY'
import json, os, tempfile

path = os.environ["OUT"]
try:
    with open(path) as f:
        old = json.load(f)
except FileNotFoundError:
    old = {}
if not isinstance(old, dict):
    old = {}

def merge(base, updates, replace_objects=()):
    if not isinstance(base, dict) or not isinstance(updates, dict):
        return updates
    out = dict(base)
    for key, value in updates.items():
        if key in replace_objects and isinstance(value, dict):
            old = out.get(key)
            old_address = old.get("address") if isinstance(old, dict) else None
            if old_address != value.get("address"):
                out[key] = value
                continue
        if isinstance(out.get(key), dict) and isinstance(value, dict):
            out[key] = merge(out[key], value, replace_objects)
        else:
            out[key] = value
    return out

vault = {
  "address": os.environ["VAULT"],
  "token": os.environ["TOKEN"],
  "decimals": 7,
  "shareSymbol": "vfVLT"
}
pool = os.environ.get("BLEND_POOL", "")
if pool:
    vault["blendPool"] = pool  # recorded for the Blend cutover; pool wiring lives in deploy-autofarm
updates = {
  "network": "testnet",
  "passphrase": "Test SDF Network ; September 2015",
  "rpc": "https://soroban-testnet.stellar.org",
  "registry": os.environ["REGISTRY"],
  "relayer": os.environ["RELAYER"],
  "agentAccountWasmHash": os.environ["ACCT_HASH"],
  "demoAgentAccount": os.environ["DEMO_AGENT"],
  "vault": vault
}
attestation = os.environ.get("ATTESTATION", "")
if attestation:
    updates["attestation"] = attestation

out = merge(old, updates, {"vault"})
directory = os.path.dirname(os.path.abspath(path)) or "."
fd, tmp = tempfile.mkstemp(prefix=".stellar-testnet.", suffix=".tmp", dir=directory)
try:
    with os.fdopen(fd, "w") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
except BaseException:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
PY
echo "Wrote $OUT"
echo "VAULT=$VAULT TOKEN=$TOKEN"

# Registry authorize(agent) FIRST after the addresses are saved; fail loudly if it breaks.
if ! stellar contract invoke --id "$REGISTRY" --source vf-deployer --network "$NET" \
  -- authorize --agent "$DEMO_AGENT"; then
  echo "ERROR: registry authorize($DEMO_AGENT) failed — new addresses were already saved to $OUT" >&2
  exit 1
fi
echo "Next: sync frontend/src/stellar/config.js SOROBAN_VAULT_ADDRESS=$VAULT"
