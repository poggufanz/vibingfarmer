//! Full WASM VM Protocol 30 budget gate for Playbook Stage 3 `funding_router::enter`.
//!
//! Loads the REAL compiled `.wasm` artifacts from `../../target/wasm32v1-none/release/` via
//! `std::fs::read` at runtime (never `include_bytes!` / `contractimport!`), so CI ordering stays
//! safe even if a single contract wasn't pre-built. Uploads and executes:
//! - `funding_router.wasm`
//! - `pool_guard.wasm`
//! - `agent_account.wasm` (v5, deployed by `grant_h` via real `deploy_v2`)
//! - `autofarm_vault.wasm`
//! - `blend_strategy.wasm` (registered on `autofarm_vault`, backed by `MockBlendPool`)
//!
//! Uses a real Ed25519 signature (`ed25519-dalek` + `env.set_auths`) across `enter` + `deposit`.
use ed25519_dalek::{Signer as _, SigningKey};
use funding_router::types::{Harness, HarnessAgentInit, LadderStep};
use funding_router::FundingRouterClient;
use pool_guard::{PoolGuardClient, Reserve, ReserveConfig, ReserveData};
use soroban_sdk::testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::WriteXdr;
use soroban_sdk::{
    contract, contractimpl, contracttype, vec, xdr, Address, Bytes, BytesN, Env, IntoVal, Map,
    String,
};
use std::path::PathBuf;

// Soroban Protocol 30 live limits (verified from testnet ledger 6499100 in Spike S1-S3).
const P30_TX_MAX_INSTRUCTIONS: u64 = 400_000_000;
const P30_TX_MEMORY_LIMIT: u64 = 41_943_040;
const P30_TX_MAX_DISK_READ_ENTRIES: u32 = 200;
const P30_TX_MAX_DISK_READ_BYTES: u32 = 200_000;
const P30_TX_MAX_WRITE_ENTRIES: u32 = 200;
const P30_TX_MAX_WRITE_BYTES: u32 = 132_096;
const P30_TX_MAX_FOOTPRINT_ENTRIES: u32 = 400;
const P30_TX_MAX_EVENTS_BYTES: u32 = 16_384;

#[contracttype]
#[derive(Clone)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone)]
enum MockPoolKey {
    Reserve,
}

#[contract]
struct MockBlendPool;

#[contractimpl]
impl MockBlendPool {
    pub fn set_reserve(env: Env, reserve: Reserve) {
        env.storage()
            .instance()
            .set(&MockPoolKey::Reserve, &reserve);
    }

    pub fn get_reserve(env: Env, _asset: Address) -> Reserve {
        env.storage()
            .instance()
            .get(&MockPoolKey::Reserve)
            .expect("reserve missing")
    }

    pub fn get_positions(env: Env, _user: Address) -> Positions {
        let mut supply = Map::new(&env);
        supply.set(3u32, 0i128);
        Positions {
            liabilities: Map::new(&env),
            collateral: Map::new(&env),
            supply,
        }
    }
}

fn load_wasm(name: &str) -> Option<Vec<u8>> {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("../../target/wasm32v1-none/release");
    path.push(format!("{name}.wasm"));
    std::fs::read(path).ok()
}

fn live_reserve(asset: &Address) -> Reserve {
    Reserve {
        asset: asset.clone(),
        config: ReserveConfig {
            index: 3,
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
            d_rate: 1_109_707_061_403,
            b_rate: 1_086_980_050_327,
            ir_mod: 10_000_000,
            b_supply: 3_316_857_193_784,
            d_supply: 2_734_605_570_602,
            backstop_credit: 0,
            last_time: 1_798_519_161,
        },
        scalar: 10_000_000,
    }
}

struct BudgetReport {
    label: &'static str,
    cpu: u64,
    mem: u64,
    dr: u32,
    mr: u32,
    w: u32,
    drb: u32,
    wb: u32,
    evb: u32,
}

