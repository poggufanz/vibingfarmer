# Deploying the VM stack

The Oracle VM runs three services from `deploy/docker-compose.yml`: the relayer, the lifeboat
radar, and `cloudflared`. Environment files are separated so neither service receives the other's
secrets:

| File | Purpose |
| --- | --- |
| `.env` | Only `CLOUDFLARED_TUNNEL_TOKEN`; compose reads it for its own interpolation. |
| `relayer.env` | Relayer-only configuration (see `relayer.env.example`). |
| `radar.env` | Keeper/radar key set for the radar service (see `radar.env.example`). |

Override the service file paths with `RELAYER_ENV_FILE` or `RADAR_ENV_FILE` if needed. Keep all
three files root-owned with mode `600`; the real files are gitignored while the examples are
tracked.

## Keeper and radar keys

The VM radar service (`keeper/src/radar-runner.mjs`) requires `SOROBAN_RPC_URL`,
`NETWORK_PASSPHRASE`, `VAULT_ADDRESS`, `POOL_1`, `USDC`, and `STELLAR_KEEPER_SECRET`. Its
oracle and lifeboat tuning keys are optional. The scheduled Cloudflare Worker
(`keeper/src/index.js`) uses its own Worker environment (`keeper/wrangler.jsonc` and Worker
secrets), not `radar.env`; the migration command below still preserves the complete keeper key
set in `radar.env` so no existing key is dropped.

Four optional keeper source keys belong only to the Worker's read-only pool observation and
snapshot path (`keeper/src/chain.js`, `keeper/src/poolSnapshot.js`):

- `POOL_ADDRESS`: fallback pool address for direct `readPoolObservation(env)` calls when
  `POOL_1` is unset. Normal Worker snapshot ticks pass pools from `POOL_1` and `POOL_2`, and
  the radar service does not read it.
- `NETWORK_ID`: network identifier included in pool observations and snapshot bodies; defaults
  to `stellar-testnet`.
- `USDC_DECIMALS`: optional decimal scale (digit string or safe integer 0-18) for free-balance
  figures in pool observations and snapshots; missing or invalid values fall back to 7.
- `VAULT_DECIMALS`: optional decimal scale (digit string or safe integer 0-18) for vault
  share/PPS figures in pool observations and snapshots; missing or invalid values fall back to
  7.

These four keys are optional and add no runtime requirement. When present, the split command
below copies them into `radar.env` with the rest of the keeper key set; the radar container does
not read them.

## Moving from one `.env` to three files

Run on the VM in `/opt/vibingfarmer/deploy` without printing any values:

```bash
cd /opt/vibingfarmer/deploy
umask 077
cp -p .env .env.pre-split
grep -E '^(CLOUDFLARED_TUNNEL_TOKEN)=' .env.pre-split > .env
grep -E '^(NODE_ENV|SOROBAN_RPC_URL|STELLAR_NETWORK_PASSPHRASE|RELAYER_STELLAR_PUBLIC|RELAYER_STELLAR_SECRET|BASE_SEPOLIA_RPC_URL|RELAYER_BASE_PRIVKEY|ZERODEV_PROJECT_ID|YIELD_ROUTER_ADDRESS|BASE_EXIT_SWEEPER_ADDRESS|IRIS_URL|RELAYER_PUBLIC_ORIGIN|AGENT_INDEX_REPORTER_URL|AGENT_INDEX_REPORTER_SCHEMA|AGENT_INDEX_REPORTER_SECRET|RELAYER_PROXY_KEY|RELAYER_PROXY_KEY_PREVIOUS|RELAYER_DB_PATH|RELAYER_SESSION_KEY_ENCRYPTION_KEYS|RELAYER_STORE_PATH|RELAYER_ALLOW_OPEN_PROXY|RELAYER_DEBUG_ERRORS|RELAYER_INGRESS_MAX_PER_MIN|RELAYER_INGRESS_WINDOW_MS|RELAYER_OFFLINE_KEY_MIGRATION)=' .env.pre-split > relayer.env
grep -E '^(SOROBAN_RPC_URL|NETWORK_PASSPHRASE|NETWORK_ID|VAULT_ADDRESS|VAULT_DECIMALS|POOL_1|POOL_2|POOL_ADDRESS|USDC|USDC_DECIMALS|BLND|STELLAR_KEEPER_SECRET|STRATEGY_1|STRATEGY_2|SOROSWAP_ROUTER|POOL_ORACLE|LIFEBOAT_REF_PRICE|LIFEBOAT_REF_URLS|LIFEBOAT_UTIL_ENGAGE_BPS|LIFEBOAT_UTIL_RESUME_BPS|LIFEBOAT_LIQ_DROP_ENGAGE_BPS|LIFEBOAT_ORACLE_DIV_ENGAGE_BPS|LIFEBOAT_ORACLE_DIV_RESUME_BPS|LIFEBOAT_ALL_CLEAR_LEDGERS|MIN_COMPOUND|REBALANCE_BPS|COOLDOWN_S|SLIPPAGE_BPS|AGENT_INDEX_URL|AGENT_INDEX_INGEST_SECRET)=' .env.pre-split > radar.env
chmod 600 .env relayer.env radar.env .env.pre-split
```

List any `.env.pre-split` key names that did not land in any of the three split files. This prints
key names only, never values:

```bash
cut -d= -f1 .env.pre-split | grep -v '^#' | grep -v '^$' | sort -u > /tmp/pre-split.keys
cat .env relayer.env radar.env | cut -d= -f1 | grep -v '^#' | grep -v '^$' | sort -u > /tmp/split.keys
comm -23 /tmp/pre-split.keys /tmp/split.keys | grep -v '^$' || true
```

