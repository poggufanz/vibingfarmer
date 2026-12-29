//! Host-native integration tests for Playbook Stage 3 harness (`funding_router` + `pool_guard`
//! + `agent_account` v5 + `autofarm_vault` + mock Blend pool).
//!
//! Why an integration test file under `tests/` instead of `src/test.rs`:
//! `src/test.rs` uses `contractimport!` on `../../target/wasm32v1-none/release/agent_account.wasm`
//! for full WASM-backed V2/V3/V4 tests in CI. On hosts without `wasm32v1-none`/`stellar` CLI,
//! `cargo test -p funding_router --test harness_native --offline` compiles the production
//! `funding_router` library without `src/test.rs` and executes the complete Kriteria D matrix
//! against real natively registered `AgentAccount` v5, `PoolGuard`, and `AutofarmVault`.
//!
//! Note: `env.deployer().deploy_v2(wasm_hash, ...)` requires an uploaded `.wasm`, so `grant_h`
//! validation failures are tested directly on `grant_h`, while post-grant state transitions
//! (`enter`, `set_playbook`, `lower`, `pause`, `unpause`, `revoke_h`, `step_used`, `authority`)
//! seed `PermissionH` / `LinkedAgentH` directly via `env.as_contract(&router, ...)`.
use agent_account::types::AgentScope;
use agent_account::AgentAccount;
use autofarm_vault::AutofarmVault;
use ed25519_dalek::{Signer as _, SigningKey};
use funding_router::types::{
    DataKey, Harness, HarnessAgentInit, LadderStep, PermissionRecordH, RouterError,
};
use funding_router::{FundingRouter, FundingRouterClient};
use pool_guard::{PoolGuard, Reserve, ReserveConfig, ReserveData};
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::WriteXdr;
use soroban_sdk::{
    contract, contractimpl, contracttype, vec, xdr, Address, Bytes, BytesN, Env, Error, IntoVal,
    String, Vec,
};

#[contracttype]
#[derive(Clone)]
enum MockPoolKey {
    Reserve,
    Trap,
}

#[contract]
struct MockBlendPool;

#[contractimpl]
impl MockBlendPool {
    pub fn set_reserve(env: Env, reserve: Reserve) {
        env.storage()
            .instance()
            .set(&MockPoolKey::Reserve, &reserve);
        env.storage().instance().set(&MockPoolKey::Trap, &false);
    }

    pub fn set_trap(env: Env, trap: bool) {
        env.storage().instance().set(&MockPoolKey::Trap, &trap);
    }

    pub fn get_reserve(env: Env, _asset: Address) -> Reserve {
        if env
            .storage()
            .instance()
            .get(&MockPoolKey::Trap)
            .unwrap_or(false)
        {
            panic!("pool read trapped");
        }
        env.storage()
            .instance()
            .get(&MockPoolKey::Reserve)
            .expect("reserve missing")
    }
}

fn reserve_with_util(asset: &Address, borrowed: i128, supplied: i128) -> Reserve {
    Reserve {
        asset: asset.clone(),
        config: ReserveConfig {
            index: 0,
            decimals: 7,
            c_factor: 9_000_000,
            l_factor: 9_500_000,
            util: 8_000_000,
            max_util: 9_500_000,
            r_base: 0,
            r_one: 400_000,
            r_two: 5_000_000,
            r_three: 10_000_000,
            reactivity: 20,
            supply_cap: 100_000_000_000_000,
            enabled: true,
        },
        data: ReserveData {
            d_rate: 1_000_000_000_000,
            b_rate: 1_000_000_000_000,
            ir_mod: 10_000_000,
            b_supply: supplied,
            d_supply: borrowed,
            backstop_credit: 0,
            last_time: 1_000,
        },
        scalar: 10_000_000,
    }
}

fn default_ladder(env: &Env) -> Vec<LadderStep> {
    vec![
        env,
        LadderStep {
            cap_bps: 1_000, // 10%
            min_runs: 0,
            min_age_s: 0,
        },
        LadderStep {
            cap_bps: 4_000, // 40%
            min_runs: 3,
            min_age_s: 259_200, // 3 days
        },
        LadderStep {
            cap_bps: 10_000, // 100%
            min_runs: 10,
            min_age_s: 1_209_600, // 14 days
        },
    ]
}

