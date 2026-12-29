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
