//! FundingRouter — one-popup grant factory + funding gate (zero custody).
//!
//! The owner's single `grant` auth entry covers a nested SEP-41
//! `token.approve(owner, router, budget, expiry_ledger)` sub-invocation per
//! budgeted token (v2: multi-token), so budget + expiry enforcement is native
//! token allowance — the router never holds funds. Agents are deployed BY
//! this factory (pinned wasm hash) and recorded `agent -> (owner, token)`;
//! only factory-deployed agents are ever fundable, which defeats the
//! fake-agent-claiming-a-victim-owner attack. Revoke is simply
//! `token.approve(owner, router, 0, ...)` — no router fn needed. No admin.
//! No upgrade.
#![no_std]
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contractclient, contractevent, contractimpl, panic_with_error, token, Address, Bytes,
    BytesN, Env, Vec,
};

mod test;
pub mod types;

use types::{
    AgentInit, AgentScope, Authority, DataKey, DeployedInfo, Harness, HarnessAgentInit,
    PermissionGrantV3, PermissionRecordH, RouterError, TokenBudget,
};

/// Minimal client for `pool_guard::check(token, max_util_bps)`. Decouples `funding_router`
/// from Blend internals — the pool address is pinned inside `pool_guard`.
#[contractclient(name = "GuardClient")]
pub trait GuardSource {
    fn check(env: Env, token: Address, max_util_bps: u32) -> u32;
}

/// Minimal client for `autofarm_vault` used by `enter` (deposit + price_per_share).
#[contractclient(name = "VaultClientH")]
pub trait VaultSourceH {
    fn deposit(env: Env, from: Address, amount: i128) -> i128;
    fn price_per_share(env: Env) -> i128;
}

/// Minimal client for a deployed agent_account's read-only scope getter — hand-written (same
/// reasoning as `types::AgentScope`'s mirror comment) rather than a crate dep on `agent_account`.
/// `pull_v3` uses this to re-fingerprint the linked agent's LIVE scope against the permission's
/// recorded `scope_id`.
#[contractclient(name = "AgentScopeClient")]
pub trait AgentScopeSource {
    fn scope_of(env: Env) -> AgentScope;
}

const TTL_THRESHOLD: u32 = 17_280; // ~1 day at 5s ledgers
const TTL_EXTEND: u32 = 518_400; // ~30 days

/// One budget entry approved during a `grant`: allowance for `token` (re)set
/// to `budget` until `expiry_ledger`. Published once per `budgets` entry.
#[contractevent]
pub struct Grant {
    #[topic]
    pub owner: Address,
    pub token: Address,
    pub budget: i128,
    pub expiry_ledger: u32,
    pub agents: u32,
}

/// One agent_account deployed by the factory during `grant`.
#[contractevent]
pub struct Deployed {
    #[topic]
    pub owner: Address,
    #[topic]
    pub agent: Address,
    pub cap: i128,
}

/// One funding pull executed: `amount` moved owner -> agent.
#[contractevent]
pub struct Pulled {
    #[topic]
    pub owner: Address,
    #[topic]
    pub agent: Address,
    pub amount: i128,
}

/// V3 (Task 4): one bounded, reusable permission created. Separate topic/shape from `Grant` —
/// never conflated with a V2 receipt.
#[contractevent]
pub struct GrantedV3 {
    #[topic]
    pub owner: Address,
    #[topic]
    pub permission_id: BytesN<32>,
    pub token: Address,
    pub mandate_ceiling: i128,
    pub per_run_max: i128,
    pub live_until_ledger: u32,
    pub agents: u32,
}

/// V3 (Task 4): one `pull_v3` execution. Separate topic/shape from `Pulled`.
#[contractevent]
pub struct PulledV3 {
    #[topic]
    pub owner: Address,
    #[topic]
    pub permission_id: BytesN<32>,
    pub agent: Address,
    pub execution_id: BytesN<32>,
    pub amount: i128,
}

/// Harness Stage 3: compact grant event (separate namespace from V2/V3).
#[contractevent(topics = ["granted_h"])]
pub struct GrantedH {
    #[topic]
    pub owner: Address,
    #[topic]
    pub permission_id: BytesN<32>,
    pub playbook: BytesN<32>,
    pub mandate_ceiling: i128,
    pub live_until_ledger: u32,
    pub agents: u32,
}

/// Harness Stage 3: intentionally compact `enter` event to keep `contract_events_size_bytes`
/// well below Soroban Protocol 30 limits (per Spike S1-S3).
#[contractevent(topics = ["entered_h"])]
pub struct EnteredH {
    #[topic]
    pub permission_id: BytesN<32>,
    pub playbook: BytesN<32>,
    pub run_id: BytesN<32>,
    pub step: u32,
    pub decision_digest: BytesN<32>,
    pub amount: i128,
    pub level: u32,
}

#[contractevent(topics = ["playbook_h"])]
pub struct PlaybookSetH {
    #[topic]
    pub permission_id: BytesN<32>,
    pub playbook: BytesN<32>,
}

#[contractevent(topics = ["lowered_h"])]
pub struct LoweredH {
    #[topic]
    pub permission_id: BytesN<32>,
    pub max_level: u32,
}

#[contractevent(topics = ["paused_h"])]
pub struct PausedH {
    #[topic]
    pub permission_id: BytesN<32>,
    pub paused: bool,
}

#[contract]
pub struct FundingRouter;

#[contractimpl]
impl FundingRouter {
    /// Pins the agent wasm hash forever. Immutable — there is no admin and no
    /// upgrade path. Funding tokens are no longer pinned instance-wide (v2):
    /// each `grant` names its own tokens via `budgets`.
    pub fn __constructor(env: Env, agent_wasm_hash: BytesN<32>) {
        env.storage()
            .instance()
            .set(&DataKey::AgentWasmHash, &agent_wasm_hash);
    }