fn scope_id_for(env: &Env, vault: &Address, token: &Address) -> BytesN<32> {
    use soroban_sdk::xdr::ToXdr;
    let mut pre = Bytes::from_slice(env, b"vibing-farmer/scope-id/v3");
    pre.append(&vault.clone().to_xdr(env));
    pre.append(&token.clone().to_xdr(env));
    pre.append(&Bytes::from_array(env, &0u32.to_be_bytes()));
    pre.append(&Bytes::from_array(env, &[0u8; 32]));
    pre.append(&Bytes::from_array(env, &0u32.to_be_bytes()));
    env.crypto().sha256(&pre).into()
}

struct Fixture {
    env: Env,
    owner: Address,
    guardian: Address,
    token: Address,
    pool: Address,
    guard: Address,
    vault: Address,
    router: Address,
    agent: Address,
    session_sk: SigningKey,
    exit_sk: SigningKey,
    permission_id: BytesN<32>,
    harness: Harness,
    mandate_ceiling: i128,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.ledger().set_network_id([42u8; 32]);
    env.ledger().with_mut(|li| {
        li.sequence_number = 100;
        li.timestamp = 1_000;
    });
    env.mock_all_auths();

    let owner = Address::generate(&env);
    let guardian = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let pool = env.register(MockBlendPool, ());
    MockBlendPoolClient::new(&env, &pool)
        .set_reserve(&reserve_with_util(&token, 5_000_000, 10_000_000)); // 50% util
    let guard = env.register(PoolGuard, (pool.clone(),));
    let vault = env.register(
        AutofarmVault,
        (
            admin,
            token.clone(),
            String::from_str(&env, "VF Vault"),
            String::from_str(&env, "vfVLT"),
        ),
    );
    let dummy_wasm_hash = BytesN::from_array(&env, &[0xAAu8; 32]);
    let router = env.register(FundingRouter, (dummy_wasm_hash,));

    let session_sk = SigningKey::from_bytes(&[0x11u8; 32]);
    let exit_sk = SigningKey::from_bytes(&[0x22u8; 32]);
    let session_pk = BytesN::from_array(&env, &session_sk.verifying_key().to_bytes());
    let exit_pk = BytesN::from_array(&env, &exit_sk.verifying_key().to_bytes());

    let mandate_ceiling: i128 = 1_000_000_000; // 100 USDC @ 7dp
    let agent_scope = AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: mandate_ceiling,
        period_duration: 86_400,
        spent_in_period: 0,
        period_start: 1_000,
        expiry: 1_000 + 30 * 86_400,
        revoked: false,
        per_execution_max: 200_000_000,
    };
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            session_pk,
            agent_scope,
            Some(router.clone()),
            Some(exit_pk),
        ),
    );

    StellarAssetClient::new(&env, &token).mint(&owner, &(mandate_ceiling * 2));
    TokenClient::new(&env, &token).approve(&owner, &router, &mandate_ceiling, &10_000);

    let harness = Harness {
        playbook: BytesN::from_array(&env, &[0x01u8; 32]),
        guard: guard.clone(),
        guardian: guardian.clone(),
        min_tranche: 10_000_000,  // 1 USDC
        max_tranche: 200_000_000, // 20 USDC
        min_interval_s: 3_600,    // 1 hour
        max_util_bps: 8_500,
        ladder: default_ladder(&env),
    };
    let permission_id = BytesN::from_array(&env, &[0x77u8; 32]);
    let initial_pps = autofarm_vault::AutofarmVaultClient::new(&env, &vault).price_per_share();
    let rec = PermissionRecordH {
        permission_id: permission_id.clone(),
        scope_id: scope_id_for(&env, &vault, &token),
        owner: owner.clone(),
        token: token.clone(),
        vault: vault.clone(),
        mandate_ceiling,
        confirmed_spent: 0,
        live_until_ledger: 10_000,
        revoked: false,
        paused: false,
        harness: harness.clone(),
        version_started_at: 1_000,
        entered_in_version: 0,
        completed_runs: 0,
        last_enter_ts: 0,
        max_level_cap: harness.ladder.len() - 1,
        high_water_pps: initial_pps,
    };
    env.as_contract(&router, || {
        env.storage()
            .persistent()
            .set(&DataKey::PermissionH(permission_id.clone()), &rec);
        env.storage()
            .persistent()
            .set(&DataKey::LinkedAgentH(agent.clone()), &permission_id);
    });

    Fixture {
        env,
        owner,
        guardian,
        token,
        pool,
        guard,
        vault,
        router,
        agent,
        session_sk,
        exit_sk,
        permission_id,
        harness,
        mandate_ceiling,
    }
}