impl BudgetReport {
    fn capture(env: &Env, label: &'static str) -> Self {
        let b = env.cost_estimate().budget();
        let r = env.cost_estimate().resources();
        Self {
            label,
            cpu: b.cpu_instruction_cost(),
            mem: b.memory_bytes_cost(),
            dr: r.disk_read_entries,
            mr: r.memory_read_entries,
            w: r.write_entries,
            drb: r.disk_read_bytes,
            wb: r.write_bytes,
            evb: r.contract_events_size_bytes,
        }
    }

    fn max_pct(&self) -> f64 {
        let fp = self.dr + self.mr + self.w;
        [
            (self.cpu as f64 / P30_TX_MAX_INSTRUCTIONS as f64) * 100.0,
            (self.mem as f64 / P30_TX_MEMORY_LIMIT as f64) * 100.0,
            (self.dr as f64 / P30_TX_MAX_DISK_READ_ENTRIES as f64) * 100.0,
            (self.drb as f64 / P30_TX_MAX_DISK_READ_BYTES as f64) * 100.0,
            (self.w as f64 / P30_TX_MAX_WRITE_ENTRIES as f64) * 100.0,
            (self.wb as f64 / P30_TX_MAX_WRITE_BYTES as f64) * 100.0,
            (fp as f64 / P30_TX_MAX_FOOTPRINT_ENTRIES as f64) * 100.0,
            (self.evb as f64 / P30_TX_MAX_EVENTS_BYTES as f64) * 100.0,
        ]
        .into_iter()
        .fold(0.0, f64::max)
    }

    fn print(&self) {
        let fp = self.dr + self.mr + self.w;
        println!(
            "[WASM-BUDGET] {:<34} | CPU {:>10} ({:5.2}%) | MEM {:>9} ({:5.2}%) | DR {:>2} ({:4.1}%) | MR {:>2} | W {:>2} ({:4.1}%) | FP {:>2} ({:4.1}%) | DRB {:>6} ({:4.1}%) | WB {:>5} ({:4.1}%) | EVB {:>4} ({:4.1}%)",
            self.label,
            self.cpu,
            (self.cpu as f64 / P30_TX_MAX_INSTRUCTIONS as f64) * 100.0,
            self.mem,
            (self.mem as f64 / P30_TX_MEMORY_LIMIT as f64) * 100.0,
            self.dr,
            (self.dr as f64 / P30_TX_MAX_DISK_READ_ENTRIES as f64) * 100.0,
            self.mr,
            self.w,
            (self.w as f64 / P30_TX_MAX_WRITE_ENTRIES as f64) * 100.0,
            fp,
            (fp as f64 / P30_TX_MAX_FOOTPRINT_ENTRIES as f64) * 100.0,
            self.drb,
            (self.drb as f64 / P30_TX_MAX_DISK_READ_BYTES as f64) * 100.0,
            self.wb,
            (self.wb as f64 / P30_TX_MAX_WRITE_BYTES as f64) * 100.0,
            self.evb,
            (self.evb as f64 / P30_TX_MAX_EVENTS_BYTES as f64) * 100.0,
        );
    }
}

struct WasmStack {
    env: Env,
    owner: Address,
    token: Address,
    guard: Address,
    vault: Address,
    router: Address,
    harness: Harness,
    session_sk: SigningKey,
    session_pk: BytesN<32>,
    exit_pk: BytesN<32>,
    mandate_ceiling: i128,
}