    /// The ONE popup. Under the owner's single auth entry this (1) approves
    /// the router to spend up to `budget` until `expiry_ledger` for EVERY
    /// token in `budgets` (one nested `token.approve` per entry — SEP-41
    /// allowance IS the budget/expiry enforcement), and (2) deploys one
    /// agent_account per `AgentInit` with the pinned wasm hash, recording
    /// `agent -> (owner, token)`. Every agent's `token` must appear in
    /// `budgets`. Returns the deployed agent addresses in input order. A
    /// later `grant` REPLACES each named token's allowance (re-grant) — salts
    /// must be fresh per agent.
    pub fn grant(
        env: Env,
        owner: Address,
        budgets: Vec<TokenBudget>,
        expiry_ledger: u32,
        agents: Vec<AgentInit>,
    ) -> Vec<Address> {
        owner.require_auth();
        if budgets.is_empty() {
            panic_with_error!(&env, RouterError::EmptyBudgets);
        }
        if agents.is_empty() {
            panic_with_error!(&env, RouterError::EmptyAgents);
        }
        if expiry_ledger <= env.ledger().sequence() {
            panic_with_error!(&env, RouterError::InvalidExpiry);
        }
        let now = env.ledger().timestamp();
        // Validate EVERY budget and EVERY init before any approval or deploy
        // — a bad entry must leave zero side effects behind.
        for (i, b) in budgets.iter().enumerate() {
            if b.budget <= 0 {
                panic_with_error!(&env, RouterError::InvalidAmount);
            }
            for j in 0..i {
                if budgets.get(j as u32).unwrap().token == b.token {
                    panic_with_error!(&env, RouterError::DuplicateBudgetToken);
                }
            }
        }
        let zero = BytesN::from_array(&env, &[0u8; 32]);
        for init in agents.iter() {
            if init.cap <= 0 {
                panic_with_error!(&env, RouterError::InvalidAmount);
            }
            if init.period_duration == 0 {
                panic_with_error!(&env, RouterError::InvalidPeriod);
            }
            if init.expiry <= now {
                panic_with_error!(&env, RouterError::InvalidExpiry);
            }
            if init.kind > 1 {
                panic_with_error!(&env, RouterError::InvalidKind);
            }
            if init.kind == 1 && (init.mint_recipient == zero || init.destination_domain == 0) {
                panic_with_error!(&env, RouterError::InvalidKind);
            }
            let mut found = false;
            for b in budgets.iter() {
                if b.token == init.token {
                    found = true;
                }
            }
            if !found {
                panic_with_error!(&env, RouterError::TokenNotBudgeted);
            }
        }
        let wasm_hash = read_wasm_hash(&env);
        let router = env.current_contract_address();

        // Nested under the owner's grant auth entry — the popup's auth tree
        // must cover each of these sub-invocations (router.grant ->
        // token.approve, once per budgeted token).
        for b in budgets.iter() {
            token::Client::new(&env, &b.token).approve(&owner, &router, &b.budget, &expiry_ledger);
            Grant {
                owner: owner.clone(),
                token: b.token.clone(),
                budget: b.budget,
                expiry_ledger,
                agents: agents.len(),
            }
            .publish(&env);
        }

        let mut deployed: Vec<Address> = Vec::new(&env);
        for init in agents.iter() {
            let scope = AgentScope {
                owner: owner.clone(),
                target: init.target,
                token: init.token.clone(),
                kind: init.kind,
                mint_recipient: init.mint_recipient.clone(),
                destination_domain: init.destination_domain,
                cap_per_period: init.cap,
                period_duration: init.period_duration,
                spent_in_period: 0,
                period_start: now,
                expiry: init.expiry,
                revoked: false,
                // v2/`grant` stays byte-compatible and untouched in behavior (Task 4): unrestricted
                // relative to cap_per_period, which is already the hardest ceiling any single
                // execution could need — this new v4 field is a strict no-op restriction here.
                per_execution_max: i128::MAX,
            };
            // Factory deploy: deployer address = this contract, so no extra
            // auth is required. The agent's own constructor self-approves
            // token -> target via invoker auth, and pins THIS router (4th
            // ctor arg) so its session key may later authorize `pull` on it.
            // Salt is owner-bound (domain tag + router + owner + raw salt) so
            // another owner can never squat a predictable salt namespace.
            let salt = derive_salt(&env, &router, &owner, &init.salt);
            let agent = env.deployer().with_current_contract(salt).deploy_v2(
                wasm_hash.clone(),
                (
                    owner.clone(),
                    init.signer,
                    scope,
                    Some(router.clone()),
                    None::<BytesN<32>>,
                ),
            );
            let key = DataKey::Deployed(agent.clone());
            env.storage().persistent().set(
                &key,
                &DeployedInfo {
                    owner: owner.clone(),
                    token: init.token.clone(),
                },
            );
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
            Deployed {
                owner: owner.clone(),
                agent: agent.clone(),
                cap: init.cap,
            }
            .publish(&env);
            deployed.push_back(agent);
        }
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        deployed
    }