fn sign_enter_auth(
    f: &Fixture,
    run_id: &BytesN<32>,
    step: u32,
    digest: &BytesN<32>,
    amount: i128,
) -> xdr::SorobanAuthorizationEntry {
    let invoke = MockAuthInvoke {
        contract: &f.router,
        fn_name: "enter",
        args: (
            f.permission_id.clone(),
            run_id.clone(),
            step,
            digest.clone(),
            f.agent.clone(),
            amount,
        )
            .into_val(&f.env),
        sub_invokes: &[MockAuthInvoke {
            contract: &f.vault,
            fn_name: "deposit",
            args: (f.agent.clone(), amount).into_val(&f.env),
            sub_invokes: &[],
        }],
    };
    let mut entry: xdr::SorobanAuthorizationEntry = MockAuth {
        address: &f.agent,
        invoke: &invoke,
    }
    .into();
    let xdr::SorobanCredentials::Address(creds) = &mut entry.credentials else {
        unreachable!()
    };
    creds.nonce = (f.env.ledger().timestamp() as i64) * 100 + step as i64;
    creds.signature_expiration_ledger = 9_999;
    let preimage =
        xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
            network_id: xdr::Hash([42u8; 32]),
            invocation: entry.root_invocation.clone(),
            nonce: creds.nonce,
            signature_expiration_ledger: creds.signature_expiration_ledger,
        });
    let bytes = preimage.to_xdr(xdr::Limits::none()).unwrap();
    let hash = f
        .env
        .crypto()
        .sha256(&Bytes::from_slice(&f.env, bytes.as_slice()))
        .to_array();
    let sig = f.session_sk.sign(&hash).to_bytes();
    creds.signature = xdr::ScVal::Bytes(xdr::ScBytes(sig.as_slice().try_into().unwrap()));
    entry
}

fn rid(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn enter_one_tx_real_ed25519_sig_updates_state_and_emits_compact_event() {
    let f = setup();
    let client = FundingRouterClient::new(&f.env, &f.router);
    let run = rid(&f.env, 1);
    let dig = rid(&f.env, 9);
    let amount = 50_000_000i128; // 5 USDC (<= L0 cap 10 USDC)

    let auth = sign_enter_auth(&f, &run, 0, &dig, amount);
    f.env.set_auths(&[auth]);
    client.enter(&f.permission_id, &run, &0, &dig, &f.agent, &amount);

    let event_count = f
        .env
        .events()
        .all()
        .filter_by_contract(&f.router)
        .events()
        .len();
    assert_eq!(event_count, 1);
    assert!(client.step_used(&f.permission_id, &run, &0));
    assert!(!client.step_used(&f.permission_id, &run, &1));
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.vault), amount);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.agent), 0);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.router), 0);

    let a = client.authority(&f.permission_id);
    assert_eq!(a.level, 0);
    assert_eq!(a.remaining_in_level, 50_000_000);
    assert_eq!(a.remaining_in_mandate, f.mandate_ceiling - amount);
    assert_eq!(a.next_enter_ts, 1_000 + 3_600);
    assert!(!a.paused);
    assert!(!a.revoked);

    // Charged exactly once in agent_account v5.
    assert_eq!(
        agent_account::AgentAccountClient::new(&f.env, &f.agent)
            .scope_of()
            .spent_in_period,
        amount
    );
}