Compare key names only (never values) against the examples and add any newly required keys to
`relayer.env`/`radar.env` with an editor. Run from `/opt/vibingfarmer/deploy` so the example paths
are relative to `deploy/`:

```bash
cut -d= -f1 relayer.env.example | grep -v '^#' | sort > /tmp/relayer.expected
cut -d= -f1 relayer.env | sort | comm -23 /tmp/relayer.expected - | grep -v '^$' || true
cut -d= -f1 radar.env.example | grep -v '^#' | sort > /tmp/radar.expected
cut -d= -f1 radar.env | sort | comm -23 /tmp/radar.expected - | grep -v '^$' || true
```

Then validate and restart. `vibingfarmer.service` is a `Type=oneshot` unit with
`RemainAfterExit=true`: `systemctl restart` runs its `ExecStop` (`docker compose down`) and then
its `ExecStart` (`docker compose up -d --build`), so it rebuilds changed images — required here
because `keeper/Dockerfile` changed for the radar image. Do not use `docker compose restart`,
which reuses the existing image. If you restart compose directly without systemd, rebuild
explicitly:

```bash
docker compose config --quiet
systemctl restart vibingfarmer.service
docker compose ps
# Or without systemd: rebuild changed images and recreate containers.
docker compose up -d --build
```

## Rollback to the single `.env`

```bash
cd /opt/vibingfarmer/deploy
systemctl stop vibingfarmer.service
mv .env.pre-split .env
chmod 600 .env
# Keep the two split files aside until the rollback is confirmed, then remove them.
mv relayer.env relayer.env.rollback
mv radar.env radar.env.rollback
```

Point both services back at the restored single file (or check out the previous compose file) and
start the stack again:

```bash
RELAYER_ENV_FILE=.env RADAR_ENV_FILE=.env docker compose up -d --build
systemctl start vibingfarmer.service
```

To keep that rollback across reboots, add
`Environment=RELAYER_ENV_FILE=.env RADAR_ENV_FILE=.env` to a systemd drop-in for
`vibingfarmer.service` and run `systemctl daemon-reload` before starting it.

## Opt-in Shadow Runner (`profiles: ["runner"]`)

The non-custodial shadow runner (`runner/`) is opt-in and does **not** start with the default
`docker compose up`. It has no access to `relayer.env`, `radar.env`, or any `STELLAR_*_SECRET`
signing key; preflight refuses to boot if any signer or user BYOK secret is present.

### 1. Create and install the dedicated secret

Generate a fresh bearer secret dedicated to the runner (**separate** from
`AGENT_INDEX_INGEST_SECRET` and never copied from `relayer.env` or `radar.env`):

```bash
openssl rand -hex 32
```

Install that value on Cloudflare Pages:

```bash
wrangler pages secret put HARNESS_RUNNER_INGEST_SECRET --project-name vibing-farmer
```

Then create `/opt/vibingfarmer/deploy/runner.env` on the VM from `runner.env.example` with mode
`600` (paste only the values from `runner.env.example` and the new
`HARNESS_RUNNER_INGEST_SECRET`; never copy lines from `relayer.env` or `radar.env` and never add
any `STELLAR_*_SECRET`):

```bash
cd /opt/vibingfarmer/deploy
umask 077
cp runner.env.example runner.env
chmod 600 runner.env
# Edit runner.env to set HARNESS_RUNNER_INGEST_SECRET (and optional RUNNER_HOST_AI_* vars).
```

When `RUNNER_OBSERVATION_URL` is left empty, the runner defaults to
`${HARNESS_API_URL}/runner/observation` and sends `Authorization: Bearer
$HARNESS_RUNNER_INGEST_SECRET` only when the observation URL shares the same origin as
`HARNESS_API_URL`. Because `/api/harness/runner/observation` currently reports `news: unknown`
fail-closed (no live news feed yet), entry ticks safely end as `HELD` (`news_risk`) while
deterministic `exitRules` still trigger `exit_all` if pool utilization reaches `>= 95%`.

### 2. Preflight and start (opt-in)

```bash
cd /opt/vibingfarmer/deploy
docker compose --profile runner config --quiet && docker compose --profile runner up -d --build runner
```

### 3. Post-start verification checklist

- **Logs show `PREFLIGHT_OK` with no secrets:**
  ```bash
  docker compose --profile runner logs --tail=50 runner
  ```
  Confirm `PREFLIGHT_OK` and `RUNNER_STARTED` appear and no bearer token, key, or raw prompt is
  logged.
- **Runner endpoints are no longer `503`:**
  Call `GET /api/harness/runner/observation` and `GET /api/harness/runner/subscriptions` with
  `Authorization: Bearer <HARNESS_RUNNER_INGEST_SECRET>` (do not print the token in logs or shell
  history) and confirm both return `200` (not `503`).
- **D1 ingest receives shadow rows:**
  Confirm new rows appear in `vf-gate` tables `harness_runs` and `harness_run_events` after a
  tick flushes from SQLite outbox.
- **UI verification:**
  Open `/prove` for a subscribed playbook and verify the Shadow runs panel displays the recorded
  shadow runs and `HELD`/`SHADOW_RECORDED` states.

### 4. Isolated stop and rollback

Stopping or removing the runner does not touch `relayer`, `radar`, or `cloudflared`:

```bash
cd /opt/vibingfarmer/deploy
docker compose --profile runner stop runner && docker compose --profile runner rm -f runner
```

Keep the `runner-data` volume unless you intentionally want to discard local SQLite history and
outbox rows. To rotate or revoke runner access immediately, update or remove
`HARNESS_RUNNER_INGEST_SECRET` in Cloudflare Pages.