    /// Funding gate. Only an agent this factory deployed can pull, only with
    /// its own auth (session key; relayed, zero popups), only from the owner
    /// recorded at deploy time — never from a caller-supplied address — and
    /// only in that agent's own token (recorded at deploy time; agents from
    /// the same grant may carry different tokens). Token allowance enforces
    /// budget + expiry; the router holds nothing.
    pub fn pull(env: Env, agent: Address, amount: i128) {
        agent.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, RouterError::InvalidAmount);
        }
        let key = DataKey::Deployed(agent.clone());
        let info: DeployedInfo = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownAgent));
        // Router is the direct invoker => the spender's (router's) auth on
        // transfer_from is implicit invoker auth. Funds move owner -> agent.
        token::Client::new(&env, &info.token).transfer_from(
            &env.current_contract_address(),
            &info.owner,
            &agent,
            &amount,
        );
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        Pulled {
            owner: info.owner,
            agent,
            amount,
        }
        .publish(&env);
    }

    /// Owner recorded for a factory-deployed agent, `None` for anything else.
    pub fn owner_of(env: Env, agent: Address) -> Option<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::Deployed(agent))
            .map(|info: DeployedInfo| info.owner)
    }

    /// The pinned agent wasm hash.
    pub fn config(env: Env) -> BytesN<32> {
        read_wasm_hash(&env)
    }

    // ─────────────────────────── V3: bounded, reusable grant (Task 4) ───────────────────────────

    /// Creates ONE bounded, reusable `PermissionGrantV3` for `owner`/`token` and deploys one V4
    /// agent_account (same pinned wasm hash as `grant`) per `AgentInit`, each IMMUTABLY linked to
    /// the returned `permission_id`. Every `init.token` must equal `token` (one token per
    /// permission — simpler than V2's multi-budget `grant`) and every agent must share the same
    /// (target, kind, mint_recipient, destination_domain) — the permission has exactly one scope
    /// fingerprint (`scope_id`). `mandate_ceiling` is split evenly across the deployed agents'
    /// `per_execution_max` (floor division: the aggregate allocation can never round ABOVE
    /// `mandate_ceiling`; any remainder is simply left unallocated). Nested under the owner's
    /// single auth entry: one SEP-41 `approve(owner, router, mandate_ceiling,
    /// live_until_ledger)` covers every future `pull_v3` transfer_from — the router still holds
    /// nothing (zero custody, same as `grant`).
    pub fn grant_v3(
        env: Env,
        owner: Address,
        token: Address,
        mandate_ceiling: i128,
        per_run_max: i128,
        live_until_ledger: u32,
        agents: Vec<AgentInit>,
    ) -> (BytesN<32>, Vec<Address>) {
        owner.require_auth();
        if agents.is_empty() {
            panic_with_error!(&env, RouterError::EmptyAgents);
        }
        if mandate_ceiling <= 0 || per_run_max <= 0 {
            panic_with_error!(&env, RouterError::InvalidAmount);
        }
        if per_run_max > mandate_ceiling {
            panic_with_error!(&env, RouterError::CeilingBelowPlanned);
        }
        if live_until_ledger <= env.ledger().sequence() {
            panic_with_error!(&env, RouterError::InvalidExpiry);
        }
        let now = env.ledger().timestamp();
        let zero = BytesN::from_array(&env, &[0u8; 32]);
        let first = agents.get(0).unwrap();
        let scope_id = derive_scope_id(
            &env,
            &first.target,
            &token,
            first.kind,
            &first.mint_recipient,
            first.destination_domain,
        );
        // Validate EVERY init before any approval or deploy — a bad entry must leave zero side
        // effects behind (same discipline as `grant`).
        for init in agents.iter() {
            if init.token != token {
                panic_with_error!(&env, RouterError::TokenNotBudgeted);
            }
            if init.cap <= 0 {
                panic_with_error!(&env, RouterError::InvalidAmount);
            }
            if init.period_duration == 0 {
                panic_with_error!(&env, RouterError::InvalidPeriod);
            }
            if init.expiry <= now {
                panic_with_error!(&env, RouterError::InvalidExpiry);
            }
            if init.kind > 1 {
                panic_with_error!(&env, RouterError::InvalidKind);
            }
            if init.kind == 1 && (init.mint_recipient == zero || init.destination_domain == 0) {
                panic_with_error!(&env, RouterError::InvalidKind);
            }
            let this_scope_id = derive_scope_id(
                &env,
                &init.target,
                &token,
                init.kind,
                &init.mint_recipient,
                init.destination_domain,
            );
            if this_scope_id != scope_id {
                panic_with_error!(&env, RouterError::ScopeMismatchV3);
            }
        }

        let wasm_hash = read_wasm_hash(&env);
        let router = env.current_contract_address();

        token::Client::new(&env, &token).approve(
            &owner,
            &router,
            &mandate_ceiling,
            &live_until_ledger,
        );

        // Deterministic even split — floor division so the aggregate per-agent allocation can
        // never round ABOVE mandate_ceiling; any remainder is simply never allocated to anyone.
        let n = agents.len() as i128;
        let per_agent_max = mandate_ceiling / n;

        let permission_id = derive_permission_id(&env, &router, &owner, &agents);

        let mut deployed: Vec<Address> = Vec::new(&env);
        for init in agents.iter() {
            let scope = AgentScope {
                owner: owner.clone(),
                target: init.target.clone(),
                token: token.clone(),
                kind: init.kind,
                mint_recipient: init.mint_recipient.clone(),
                destination_domain: init.destination_domain,
                cap_per_period: init.cap,
                period_duration: init.period_duration,
                spent_in_period: 0,
                period_start: now,
                expiry: init.expiry,
                revoked: false,
                per_execution_max: per_agent_max,
            };
            let salt = derive_salt(&env, &router, &owner, &init.salt);
            let agent = env.deployer().with_current_contract(salt).deploy_v2(
                wasm_hash.clone(),
                (
                    owner.clone(),
                    init.signer,
                    scope,
                    Some(router.clone()),
                    None::<BytesN<32>>,
                ),
            );
            let link_key = DataKey::LinkedAgentV3(agent.clone());
            env.storage().persistent().set(&link_key, &permission_id);
            env.storage()
                .persistent()
                .extend_ttl(&link_key, TTL_THRESHOLD, TTL_EXTEND);
            deployed.push_back(agent);
        }

        let grant = PermissionGrantV3 {
            permission_id: permission_id.clone(),
            scope_id,
            owner: owner.clone(),
            token: token.clone(),
            mandate_ceiling,
            confirmed_spent: 0,
            per_run_max,
            live_until_ledger,
            revoked: false,
        };
        let perm_key = DataKey::PermissionV3(permission_id.clone());
        env.storage().persistent().set(&perm_key, &grant);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);

        GrantedV3 {
            owner,
            permission_id: permission_id.clone(),
            token,
            mandate_ceiling,
            per_run_max,
            live_until_ledger,
            agents: deployed.len(),
        }
        .publish(&env);

        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        (permission_id, deployed)
    }

    /// Verifies, in order: the permission exists and is neither revoked nor past
    /// `live_until_ledger`; `execution_id` has never been used before for THIS permission
    /// (replay guard); `agent` is the one immutably linked to `permission_id` at `grant_v3`
    /// time; the agent's LIVE `scope_of()` still fingerprints to the permission's recorded
    /// `scope_id`; `amount` is positive, within `per_run_max`, and within the remaining
    /// `mandate_ceiling - confirmed_spent` headroom. Only then does it mark the execution used,
    /// advance `confirmed_spent`, and call SEP-41 `transfer_from` — all in the SAME invocation,
    /// so a failed transfer traps and rolls back the spend/replay writes too (Soroban's
    /// per-invocation storage writes are all-or-nothing).
    pub fn pull_v3(
        env: Env,
        permission_id: BytesN<32>,
        execution_id: BytesN<32>,
        agent: Address,
        amount: i128,
    ) {
        agent.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, RouterError::InvalidAmount);
        }
        let perm_key = DataKey::PermissionV3(permission_id.clone());
        let mut grant: PermissionGrantV3 = env
            .storage()
            .persistent()
            .get(&perm_key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionV3));
        if grant.revoked {
            panic_with_error!(&env, RouterError::RevokedV3);
        }
        if env.ledger().sequence() >= grant.live_until_ledger {
            panic_with_error!(&env, RouterError::ExpiredV3);
        }
        let linked: BytesN<32> = env
            .storage()
            .persistent()
            .get(&DataKey::LinkedAgentV3(agent.clone()))
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownAgent));
        if linked != permission_id {
            panic_with_error!(&env, RouterError::UnknownAgent);
        }
        let exec_key =
            DataKey::ExecutionUsedV3(derive_execution_key(&env, &permission_id, &execution_id));
        if env.storage().persistent().has(&exec_key) {
            panic_with_error!(&env, RouterError::DuplicateExecutionV3);
        }
        if amount > grant.per_run_max {
            panic_with_error!(&env, RouterError::PerRunExceededV3);
        }
        let new_spent = match grant.confirmed_spent.checked_add(amount) {
            Some(v) => v,
            None => panic_with_error!(&env, RouterError::CeilingExceededV3),
        };
        if new_spent > grant.mandate_ceiling {
            panic_with_error!(&env, RouterError::CeilingExceededV3);
        }
        // Immutable-scope re-check: the agent's live on-chain scope must still fingerprint to
        // what grant_v3 recorded.
        let live = AgentScopeClient::new(&env, &agent).scope_of();
        let live_scope_id = derive_scope_id(
            &env,
            &live.target,
            &live.token,
            live.kind,
            &live.mint_recipient,
            live.destination_domain,
        );
        if live_scope_id != grant.scope_id {
            panic_with_error!(&env, RouterError::ScopeMismatchV3);
        }

        env.storage().persistent().set(&exec_key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&exec_key, TTL_THRESHOLD, TTL_EXTEND);
        grant.confirmed_spent = new_spent;
        env.storage().persistent().set(&perm_key, &grant);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);

        // Same invocation as the bookkeeping writes above — a failed transfer_from traps and
        // rolls both of them back too.
        token::Client::new(&env, &grant.token).transfer_from(
            &env.current_contract_address(),
            &grant.owner,
            &agent,
            &amount,
        );

        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        PulledV3 {
            owner: grant.owner,
            permission_id,
            agent,
            execution_id,
            amount,
        }
        .publish(&env);
    }

    /// Raw stored permission record, or `None` for an unknown `permission_id` — never fabricated.
    pub fn permission_grant(env: Env, permission_id: BytesN<32>) -> Option<PermissionGrantV3> {
        env.storage()
            .persistent()
            .get(&DataKey::PermissionV3(permission_id))
    }

    /// Exact remaining spendable headroom (`mandate_ceiling - confirmed_spent`) for a known
    /// permission; `0` for an unknown `permission_id` — never a guessed/fabricated budget.
    /// Whether the permission is currently pullable at all (revoked/expired) is a separate
    /// question a caller answers via `permission_grant` itself.
    pub fn remaining_budget(env: Env, permission_id: BytesN<32>) -> i128 {
        env.storage()
            .persistent()
            .get::<_, PermissionGrantV3>(&DataKey::PermissionV3(permission_id))
            .map(|g| g.mandate_ceiling - g.confirmed_spent)
            .unwrap_or(0)
    }

    /// Permission id `agent` is immutably linked to (set once at `grant_v3`), or `None` if
    /// `agent` was never deployed via `grant_v3`. Public read of the SAME `LinkedAgentV3` record
    /// `pull_v3` itself checks — lets an off-chain caller PROVE "this agent belongs to this
    /// permission" from public on-chain state instead of trusting its own local cache.
    pub fn linked_permission(env: Env, agent: Address) -> Option<BytesN<32>> {
        env.storage()
            .persistent()
            .get(&DataKey::LinkedAgentV3(agent))
    }

    /// Owner kill switch for a V3 permission (idempotent). Blocks every future `pull_v3` under
    /// it; does NOT touch the linked agents' own on-chain scopes (those still answer to their
    /// own owner-gated `revoke`/`owner_withdraw`).
    pub fn revoke_v3(env: Env, permission_id: BytesN<32>) {
        let key = DataKey::PermissionV3(permission_id);
        let mut grant: PermissionGrantV3 = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionV3));
        grant.owner.require_auth();
        if !grant.revoked {
            grant.revoked = true;
            env.storage().persistent().set(&key, &grant);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        }
    }

    // ──────────────────────── Playbook Stage 3: harness namespace ────────────────────────

    /// One-signature harness grant: approves `mandate_ceiling` until `live_until_ledger`,
    /// locks the playbook digest + limits + authority ladder, and deploys v5 `agent_account`s
    /// with optional `exit_signer` active from grant #1.
    pub fn grant_h(
        env: Env,
        owner: Address,
        token: Address,
        mandate_ceiling: i128,
        live_until_ledger: u32,
        harness: Harness,
        agents: Vec<HarnessAgentInit>,
    ) -> (BytesN<32>, Vec<Address>) {
        owner.require_auth();
        if agents.is_empty() {
            panic_with_error!(&env, RouterError::EmptyAgents);
        }
        if mandate_ceiling <= 0 {
            panic_with_error!(&env, RouterError::InvalidAmount);
        }
        if live_until_ledger <= env.ledger().sequence() {
            panic_with_error!(&env, RouterError::InvalidExpiry);
        }
        validate_harness(&env, &harness, mandate_ceiling);

        let now = env.ledger().timestamp();
        let zero = BytesN::from_array(&env, &[0u8; 32]);
        let first = agents.get(0).unwrap();
        if first.kind != 0 {
            panic_with_error!(&env, RouterError::InvalidKind);
        }
        let vault = first.target.clone();
        let scope_id = derive_scope_id(
            &env,
            &vault,
            &token,
            first.kind,
            &first.mint_recipient,
            first.destination_domain,
        );
        for init in agents.iter() {
            if init.kind != 0 {
                panic_with_error!(&env, RouterError::InvalidKind);
            }
            if init.mint_recipient != zero || init.destination_domain != 0 {
                panic_with_error!(&env, RouterError::InvalidKind);
            }
            if init.token != token {
                panic_with_error!(&env, RouterError::TokenNotBudgeted);
            }
            if init.cap <= 0 {
                panic_with_error!(&env, RouterError::InvalidAmount);
            }
            if init.period_duration == 0 {
                panic_with_error!(&env, RouterError::InvalidPeriod);
            }
            if init.expiry <= now {
                panic_with_error!(&env, RouterError::InvalidExpiry);
            }
            if init.exit_signer.as_ref() == Some(&init.signer) {
                panic_with_error!(&env, RouterError::SameSignerH);
            }
            let this_scope_id = derive_scope_id(
                &env,
                &init.target,
                &token,
                init.kind,
                &init.mint_recipient,
                init.destination_domain,
            );
            if this_scope_id != scope_id {
                panic_with_error!(&env, RouterError::ScopeMismatchV3);
            }
        }

        let initial_pps = read_vault_pps(&env, &vault);
        let wasm_hash = read_wasm_hash(&env);
        let router = env.current_contract_address();

        token::Client::new(&env, &token).approve(
            &owner,
            &router,
            &mandate_ceiling,
            &live_until_ledger,
        );

        let permission_id = derive_permission_id_h(&env, &router, &owner, &agents);
        let mut deployed: Vec<Address> = Vec::new(&env);
        for init in agents.iter() {
            let scope = AgentScope {
                owner: owner.clone(),
                target: init.target.clone(),
                token: token.clone(),
                kind: init.kind,
                mint_recipient: init.mint_recipient.clone(),
                destination_domain: init.destination_domain,
                cap_per_period: init.cap,
                period_duration: init.period_duration,
                spent_in_period: 0,
                period_start: now,
                expiry: init.expiry,
                revoked: false,
                per_execution_max: harness.max_tranche,
            };
            let salt = derive_salt(&env, &router, &owner, &init.salt);
            let agent = env.deployer().with_current_contract(salt).deploy_v2(
                wasm_hash.clone(),
                (
                    owner.clone(),
                    init.signer,
                    scope,
                    Some(router.clone()),
                    init.exit_signer,
                ),
            );
            let link_key = DataKey::LinkedAgentH(agent.clone());
            env.storage().persistent().set(&link_key, &permission_id);
            env.storage()
                .persistent()
                .extend_ttl(&link_key, TTL_THRESHOLD, TTL_EXTEND);
            deployed.push_back(agent);
        }

        let max_level_cap = harness.ladder.len() - 1;
        let rec = PermissionRecordH {
            permission_id: permission_id.clone(),
            scope_id,
            owner: owner.clone(),
            token,
            vault,
            mandate_ceiling,
            confirmed_spent: 0,
            live_until_ledger,
            revoked: false,
            paused: false,
            harness: harness.clone(),
            version_started_at: now,
            entered_in_version: 0,
            completed_runs: 0,
            last_enter_ts: 0,
            max_level_cap,
            high_water_pps: initial_pps,
        };
        let perm_key = DataKey::PermissionH(permission_id.clone());
        env.storage().persistent().set(&perm_key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);

        GrantedH {
            owner,
            permission_id: permission_id.clone(),
            playbook: harness.playbook,
            mandate_ceiling,
            live_until_ledger,
            agents: deployed.len(),
        }
        .publish(&env);

        (permission_id, deployed)
    }

    /// Single-tx atomic entry: checks permission/link/scope/idempotency/tranche/cooldown/ladder/
    /// mandate/pool_guard, moves `owner -> agent`, calls `vault.deposit(agent, amount)`, updates
    /// state, and emits compact `EnteredH`. Any error rolls back all storage writes and transfers.
    pub fn enter(
        env: Env,
        permission_id: BytesN<32>,
        run_id: BytesN<32>,
        step: u32,
        decision_digest: BytesN<32>,
        agent: Address,
        amount: i128,
    ) {
        agent.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, RouterError::InvalidAmount);
        }

        let perm_key = DataKey::PermissionH(permission_id.clone());
        let mut rec: PermissionRecordH = env
            .storage()
            .persistent()
            .get(&perm_key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionH));

        if rec.revoked {
            panic_with_error!(&env, RouterError::RevokedH);
        }
        if rec.paused {
            panic_with_error!(&env, RouterError::PausedH);
        }
        if env.ledger().sequence() >= rec.live_until_ledger {
            panic_with_error!(&env, RouterError::ExpiredH);
        }

        let linked: BytesN<32> = env
            .storage()
            .persistent()
            .get(&DataKey::LinkedAgentH(agent.clone()))
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownAgent));
        if linked != permission_id {
            panic_with_error!(&env, RouterError::UnknownAgent);
        }

        let live = AgentScopeClient::new(&env, &agent).scope_of();
        let live_scope_id = derive_scope_id(
            &env,
            &live.target,
            &live.token,
            live.kind,
            &live.mint_recipient,
            live.destination_domain,
        );
        if live_scope_id != rec.scope_id {
            panic_with_error!(&env, RouterError::ScopeMismatchV3);
        }

        let sk = DataKey::StepUsedH(derive_step_key(&env, &permission_id, &run_id, step));
        if env.storage().persistent().has(&sk) {
            panic_with_error!(&env, RouterError::DuplicateStepH);
        }

        if amount < rec.harness.min_tranche || amount > rec.harness.max_tranche {
            panic_with_error!(&env, RouterError::TrancheOutOfBoundsH);
        }

        let now = env.ledger().timestamp();
        if rec.last_enter_ts > 0
            && now < rec.last_enter_ts.saturating_add(rec.harness.min_interval_s)
        {
            panic_with_error!(&env, RouterError::CooldownActiveH);
        }

        // Read vault PPS; drop below recorded high-water mark auto-demotes ladder cap to L0.
        let pps = read_vault_pps(&env, &rec.vault);
        if pps < rec.high_water_pps {
            rec.max_level_cap = 0;
        }
        let level = effective_level(&rec, now);
        let level_cap = level_cap_amount(&rec, level);

        let new_ver_entered = match rec.entered_in_version.checked_add(amount) {
            Some(v) => v,
            None => panic_with_error!(&env, RouterError::LevelCapExceededH),
        };
        if new_ver_entered > level_cap {
            panic_with_error!(&env, RouterError::LevelCapExceededH);
        }

        let new_spent = match rec.confirmed_spent.checked_add(amount) {
            Some(v) => v,
            None => panic_with_error!(&env, RouterError::MandateExceededH),
        };
        if new_spent > rec.mandate_ceiling {
            panic_with_error!(&env, RouterError::MandateExceededH);
        }

        // Fail-closed PoolGuard check (decoupled from Blend internals).
        GuardClient::new(&env, &rec.harness.guard)
            .try_check(&rec.token, &rec.harness.max_util_bps)
            .map_err(|_| RouterError::GuardFailedH)
            .and_then(|r| r.map_err(|_| RouterError::GuardFailedH))
            .unwrap_or_else(|e| panic_with_error!(&env, e));

        // Persist state before external calls (atomic rollback on any trap/error).
        env.storage().persistent().set(&sk, &true);
        env.storage()
            .persistent()
            .extend_ttl(&sk, TTL_THRESHOLD, TTL_EXTEND);
        rec.confirmed_spent = new_spent;
        rec.entered_in_version = new_ver_entered;
        rec.completed_runs = rec.completed_runs.saturating_add(1);
        rec.last_enter_ts = now;
        if pps > rec.high_water_pps {
            rec.high_water_pps = pps;
        }
        env.storage().persistent().set(&perm_key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);

        let router = env.current_contract_address();
        token::Client::new(&env, &rec.token).transfer_from(&router, &rec.owner, &agent, &amount);
        VaultClientH::new(&env, &rec.vault).deposit(&agent, &amount);

        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        EnteredH {
            permission_id,
            playbook: rec.harness.playbook,
            run_id,
            step,
            decision_digest,
            amount,
            level,
        }
        .publish(&env);
    }

    /// Owner-only playbook update or rollback. Resets ladder level and version history to L0 / 0
    /// WITHOUT erasing `confirmed_spent` against the cross-version `mandate_ceiling` or
    /// `last_enter_ts` cooldown.
    pub fn set_playbook(env: Env, permission_id: BytesN<32>, harness: Harness) {
        let perm_key = DataKey::PermissionH(permission_id.clone());
        let mut rec: PermissionRecordH = env
            .storage()
            .persistent()
            .get(&perm_key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionH));
        rec.owner.require_auth();
        if rec.revoked {
            panic_with_error!(&env, RouterError::RevokedH);
        }
        validate_harness(&env, &harness, rec.mandate_ceiling);
        let pps = read_vault_pps(&env, &rec.vault);

        let playbook = harness.playbook.clone();
        rec.max_level_cap = harness.ladder.len() - 1;
        rec.harness = harness;
        rec.version_started_at = env.ledger().timestamp();
        rec.entered_in_version = 0;
        rec.completed_runs = 0;
        rec.high_water_pps = pps;
        env.storage().persistent().set(&perm_key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);
        PlaybookSetH {
            permission_id,
            playbook,
        }
        .publish(&env);
    }

    /// Guardian or owner may strictly lower `max_level_cap`; raising or equal value is rejected.
    /// Soroban has no implicit `caller()` or `try_require_auth`, so `caller` is passed explicitly.
    pub fn lower(env: Env, permission_id: BytesN<32>, max_level: u32, caller: Address) {
        let perm_key = DataKey::PermissionH(permission_id.clone());
        let mut rec: PermissionRecordH = env
            .storage()
            .persistent()
            .get(&perm_key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionH));
        if caller != rec.owner && caller != rec.harness.guardian {
            panic_with_error!(&env, RouterError::UnauthorizedH);
        }
        caller.require_auth();
        if max_level >= rec.max_level_cap {
            panic_with_error!(&env, RouterError::InvalidLevelH);
        }
        rec.max_level_cap = max_level;
        env.storage().persistent().set(&perm_key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);
        LoweredH {
            permission_id,
            max_level,
        }
        .publish(&env);
    }

    /// Guardian or owner may pause future `enter` calls; does not affect exits/`owner_withdraw`.
    pub fn pause(env: Env, permission_id: BytesN<32>, caller: Address) {
        let perm_key = DataKey::PermissionH(permission_id.clone());
        let mut rec: PermissionRecordH = env
            .storage()
            .persistent()
            .get(&perm_key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionH));
        if caller != rec.owner && caller != rec.harness.guardian {
            panic_with_error!(&env, RouterError::UnauthorizedH);
        }
        caller.require_auth();
        rec.paused = true;
        env.storage().persistent().set(&perm_key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);
        PausedH {
            permission_id,
            paused: true,
        }
        .publish(&env);
    }

    /// Owner-only unpause; guardian is strictly rejected.
    pub fn unpause(env: Env, permission_id: BytesN<32>) {
        let perm_key = DataKey::PermissionH(permission_id.clone());
        let mut rec: PermissionRecordH = env
            .storage()
            .persistent()
            .get(&perm_key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionH));
        rec.owner.require_auth();
        rec.paused = false;
        env.storage().persistent().set(&perm_key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);
        PausedH {
            permission_id,
            paused: false,
        }
        .publish(&env);
    }

    /// Owner-only kill switch for future `enter` calls; never blocks `owner_withdraw`/`revoke`.
    pub fn revoke_h(env: Env, permission_id: BytesN<32>) {
        let perm_key = DataKey::PermissionH(permission_id);
        let mut rec: PermissionRecordH = env
            .storage()
            .persistent()
            .get(&perm_key)
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionH));
        rec.owner.require_auth();
        if !rec.revoked {
            rec.revoked = true;
            env.storage().persistent().set(&perm_key, &rec);
            env.storage()
                .persistent()
                .extend_ttl(&perm_key, TTL_THRESHOLD, TTL_EXTEND);
        }
    }

    /// Read-only idempotency check for `(permission_id, run_id, step)`.
    pub fn step_used(env: Env, permission_id: BytesN<32>, run_id: BytesN<32>, step: u32) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::StepUsedH(derive_step_key(
                &env,
                &permission_id,
                &run_id,
                step,
            )))
    }

    /// Read-only authority snapshot for `permission_id`.
    pub fn authority(env: Env, permission_id: BytesN<32>) -> Authority {
        let rec: PermissionRecordH = env
            .storage()
            .persistent()
            .get(&DataKey::PermissionH(permission_id))
            .unwrap_or_else(|| panic_with_error!(&env, RouterError::UnknownPermissionH));
        let now = env.ledger().timestamp();
        let level = effective_level(&rec, now);
        let cap = level_cap_amount(&rec, level);
        let next_enter_ts = if rec.last_enter_ts == 0 {
            now
        } else {
            rec.last_enter_ts.saturating_add(rec.harness.min_interval_s)
        };
        Authority {
            level,
            remaining_in_level: cap.saturating_sub(rec.entered_in_version),
            remaining_in_mandate: rec.mandate_ceiling.saturating_sub(rec.confirmed_spent),
            next_enter_ts,
            paused: rec.paused,
            revoked: rec.revoked,
        }
    }

    /// Raw harness permission record, or `None` for an unknown `permission_id`.
    pub fn permission_harness(env: Env, permission_id: BytesN<32>) -> Option<PermissionRecordH> {
        env.storage()
            .persistent()
            .get(&DataKey::PermissionH(permission_id))
    }
}