#[test]
fn grant_h_rejects_invalid_harness_and_ladder_before_deploy() {
    let f = setup();
    f.env.mock_all_auths();
    let client = FundingRouterClient::new(&f.env, &f.router);
    let init = HarnessAgentInit {
        signer: BytesN::from_array(&f.env, &[1u8; 32]),
        exit_signer: Some(BytesN::from_array(&f.env, &[2u8; 32])),
        salt: BytesN::from_array(&f.env, &[3u8; 32]),
        cap: 100_000_000,
        token: f.token.clone(),
        target: f.vault.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&f.env, &[0u8; 32]),
        destination_domain: 0,
        period_duration: 86_400,
        expiry: 1_000_000,
    };
    let agents = vec![&f.env, init];

    // max_util_bps > 10_000
    let mut bad = f.harness.clone();
    bad.max_util_bps = 10_001;
    assert_eq!(
        client.try_grant_h(
            &f.owner,
            &f.token,
            &f.mandate_ceiling,
            &10_000,
            &bad,
            &agents
        ),
        Err(Ok(Error::from(RouterError::InvalidHarness)))
    );

    // min_tranche > max_tranche
    let mut bad = f.harness.clone();
    bad.min_tranche = 300_000_000;
    bad.max_tranche = 200_000_000;
    assert_eq!(
        client.try_grant_h(
            &f.owner,
            &f.token,
            &f.mandate_ceiling,
            &10_000,
            &bad,
            &agents
        ),
        Err(Ok(Error::from(RouterError::InvalidHarness)))
    );

    // 5 ladder rungs (> 4)
    let mut bad = f.harness.clone();
    bad.ladder = vec![
        &f.env,
        LadderStep {
            cap_bps: 1_000,
            min_runs: 0,
            min_age_s: 0,
        },
        LadderStep {
            cap_bps: 2_000,
            min_runs: 1,
            min_age_s: 10,
        },
        LadderStep {
            cap_bps: 3_000,
            min_runs: 2,
            min_age_s: 20,
        },
        LadderStep {
            cap_bps: 4_000,
            min_runs: 3,
            min_age_s: 30,
        },
        LadderStep {
            cap_bps: 5_000,
            min_runs: 4,
            min_age_s: 40,
        },
    ];
    assert_eq!(
        client.try_grant_h(
            &f.owner,
            &f.token,
            &f.mandate_ceiling,
            &10_000,
            &bad,
            &agents
        ),
        Err(Ok(Error::from(RouterError::InvalidLadder)))
    );

    // Non-strictly increasing ladder
    let mut bad = f.harness.clone();
    bad.ladder = vec![
        &f.env,
        LadderStep {
            cap_bps: 2_000,
            min_runs: 0,
            min_age_s: 0,
        },
        LadderStep {
            cap_bps: 2_000,
            min_runs: 3,
            min_age_s: 100,
        },
    ];
    assert_eq!(
        client.try_grant_h(
            &f.owner,
            &f.token,
            &f.mandate_ceiling,
            &10_000,
            &bad,
            &agents
        ),
        Err(Ok(Error::from(RouterError::InvalidLadder)))
    );

    // L0 unreachable (min_runs != 0)
    let mut bad = f.harness.clone();
    bad.ladder = vec![
        &f.env,
        LadderStep {
            cap_bps: 1_000,
            min_runs: 1,
            min_age_s: 0,
        },
    ];
    assert_eq!(
        client.try_grant_h(
            &f.owner,
            &f.token,
            &f.mandate_ceiling,
            &10_000,
            &bad,
            &agents
        ),
        Err(Ok(Error::from(RouterError::InvalidLadder)))
    );

    // exit_signer == Some(signer) rejected before approve / deploy_v2 (atomic, no state change)
    let allowance_before = TokenClient::new(&f.env, &f.token).allowance(&f.owner, &f.router);
    let mut same_signer_init = agents.get(0).unwrap();
    same_signer_init.exit_signer = Some(same_signer_init.signer.clone());
    assert_eq!(
        client.try_grant_h(
            &f.owner,
            &f.token,
            &f.mandate_ceiling,
            &10_000,
            &f.harness,
            &vec![&f.env, same_signer_init]
        ),
        Err(Ok(Error::from(RouterError::SameSignerH)))
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).allowance(&f.owner, &f.router),
        allowance_before
    );
}