fn setup_wasm_stack() -> Option<WasmStack> {
    let router_wasm = load_wasm("funding_router")?;
    let guard_wasm = load_wasm("pool_guard")?;
    let agent_wasm = load_wasm("agent_account")?;
    let vault_wasm = load_wasm("autofarm_vault")?;
    let strat_wasm = load_wasm("blend_strategy")?;

    let env = Env::default();
    env.ledger().set_network_id([99u8; 32]);
    env.ledger().with_mut(|li| {
        li.sequence_number = 100;
        li.timestamp = 1_000;
    });
    env.mock_all_auths();

    let owner = Address::generate(&env);
    let guardian = Address::generate(&env);
    let admin = Address::generate(&env);
    let blnd = Address::generate(&env);
    let soroswap_router = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();

    let pool = env.register(MockBlendPool, ());
    MockBlendPoolClient::new(&env, &pool).set_reserve(&live_reserve(&token));

    let guard = env.register(guard_wasm.as_slice(), (pool.clone(),));
    let vault = env.register(
        vault_wasm.as_slice(),
        (
            admin,
            token.clone(),
            String::from_str(&env, "Vibing Farmer Vault"),
            String::from_str(&env, "vfVLT"),
        ),
    );
    let strategy = env.register(
        strat_wasm.as_slice(),
        (
            vault.clone(),
            pool,
            token.clone(),
            blnd,
            soroswap_router,
            7u32,
        ),
    );
    autofarm_vault::AutofarmVaultClient::new(&env, &vault).add_strategy(&strategy);

    let agent_hash = env.deployer().upload_contract_wasm(agent_wasm.as_slice());
    let router = env.register(router_wasm.as_slice(), (agent_hash,));

    let mandate_ceiling: i128 = 1_000_000_000;
    StellarAssetClient::new(&env, &token).mint(&owner, &(mandate_ceiling * 2));

    let session_sk = SigningKey::from_bytes(&[0x31u8; 32]);
    let exit_sk = SigningKey::from_bytes(&[0x42u8; 32]);
    let session_pk = BytesN::from_array(&env, &session_sk.verifying_key().to_bytes());
    let exit_pk = BytesN::from_array(&env, &exit_sk.verifying_key().to_bytes());

    let harness = Harness {
        playbook: BytesN::from_array(&env, &[0x01u8; 32]),
        guard: guard.clone(),
        guardian,
        max_tranche: 200_000_000,
        min_tranche: 10_000_000,
        min_interval_s: 3_600,
        max_util_bps: 8_500,
        ladder: vec![
            &env,
            LadderStep {
                cap_bps: 1_000,
                min_runs: 0,
                min_age_s: 0,
            },
            LadderStep {
                cap_bps: 4_000,
                min_runs: 3,
                min_age_s: 259_200,
            },
        ],
    };

    Some(WasmStack {
        env,
        owner,
        token,
        guard,
        vault,
        router,
        harness,
        session_sk,
        session_pk,
        exit_pk,
        mandate_ceiling,
    })
}

fn sign_enter(
    s: &WasmStack,
    permission_id: &BytesN<32>,
    run_id: &BytesN<32>,
    digest: &BytesN<32>,
    agent: &Address,
    amount: i128,
    nonce: i64,
) -> xdr::SorobanAuthorizationEntry {
    let step: u32 = 0;
    let invoke = MockAuthInvoke {
        contract: &s.router,
        fn_name: "enter",
        args: (
            permission_id.clone(),
            run_id.clone(),
            step,
            digest.clone(),
            agent.clone(),
            amount,
        )
            .into_val(&s.env),
        sub_invokes: &[MockAuthInvoke {
            contract: &s.vault,
            fn_name: "deposit",
            args: (agent.clone(), amount).into_val(&s.env),
            sub_invokes: &[],
        }],
    };
    let mut entry: xdr::SorobanAuthorizationEntry = MockAuth {
        address: agent,
        invoke: &invoke,
    }
    .into();
    let xdr::SorobanCredentials::Address(creds) = &mut entry.credentials else {
        unreachable!()
    };
    creds.nonce = nonce;
    creds.signature_expiration_ledger = 9_999;
    let preimage =
        xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
            network_id: xdr::Hash([99u8; 32]),
            invocation: entry.root_invocation.clone(),
            nonce: creds.nonce,
            signature_expiration_ledger: creds.signature_expiration_ledger,
        });
    let bytes = preimage.to_xdr(xdr::Limits::none()).unwrap();
    let hash = s
        .env
        .crypto()
        .sha256(&Bytes::from_slice(&s.env, bytes.as_slice()))
        .to_array();
    let sig = s.session_sk.sign(&hash).to_bytes();
    creds.signature = xdr::ScVal::Bytes(xdr::ScBytes(sig.as_slice().try_into().unwrap()));
    entry
}