fn validate_harness(env: &Env, harness: &Harness, mandate_ceiling: i128) {
    if harness.min_tranche <= 0
        || harness.max_tranche < harness.min_tranche
        || harness.max_tranche > mandate_ceiling
        || harness.max_util_bps > 10_000
    {
        panic_with_error!(env, RouterError::InvalidHarness);
    }
    let len = harness.ladder.len();
    if len == 0 || len > 4 {
        panic_with_error!(env, RouterError::InvalidLadder);
    }
    for i in 0..len {
        let step = harness.ladder.get(i).unwrap();
        if step.cap_bps == 0 || step.cap_bps > 10_000 {
            panic_with_error!(env, RouterError::InvalidLadder);
        }
        if i == 0 {
            if step.min_runs != 0 || step.min_age_s != 0 {
                panic_with_error!(env, RouterError::InvalidLadder);
            }
        } else {
            let prev = harness.ladder.get(i - 1).unwrap();
            if step.cap_bps <= prev.cap_bps
                || step.min_runs <= prev.min_runs
                || step.min_age_s <= prev.min_age_s
            {
                panic_with_error!(env, RouterError::InvalidLadder);
            }
        }
    }
}

fn read_vault_pps(env: &Env, vault: &Address) -> i128 {
    let pps = VaultClientH::new(env, vault)
        .try_price_per_share()
        .map_err(|_| RouterError::VaultReadFailedH)
        .and_then(|r| r.map_err(|_| RouterError::VaultReadFailedH))
        .unwrap_or_else(|e| panic_with_error!(env, e));
    if pps <= 0 {
        panic_with_error!(env, RouterError::VaultReadFailedH);
    }
    pps
}