#[test]
fn criteria_d_rejections_rollback_atomically() {
    let f = setup();
    let client = FundingRouterClient::new(&f.env, &f.router);
    let dig = rid(&f.env, 5);
    let run1 = rid(&f.env, 1);

    // First valid enter: 60M (6 USDC).
    f.env.mock_all_auths();
    client.enter(&f.permission_id, &run1, &0, &dig, &f.agent, &60_000_000);
    let snap = client.permission_harness(&f.permission_id).unwrap();
    let owner_bal = TokenClient::new(&f.env, &f.token).balance(&f.owner);
    let vault_bal = TokenClient::new(&f.env, &f.token).balance(&f.vault);

    // 1. Duplicate (run_id, step) -> rollback.
    assert_eq!(
        client.try_enter(&f.permission_id, &run1, &0, &dig, &f.agent, &10_000_000),
        Err(Ok(Error::from(RouterError::DuplicateStepH)))
    );

    // 2. Tranche too small (< min_tranche) and too large (> max_tranche) -> rollback.
    let run2 = rid(&f.env, 2);
    assert_eq!(
        client.try_enter(&f.permission_id, &run2, &0, &dig, &f.agent, &9_999_999),
        Err(Ok(Error::from(RouterError::TrancheOutOfBoundsH)))
    );
    assert_eq!(
        client.try_enter(&f.permission_id, &run2, &0, &dig, &f.agent, &200_000_001),
        Err(Ok(Error::from(RouterError::TrancheOutOfBoundsH)))
    );

    // 3. Cooldown active -> rollback.
    f.env.ledger().set_timestamp(1_000 + 3_599);
    assert_eq!(
        client.try_enter(&f.permission_id, &run2, &0, &dig, &f.agent, &10_000_000),
        Err(Ok(Error::from(RouterError::CooldownActiveH)))
    );

    // Advance past cooldown.
    f.env.ledger().set_timestamp(1_000 + 3_600);

    // 4. Level cap exceeded (60M already entered, L0 cap = 100M, try 50M = 110M) -> rollback.
    assert_eq!(
        client.try_enter(&f.permission_id, &run2, &0, &dig, &f.agent, &50_000_000),
        Err(Ok(Error::from(RouterError::LevelCapExceededH)))
    );

    // 5. Guard failed (pool utilization 90% > 85% and pool trap) -> rollback.
    MockBlendPoolClient::new(&f.env, &f.pool)
        .set_reserve(&reserve_with_util(&f.token, 9_000_000, 10_000_000));
    assert_eq!(
        client.try_enter(&f.permission_id, &run2, &0, &dig, &f.agent, &10_000_000),
        Err(Ok(Error::from(RouterError::GuardFailedH)))
    );
    MockBlendPoolClient::new(&f.env, &f.pool).set_trap(&true);
    assert_eq!(
        client.try_enter(&f.permission_id, &run2, &0, &dig, &f.agent, &10_000_000),
        Err(Ok(Error::from(RouterError::GuardFailedH)))
    );
    MockBlendPoolClient::new(&f.env, &f.pool)
        .set_reserve(&reserve_with_util(&f.token, 5_000_000, 10_000_000));

    // Confirm zero state mutation from all rejected calls.
    assert!(!client.step_used(&f.permission_id, &run2, &0));
    assert_eq!(client.permission_harness(&f.permission_id).unwrap(), snap);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.owner),
        owner_bal
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.vault),
        vault_bal
    );
}

#[test]
fn enter_rejects_scope_drift_atomically() {
    let f = setup();
    let client = FundingRouterClient::new(&f.env, &f.router);
    let dig = rid(&f.env, 8);
    let run = rid(&f.env, 9);
    let snap = client.permission_harness(&f.permission_id).unwrap();
    let owner_bal = TokenClient::new(&f.env, &f.token).balance(&f.owner);
    let vault_bal = TokenClient::new(&f.env, &f.token).balance(&f.vault);

    // Simulate drift between recorded scope_id and the agent's live scope_of().
    f.env.as_contract(&f.router, || {
        let key = DataKey::PermissionH(f.permission_id.clone());
        let mut rec: PermissionRecordH = f.env.storage().persistent().get(&key).unwrap();
        rec.scope_id = BytesN::from_array(&f.env, &[0xEEu8; 32]);
        f.env.storage().persistent().set(&key, &rec);
    });
    let drifted_snap = client.permission_harness(&f.permission_id).unwrap();
    assert_ne!(drifted_snap.scope_id, snap.scope_id);

    f.env.mock_all_auths();
    assert_eq!(
        client.try_enter(&f.permission_id, &run, &0, &dig, &f.agent, &50_000_000),
        Err(Ok(Error::from(RouterError::ScopeMismatchV3)))
    );

    // Zero state or balance changes on rejection.
    assert!(!client.step_used(&f.permission_id, &run, &0));
    assert_eq!(
        client.permission_harness(&f.permission_id).unwrap(),
        drifted_snap
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.owner),
        owner_bal
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.vault),
        vault_bal
    );
}