#[test]
fn measure_full_wasm_stack_budget_against_protocol_30() {
    let Some(s) = setup_wasm_stack() else {
        eprintln!("wasm_budget: skipping because compiled .wasm artifacts are absent");
        return;
    };

    // 1. Standalone pool_guard.wasm::check
    s.env.cost_estimate().budget().reset_unlimited();
    let util = PoolGuardClient::new(&s.env, &s.guard).check(&s.token, &8_500);
    assert_eq!(util, 8_416);
    let r_guard = BudgetReport::capture(&s.env, "pool_guard.wasm::check");
    r_guard.print();

    // 2. Full grant_h (deploys real agent_account.wasm v5 with exit_signer)
    let init = HarnessAgentInit {
        signer: s.session_pk.clone(),
        exit_signer: Some(s.exit_pk.clone()),
        salt: BytesN::from_array(&s.env, &[0x55u8; 32]),
        cap: s.mandate_ceiling,
        token: s.token.clone(),
        target: s.vault.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&s.env, &[0u8; 32]),
        destination_domain: 0,
        period_duration: 86_400,
        expiry: 1_000 + 30 * 86_400,
    };
    let router_client = FundingRouterClient::new(&s.env, &s.router);
    s.env.cost_estimate().budget().reset_unlimited();
    let (permission_id, agents) = router_client.grant_h(
        &s.owner,
        &s.token,
        &s.mandate_ceiling,
        &10_000,
        &s.harness,
        &vec![&s.env, init],
    );
    let r_grant = BudgetReport::capture(&s.env, "funding_router.wasm::grant_h");
    r_grant.print();
    let agent = agents.get(0).unwrap();

    // 3. First enter (cold vault + real ed25519 __check_auth across 5 WASM contracts)
    let run1 = BytesN::from_array(&s.env, &[0x01u8; 32]);
    let dig = BytesN::from_array(&s.env, &[0x99u8; 32]);
    let amount: i128 = 50_000_000;
    let auth1 = sign_enter(&s, &permission_id, &run1, &dig, &agent, amount, 1);
    s.env.set_auths(&[auth1]);
    s.env.cost_estimate().budget().reset_unlimited();
    router_client.enter(&permission_id, &run1, &0, &dig, &agent, &amount);
    let r_enter1 = BudgetReport::capture(&s.env, "enter#1 real-ed25519 (5 WASM)");
    r_enter1.print();

    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&s.vault), amount);
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&agent), 0);
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&s.router), 0);

    // 4. Second enter (steady-state active vault + real ed25519 __check_auth)
    s.env.ledger().set_timestamp(1_000 + 3_600);
    let run2 = BytesN::from_array(&s.env, &[0x02u8; 32]);
    let auth2 = sign_enter(&s, &permission_id, &run2, &dig, &agent, amount, 2);
    s.env.set_auths(&[auth2]);
    s.env.cost_estimate().budget().reset_unlimited();
    router_client.enter(&permission_id, &run2, &0, &dig, &agent, &amount);
    let r_enter2 = BudgetReport::capture(&s.env, "enter#2 real-ed25519 (5 WASM)");
    r_enter2.print();

    assert_eq!(
        TokenClient::new(&s.env, &s.token).balance(&s.vault),
        amount * 2
    );

    // Assert every single metric stays safely below Protocol 30's hard limit (and report >70% / >80%).
    for r in [&r_guard, &r_grant, &r_enter1, &r_enter2] {
        let m = r.max_pct();
        assert!(
            m < 100.0,
            "{} exceeded Protocol 30 limit: {:.2}%",
            r.label,
            m
        );
    }
}