fn effective_level(rec: &PermissionRecordH, now: u64) -> u32 {
    if rec.harness.ladder.is_empty() {
        return 0;
    }
    let age = now.saturating_sub(rec.version_started_at);
    let mut best: u32 = 0;
    for (i, st) in rec.harness.ladder.iter().enumerate() {
        if rec.completed_runs >= st.min_runs && age >= st.min_age_s {
            best = i as u32;
        }
    }
    best.min(rec.max_level_cap)
}

fn level_cap_amount(rec: &PermissionRecordH, level: u32) -> i128 {
    let bps = rec
        .harness
        .ladder
        .get(level)
        .map(|s| s.cap_bps as i128)
        .unwrap_or(0);
    let q = rec.mandate_ceiling / 10_000;
    let r = rec.mandate_ceiling % 10_000;
    q.saturating_mul(bps)
        .saturating_add(r.saturating_mul(bps) / 10_000)
}

fn derive_step_key(
    env: &Env,
    permission_id: &BytesN<32>,
    run_id: &BytesN<32>,
    step: u32,
) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, b"vf/harness-step/v1");
    pre.append(&Bytes::from_array(env, &permission_id.to_array()));
    pre.append(&Bytes::from_array(env, &run_id.to_array()));
    pre.append(&Bytes::from_array(env, &step.to_be_bytes()));
    env.crypto().sha256(&pre).into()
}