#[test]
fn ladder_promotion_auto_demote_on_pps_drop_and_set_playbook_preserves_mandate() {
    let f = setup();
    f.env.mock_all_auths();
    let client = FundingRouterClient::new(&f.env, &f.router);
    let dig = rid(&f.env, 7);

    // 3 runs of 30M each -> 90M total, completed_runs = 3.
    for i in 0..3u8 {
        f.env.ledger().set_timestamp(1_000 + (i as u64) * 3_600);
        client.enter(
            &f.permission_id,
            &rid(&f.env, i + 1),
            &0,
            &dig,
            &f.agent,
            &30_000_000,
        );
    }
    // Before 3 days age: still L0!
    f.env.ledger().set_timestamp(1_000 + 259_199);
    assert_eq!(client.authority(&f.permission_id).level, 0);

    // At 3 days age: promoted to L1 (40% = 400M cap, 310M remaining in level).
    f.env.ledger().set_timestamp(1_000 + 259_200);
    let auth_l1 = client.authority(&f.permission_id);
    assert_eq!(auth_l1.level, 1);
    assert_eq!(auth_l1.remaining_in_level, 310_000_000);

    // Execute L1 entry of 150M (total 240M).
    client.enter(
        &f.permission_id,
        &rid(&f.env, 10),
        &0,
        &dig,
        &f.agent,
        &150_000_000,
    );

    // Simulate vault PPS drop below recorded high_water_pps -> auto-demote to L0.
    f.env.as_contract(&f.router, || {
        let key = DataKey::PermissionH(f.permission_id.clone());
        let mut rec: PermissionRecordH = f.env.storage().persistent().get(&key).unwrap();
        rec.high_water_pps += 1_000;
        f.env.storage().persistent().set(&key, &rec);
    });
    f.env.ledger().set_timestamp(1_000 + 259_200 + 3_600);
    assert_eq!(
        client.try_enter(
            &f.permission_id,
            &rid(&f.env, 11),
            &0,
            &dig,
            &f.agent,
            &10_000_000
        ),
        Err(Ok(Error::from(RouterError::LevelCapExceededH)))
    );

    // set_playbook (rollback/new version): resets level to L0 and version history to 0,
    // preserves confirmed_spent (240M) against mandate_ceiling (1000M).
    let mut new_harness = f.harness.clone();
    new_harness.playbook = BytesN::from_array(&f.env, &[0x02u8; 32]);
    client.set_playbook(&f.permission_id, &new_harness);
    let after = client.authority(&f.permission_id);
    assert_eq!(after.level, 0);
    assert_eq!(after.remaining_in_level, 100_000_000);
    assert_eq!(after.remaining_in_mandate, 760_000_000);

    // Cross-version mandate ceiling enforcement: consume remaining ceiling across versions.
    f.env.as_contract(&f.router, || {
        let key = DataKey::PermissionH(f.permission_id.clone());
        let mut rec: PermissionRecordH = f.env.storage().persistent().get(&key).unwrap();
        rec.confirmed_spent = f.mandate_ceiling - 15_000_000;
        f.env.storage().persistent().set(&key, &rec);
    });
    assert_eq!(
        client.try_enter(
            &f.permission_id,
            &rid(&f.env, 12),
            &0,
            &dig,
            &f.agent,
            &20_000_000
        ),
        Err(Ok(Error::from(RouterError::MandateExceededH)))
    );
}