fn derive_permission_id_h(
    env: &Env,
    router: &Address,
    owner: &Address,
    agents: &Vec<HarnessAgentInit>,
) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, b"vibing-farmer/permission-id/h1");
    pre.append(&router.clone().to_xdr(env));
    pre.append(&owner.clone().to_xdr(env));
    for init in agents.iter() {
        pre.append(&Bytes::from_array(env, &init.salt.to_array()));
    }
    env.crypto().sha256(&pre).into()
}

/// Owner-bound deployment salt: sha256(domain tag ‖ router XDR ‖ owner XDR ‖ raw salt).
/// Deterministic per (router, owner, raw salt); different owners can never collide.
fn derive_salt(env: &Env, router: &Address, owner: &Address, raw: &BytesN<32>) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, b"vibing-farmer/agent-salt/v1");
    pre.append(&router.clone().to_xdr(env));
    pre.append(&owner.clone().to_xdr(env));
    pre.append(&Bytes::from_array(env, &raw.to_array()));
    env.crypto().sha256(&pre).into()
}

fn read_wasm_hash(env: &Env) -> BytesN<32> {
    env.storage()
        .instance()
        .get(&DataKey::AgentWasmHash)
        .unwrap_or_else(|| panic_with_error!(env, RouterError::NotInit))
}

/// V3 (Task 4): fingerprints the immutable scope tuple every agent under one permission must
/// share — sha256(domain tag ‖ target XDR ‖ token XDR ‖ kind ‖ mint_recipient ‖
/// destination_domain). Recorded once at `grant_v3` (`PermissionGrantV3.scope_id`) and
/// recomputed identically at `pull_v3` from the pulling agent's LIVE `scope_of()` — any drift
/// in target/token/kind/mint_recipient/destination_domain rejects the pull.
fn derive_scope_id(
    env: &Env,
    target: &Address,
    token: &Address,
    kind: u32,
    mint_recipient: &BytesN<32>,
    destination_domain: u32,
) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, b"vibing-farmer/scope-id/v3");
    pre.append(&target.clone().to_xdr(env));
    pre.append(&token.clone().to_xdr(env));
    pre.append(&Bytes::from_array(env, &kind.to_be_bytes()));
    pre.append(&Bytes::from_array(env, &mint_recipient.to_array()));
    pre.append(&Bytes::from_array(env, &destination_domain.to_be_bytes()));
    env.crypto().sha256(&pre).into()
}

/// V3 (Task 4): a unique replay-guard key per (permission_id, execution_id) pair — a duplicate
/// execution_id under a DIFFERENT permission_id is a different key (no cross-permission
/// collision), only a repeat under the SAME permission_id collides.
fn derive_execution_key(
    env: &Env,
    permission_id: &BytesN<32>,
    execution_id: &BytesN<32>,
) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, b"vibing-farmer/execution-v3");
    pre.append(&Bytes::from_array(env, &permission_id.to_array()));
    pre.append(&Bytes::from_array(env, &execution_id.to_array()));
    env.crypto().sha256(&pre).into()
}

/// V3 (Task 4): derives a fresh permission_id deterministically from (router, owner, every
/// agent's raw salt) — same domain-separation discipline as `derive_salt`. A literal repeat call
/// with identical owner+salts would already fail earlier at `deploy_v2` (address collision, see
/// `same_owner_same_raw_salt_stays_deterministic`), so no extra collision guard is needed here.
fn derive_permission_id(
    env: &Env,
    router: &Address,
    owner: &Address,
    agents: &Vec<AgentInit>,
) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, b"vibing-farmer/permission-id/v3");
    pre.append(&router.clone().to_xdr(env));
    pre.append(&owner.clone().to_xdr(env));
    for init in agents.iter() {
        pre.append(&Bytes::from_array(env, &init.salt.to_array()));
    }
    env.crypto().sha256(&pre).into()
}