#[test]
fn guardian_permissions_paused_revoked_expired_and_exit_independence() {
    let f = setup();
    let client = FundingRouterClient::new(&f.env, &f.router);
    let dig = rid(&f.env, 4);

    // Seed one deposit so agent holds vault shares.
    f.env.mock_all_auths();
    client.enter(
        &f.permission_id,
        &rid(&f.env, 1),
        &0,
        &dig,
        &f.agent,
        &50_000_000,
    );

    // Guardian CAN lower (2 -> 1), CANNOT raise (1 -> 2), CANNOT unpause, CANNOT set_playbook.
    f.env.set_auths(&[]);
    f.env.mock_auths(&[MockAuth {
        address: &f.guardian,
        invoke: &MockAuthInvoke {
            contract: &f.router,
            fn_name: "lower",
            args: (f.permission_id.clone(), 1u32, f.guardian.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    client.lower(&f.permission_id, &1, &f.guardian);
    assert_eq!(
        client
            .permission_harness(&f.permission_id)
            .unwrap()
            .max_level_cap,
        1
    );

    f.env.mock_auths(&[MockAuth {
        address: &f.guardian,
        invoke: &MockAuthInvoke {
            contract: &f.router,
            fn_name: "lower",
            args: (f.permission_id.clone(), 2u32, f.guardian.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert_eq!(
        client.try_lower(&f.permission_id, &2, &f.guardian),
        Err(Ok(Error::from(RouterError::InvalidLevelH)))
    );

    // Guardian CAN pause.
    f.env.mock_auths(&[MockAuth {
        address: &f.guardian,
        invoke: &MockAuthInvoke {
            contract: &f.router,
            fn_name: "pause",
            args: (f.permission_id.clone(), f.guardian.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    client.pause(&f.permission_id, &f.guardian);
    assert!(client.authority(&f.permission_id).paused);

    // Guardian CANNOT unpause.
    f.env.mock_auths(&[MockAuth {
        address: &f.guardian,
        invoke: &MockAuthInvoke {
            contract: &f.router,
            fn_name: "unpause",
            args: (f.permission_id.clone(),).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_unpause(&f.permission_id).is_err());

    // Guardian CANNOT set_playbook.
    f.env.mock_auths(&[MockAuth {
        address: &f.guardian,
        invoke: &MockAuthInvoke {
            contract: &f.router,
            fn_name: "set_playbook",
            args: (f.permission_id.clone(), f.harness.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(client
        .try_set_playbook(&f.permission_id, &f.harness)
        .is_err());

    // Paused blocks enter.
    f.env.mock_all_auths();
    f.env.ledger().set_timestamp(1_000 + 3_600);
    assert_eq!(
        client.try_enter(
            &f.permission_id,
            &rid(&f.env, 2),
            &0,
            &dig,
            &f.agent,
            &10_000_000
        ),
        Err(Ok(Error::from(RouterError::PausedH)))
    );

    // Hard invariant: owner_withdraw AND revoke succeed while router is PAUSED AND guard/pool
    // is BROKEN (trapping)!
    MockBlendPoolClient::new(&f.env, &f.pool).set_trap(&true);
    let agent_client = agent_account::AgentAccountClient::new(&f.env, &f.agent);
    let swept = agent_client.owner_withdraw(&f.owner);
    assert_eq!(swept, 50_000_000 - 1_000); // minus DEAD_SHARES
    agent_client.revoke();
    assert!(agent_client.scope_of().revoked);

    // Owner CAN unpause; revoke_h blocks enter; expired blocks enter.
    client.unpause(&f.permission_id);
    assert!(!client.authority(&f.permission_id).paused);
    client.revoke_h(&f.permission_id);
    assert_eq!(
        client.try_enter(
            &f.permission_id,
            &rid(&f.env, 3),
            &0,
            &dig,
            &f.agent,
            &10_000_000
        ),
        Err(Ok(Error::from(RouterError::RevokedH)))
    );

    // Unrevoke in storage only to test ExpiredH cleanly.
    f.env.as_contract(&f.router, || {
        let key = DataKey::PermissionH(f.permission_id.clone());
        let mut rec: PermissionRecordH = f.env.storage().persistent().get(&key).unwrap();
        rec.revoked = false;
        f.env.storage().persistent().set(&key, &rec);
    });
    f.env.ledger().with_mut(|li| li.sequence_number = 10_000);
    assert_eq!(
        client.try_enter(
            &f.permission_id,
            &rid(&f.env, 4),
            &0,
            &dig,
            &f.agent,
            &10_000_000
        ),
        Err(Ok(Error::from(RouterError::ExpiredH)))
    );

    assert_eq!(
        agent_account::AgentAccountClient::new(&f.env, &f.agent).exit_signer(),
        BytesN::from_array(&f.env, &f.exit_sk.verifying_key().to_bytes())
    );
    assert_eq!(f.harness.guard, f.guard);
}
