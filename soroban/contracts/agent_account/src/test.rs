#![cfg(test)]
use crate::types::AgentScope;
use crate::{AgentAccount, AgentAccountClient};
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};
use soroban_sdk::{Address, BytesN, Env};

fn scope(env: &Env, owner: &Address, vault: &Address, token: &Address) -> AgentScope {
    AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: 1_000_000_000, // 1,000 units @ 6dp
        period_duration: 86_400,       // 1 day
        spent_in_period: 0,
        period_start: 0,
        expiry: 4_000_000_000, // far future
        revoked: false,
        // Unrestricted sentinel — these existing tests exercise cap_per_period, not the v4
        // per-execution cap; dedicated per_execution_max tests below use their own tighter value.
        per_execution_max: i128::MAX,
    }
}

// A real Stellar Asset Contract token. Registration runs the agent constructor's
// self-approve (Task 2), which cross-calls `token.approve` — so the scope's token must
// be a live SAC, not a bare generated address, or the constructor traps (MissingValue).
fn sac_token(env: &Env) -> Address {
    let admin = Address::generate(env);
    env.register_stellar_asset_contract_v2(admin).address()
}

#[test]
fn test_constructor_stores_scope_and_key() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[7u8; 32]);
    let s = scope(&env, &owner, &vault, &token);

    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey.clone(),
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let client = AgentAccountClient::new(&env, &id);

    let got = client.scope_of();
    assert_eq!(got.target, vault);
    assert_eq!(got.cap_per_period, 1_000_000_000);
    assert!(!got.revoked);
    assert_eq!(client.signer(), pubkey);
    // Legacy direct deploy: no funding router stored.
    assert_eq!(client.router(), None);
}

// --- Task 3: signature verification ---
use crate::types::AccountError;
use soroban_sdk::auth::Context;
use soroban_sdk::testutils::BytesN as _;
use soroban_sdk::{IntoVal, Vec};

#[test]
fn test_check_auth_rejects_bad_signature() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    // Random pubkey we do NOT hold the secret for → any signature must fail.
    let pubkey = BytesN::from_array(&env, &[9u8; 32]);
    let s = scope(&env, &owner, &vault, &token);
    let id = env.register(
        AgentAccount,
        (owner, pubkey, s, None::<Address>, None::<BytesN<32>>),
    );

    // `__` fns are not exposed on the client; the SDK testutils entrypoint for
    // exercising a custom account is `try_invoke_contract_check_auth`. It takes
    // the payload as BytesN<32> (the host wraps it into Hash<32>) and the
    // signature as a Val. A junk signature over a random payload must reject.
    let payload = BytesN::random(&env);
    let junk_sig = BytesN::from_array(&env, &[0u8; 64]);
    let contexts: Vec<Context> = Vec::new(&env);
    let res = env.try_invoke_contract_check_auth::<AccountError>(
        &id,
        &payload,
        junk_sig.into_val(&env),
        &contexts,
    );
    assert!(res.is_err());
}

// --- Task 4: scope enforcement ---
use soroban_sdk::auth::ContractContext;
use soroban_sdk::{symbol_short, Val};

// Build a deposit auth context for `vault` spending `amount`.
fn deposit_ctx(env: &Env, vault: &Address, agent: &Address, amount: i128) -> Vec<Context> {
    let args: Vec<Val> = (agent.clone(), amount).into_val(env);
    Vec::from_array(
        env,
        [Context::Contract(ContractContext {
            contract: vault.clone(),
            fn_name: symbol_short!("deposit"),
            args,
        })],
    )
}

// Real autofarm vault backed by the scope token — its `deposit` performs a real
// `transfer_from(spender=vault, from=agent)` against the constructor allowance.
fn real_vault(env: &Env, admin: &Address, token: &Address) -> Address {
    env.register(
        autofarm_vault::AutofarmVault,
        (
            admin.clone(),
            token.clone(),
            soroban_sdk::String::from_str(env, "Vault"),
            soroban_sdk::String::from_str(env, "vfVLT"),
        ),
    )
}

fn deposit_scope(
    env: &Env,
    owner: &Address,
    vault: &Address,
    token: &Address,
    cap: i128,
    period_duration: u64,
    expiry: u64,
) -> AgentScope {
    AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: cap,
        period_duration,
        spent_in_period: 0,
        period_start: 0,
        expiry,
        revoked: false,
        per_execution_max: i128::MAX,
    }
}

// Simulate the session-key path's scope check, then move real tokens through the vault. A
// deposit is only modeled as accepted when BOTH enforce() and the vault's transfer_from succeed.
fn enforce_and_deposit(
    env: &Env,
    agent: &Address,
    vault: &Address,
    amount: i128,
) -> Result<i128, AccountError> {
    let ctx = deposit_ctx(env, vault, agent, amount);
    env.as_contract(agent, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    })?;
    Ok(crate::vault_client::VaultClient::new(env, vault).deposit(agent, &amount))
}

#[test]
fn test_scope_rejects_wrong_vault() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let wrong_vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            scope(&env, &Address::generate(&env), &vault, &token),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let ctx = deposit_ctx(&env, &wrong_vault, &id, 10);
    // enforce_scope is the unit under test (auth-independent):
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::VaultMismatch));
}

#[test]
fn test_scope_rejects_when_revoked() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let mut s = scope(&env, &Address::generate(&env), &vault, &token);
    s.revoked = true;
    let id = env.register(
        AgentAccount,
        (owner, pubkey, s, None::<Address>, None::<BytesN<32>>),
    );
    let ctx = deposit_ctx(&env, &vault, &id, 10);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::Revoked));
}

#[test]
fn test_scope_rejects_when_expired() {
    let env = Env::default();
    env.ledger().set_timestamp(5_000_000_000); // past the far-future expiry
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            scope(&env, &Address::generate(&env), &vault, &token),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let ctx = deposit_ctx(&env, &vault, &id, 10);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::Expired));
}

#[test]
fn test_scope_rejects_over_cap() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            scope(&env, &Address::generate(&env), &vault, &token),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let ctx = deposit_ctx(&env, &vault, &id, 2_000_000_000); // > 1,000,000,000 cap
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::CapExceeded));
}

#[test]
fn test_scope_accumulates_and_resets_period() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            scope(&env, &Address::generate(&env), &vault, &token),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    // First spend of 600 units (cap is 1,000) → ok, spent=600.
    let ctx1 = deposit_ctx(&env, &vault, &id, 600_000_000);
    assert!(env
        .as_contract(&id, || AgentAccount::enforce_scope_for_test(
            env.clone(),
            ctx1
        ))
        .is_ok());

    // Second spend of 600 in same period → would total 1,200 > cap → reject.
    let ctx2 = deposit_ctx(&env, &vault, &id, 600_000_000);
    assert_eq!(
        env.as_contract(&id, || AgentAccount::enforce_scope_for_test(
            env.clone(),
            ctx2
        )),
        Err(AccountError::CapExceeded)
    );

    // Advance past period_duration (86,400s) → period resets, 600 ok again.
    env.ledger().set_timestamp(1000 + 86_401);
    let ctx3 = deposit_ctx(&env, &vault, &id, 600_000_000);
    assert!(env
        .as_contract(&id, || AgentAccount::enforce_scope_for_test(
            env.clone(),
            ctx3
        ))
        .is_ok());
}

// autofarm_vault mints this many shares to ITSELF (locked forever) on a vault's first-ever
// deposit — an inflation-attack guard (autofarm_vault::vault::DEAD_SHARES, `pub(crate)` so not
// importable from here). Every fresh-vault first deposit in this file's tests must dock its
// expected share count by this amount.
const VAULT_DEAD_SHARES: i128 = 1000;

// --- Task 1: local vault client interface (no wasm import) ---
#[test]
fn vault_client_iface_compiles_and_calls() {
    // Arrange: register the real vault (via its struct type — autofarm_vault exposes no WASM
    // const, and a dev-dep struct registration keeps cross-contract calls working in the
    // test env while avoiding the 1d build-time wasm link collision) and a SAC token.
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token = sac.address();
    let vault = env.register(
        autofarm_vault::AutofarmVault,
        (
            admin.clone(),
            token.clone(),
            soroban_sdk::String::from_str(&env, "Vault"),
            soroban_sdk::String::from_str(&env, "vfVLT"),
        ),
    );
    // Act: call deposit through OUR local client (proves the iface matches the deployed vault).
    let token_admin = soroban_sdk::token::StellarAssetClient::new(&env, &token);
    let holder = Address::generate(&env);
    token_admin.mint(&holder, &100_000_000);
    soroban_sdk::token::TokenClient::new(&env, &token).approve(
        &holder,
        &vault,
        &100_000_000,
        &1_000_000,
    );
    let shares = crate::vault_client::VaultClient::new(&env, &vault).deposit(&holder, &50_000_000);
    // Assert: this is the vault's first-ever deposit, so DEAD_SHARES is carved out and locked
    // in the vault itself — the holder mints amount - DEAD_SHARES, not a flat 1:1.
    assert_eq!(shares, 50_000_000 - VAULT_DEAD_SHARES);
    assert_eq!(
        crate::vault_client::VaultClient::new(&env, &vault).balance(&holder),
        50_000_000 - VAULT_DEAD_SHARES
    );
}

#[test]
fn test_cap_never_exceeded_property() {
    // Sequence of deposits within one period must never let cumulative spend
    // pass the cap, regardless of split.
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            scope(&env, &Address::generate(&env), &vault, &token),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let cap = 1_000_000_000i128;
    let mut accepted = 0i128;
    for chunk in [300_000_000i128, 300_000_000, 300_000_000, 300_000_000] {
        let ctx = deposit_ctx(&env, &vault, &id, chunk);
        if env
            .as_contract(&id, || {
                AgentAccount::enforce_scope_for_test(env.clone(), ctx)
            })
            .is_ok()
        {
            accepted += chunk;
        }
    }
    assert!(
        accepted <= cap,
        "accepted {} exceeded cap {}",
        accepted,
        cap
    );
}

// --- Task 2: constructor self-approves the vault for the whole lifetime ---
#[test]
fn constructor_self_approves_vault_for_cap() {
    // Arrange
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token = sac.address();
    let vault = Address::generate(&env); // any address; approve does not call it
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let cap: i128 = 100_000_000;
    let s = AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: cap,
        period_duration: 3600,
        spent_in_period: 0,
        period_start: 0,
        expiry: env.ledger().timestamp() + 3600,
        revoked: false,
        per_execution_max: cap, // unrestricted relative to cap_per_period — not under test here
    };
    // Act: deploy the agent with the constructor.
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    // Assert: expiry is now + 3600 with a 3600s period, so the constructor allowance covers
    // (3600 / 3600) + 1 = 2 spending windows.
    let allowance = soroban_sdk::token::TokenClient::new(&env, &token).allowance(&agent, &vault);
    assert_eq!(allowance, cap * 2);
}

#[test]
fn deposit_full_cap_succeeds_in_next_spending_period() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = sac_token(&env);
    let vault = real_vault(&env, &admin, &token);
    let cap: i128 = 100_000_000;
    let period: u64 = 86_400;
    let s = deposit_scope(&env, &owner, &vault, &token, cap, period, now + 3 * period);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (owner, signer, s, None::<Address>, None::<BytesN<32>>),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    // (3 * period) / period + 1 = 4 spending windows.
    assert_eq!(token_client.allowance(&agent, &vault), cap * 4);

    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &(cap * 2));

    let shares1 = enforce_and_deposit(&env, &agent, &vault, cap).expect("period 1 deposit");
    assert!(shares1 > 0);
    assert_eq!(token_client.balance(&agent), cap);
    assert_eq!(token_client.allowance(&agent, &vault), cap * 3);

    env.ledger().set_timestamp(now + period);
    let shares2 = enforce_and_deposit(&env, &agent, &vault, cap).expect("period 2 deposit");
    assert!(shares2 > 0);
    assert_eq!(token_client.balance(&agent), 0);
    assert_eq!(token_client.balance(&vault), cap * 2);
    assert_eq!(token_client.allowance(&agent, &vault), cap * 2);
    assert_eq!(
        AgentAccountClient::new(&env, &agent)
            .scope_of()
            .spent_in_period,
        cap
    );
}

#[test]
fn same_period_over_cap_still_rejected_with_real_token() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = sac_token(&env);
    let vault = real_vault(&env, &admin, &token);
    let cap: i128 = 100_000_000;
    let period: u64 = 86_400;
    let s = deposit_scope(&env, &owner, &vault, &token, cap, period, now + 3 * period);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (owner, signer, s, None::<Address>, None::<BytesN<32>>),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &(cap * 3));

    // A single deposit above cap is rejected before any token moves.
    assert_eq!(
        enforce_and_deposit(&env, &agent, &vault, cap + 1),
        Err(AccountError::CapExceeded)
    );
    assert_eq!(token_client.balance(&vault), 0);
    assert_eq!(token_client.balance(&agent), cap * 3);

    // A real deposit of 60m succeeds, then another 60m in the same period exceeds cap.
    assert!(enforce_and_deposit(&env, &agent, &vault, 60_000_000).is_ok());
    let allowance_before = token_client.allowance(&agent, &vault);
    assert_eq!(
        enforce_and_deposit(&env, &agent, &vault, 60_000_000),
        Err(AccountError::CapExceeded)
    );
    assert_eq!(token_client.balance(&vault), 60_000_000);
    assert_eq!(token_client.allowance(&agent, &vault), allowance_before);
}

#[test]
fn seven_day_scope_uses_full_cap_every_day_until_expiry() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    let period: u64 = 86_400;
    let expiry = now + 7 * period;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = sac_token(&env);
    let vault = real_vault(&env, &admin, &token);
    let cap: i128 = 100_000_000;
    let s = deposit_scope(&env, &owner, &vault, &token, cap, period, expiry);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (owner, signer, s, None::<Address>, None::<BytesN<32>>),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    // 7 days / 1 day + 1 = 8 windows.
    assert_eq!(token_client.allowance(&agent, &vault), cap * 8);
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &(cap * 7));

    for day in 0..7u64 {
        env.ledger().set_timestamp(now + day * period);
        enforce_and_deposit(&env, &agent, &vault, cap).expect("full cap per day");
    }
    assert_eq!(token_client.balance(&vault), cap * 7);
    assert_eq!(token_client.balance(&agent), 0);
    assert_eq!(token_client.allowance(&agent, &vault), cap);

    // At expiry the scope refuses even though one window of allowance remains.
    env.ledger().set_timestamp(expiry);
    let ctx = deposit_ctx(&env, &vault, &agent, 1);
    let res = env.as_contract(&agent, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::Expired));
    assert_eq!(token_client.allowance(&agent, &vault), cap);
}

#[test]
fn short_scope_before_first_period_gets_one_window_and_deposits() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = sac_token(&env);
    let vault = real_vault(&env, &admin, &token);
    let cap: i128 = 100_000_000;
    let s = deposit_scope(&env, &owner, &vault, &token, cap, 86_400, now + 3_600);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (owner, signer, s, None::<Address>, None::<BytesN<32>>),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    // Shorter than one period: 3600 / 86400 + 1 = 1 window.
    assert_eq!(token_client.allowance(&agent, &vault), cap);
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &cap);
    assert!(enforce_and_deposit(&env, &agent, &vault, cap).is_ok());
    assert_eq!(token_client.balance(&agent), 0);
    assert_eq!(token_client.balance(&vault), cap);
    assert_eq!(token_client.allowance(&agent, &vault), 0);
}

#[test]
fn very_long_scope_saturates_without_overflow_and_deposits() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = sac_token(&env);
    let vault = real_vault(&env, &admin, &token);
    let cap: i128 = 1_000_000_000;
    let expected_windows = i128::from(u64::MAX - now) + 1;
    let s = deposit_scope(&env, &owner, &vault, &token, cap, 1, u64::MAX);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    assert_eq!(
        token_client.allowance(&agent, &vault),
        cap * expected_windows
    );

    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &cap);
    assert!(enforce_and_deposit(&env, &agent, &vault, cap).is_ok());
    assert_eq!(token_client.balance(&vault), cap);
    assert_eq!(
        token_client.allowance(&agent, &vault),
        cap * (expected_windows - 1)
    );

    // A cap that overflows when multiplied still saturates at i128::MAX.
    let max_scope = deposit_scope(&env, &owner, &vault, &token, i128::MAX, 1, u64::MAX);
    let signer2 = BytesN::from_array(&env, &[8u8; 32]);
    let max_agent = env.register(
        AgentAccount,
        (
            owner,
            signer2,
            max_scope,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    assert_eq!(token_client.allowance(&max_agent, &vault), i128::MAX);
}

#[test]
fn zero_period_scope_keeps_cap_without_division_by_zero_and_deposits() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = sac_token(&env);
    let vault = real_vault(&env, &admin, &token);
    let cap: i128 = 100_000_000;
    let s = deposit_scope(&env, &owner, &vault, &token, cap, 0, now + 10_000);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (owner, signer, s, None::<Address>, None::<BytesN<32>>),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    assert_eq!(token_client.allowance(&agent, &vault), cap);
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &cap);
    assert!(enforce_and_deposit(&env, &agent, &vault, cap).is_ok());
    assert_eq!(token_client.balance(&vault), cap);
    assert_eq!(token_client.allowance(&agent, &vault), 0);
}

#[test]
fn bridge_agent_constructor_allowance_stays_cap_and_transfer_from_works() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let token = sac_token(&env);
    let messenger = Address::generate(&env);
    let recipient = Address::generate(&env);
    let cap: i128 = 100_000_000;
    let mut s = deposit_scope(
        &env,
        &owner,
        &messenger,
        &token,
        cap,
        86_400,
        now + 7 * 86_400,
    );
    s.kind = 1;
    s.destination_domain = 6;
    s.mint_recipient = BytesN::from_array(&env, &[9u8; 32]);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (owner, signer, s, None::<Address>, None::<BytesN<32>>),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    // Bridge agents are spent once: one cap, not one per period.
    assert_eq!(token_client.allowance(&agent, &messenger), cap);

    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &cap);
    token_client.transfer_from(&messenger, &agent, &recipient, &cap);
    assert_eq!(token_client.balance(&recipient), cap);
    assert_eq!(token_client.allowance(&agent, &messenger), 0);
}

#[test]
fn revoke_after_partial_deposit_clears_lifetime_allowance() {
    let env = Env::default();
    env.mock_all_auths();
    let now: u64 = 1_000;
    env.ledger().set_timestamp(now);
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = sac_token(&env);
    let vault = real_vault(&env, &admin, &token);
    let cap: i128 = 100_000_000;
    let period: u64 = 86_400;
    let s = deposit_scope(&env, &owner, &vault, &token, cap, period, now + 3 * period);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let agent = env.register(
        AgentAccount,
        (owner, signer, s, None::<Address>, None::<BytesN<32>>),
    );
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &(cap * 2));
    assert!(enforce_and_deposit(&env, &agent, &vault, 40_000_000).is_ok());
    assert_eq!(token_client.allowance(&agent, &vault), cap * 4 - 40_000_000);

    AgentAccountClient::new(&env, &agent).revoke();
    assert_eq!(token_client.allowance(&agent, &vault), 0);
    assert!(AgentAccountClient::new(&env, &agent).scope_of().revoked);
    assert_eq!(
        enforce_and_deposit(&env, &agent, &vault, 1),
        Err(AccountError::Revoked)
    );
    assert_eq!(token_client.balance(&vault), 40_000_000);
}

// --- Task 3: owner_withdraw exit sweep ---
#[test]
fn owner_withdraw_sweeps_principal_back_to_owner() {
    // Arrange: token + vault + agent (constructor pre-approves the vault).
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token = sac.address();
    let token_admin = soroban_sdk::token::StellarAssetClient::new(&env, &token);
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    let vault = env.register(
        autofarm_vault::AutofarmVault,
        (
            admin.clone(),
            token.clone(),
            soroban_sdk::String::from_str(&env, "Vault"),
            soroban_sdk::String::from_str(&env, "vfVLT"),
        ),
    );
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let cap: i128 = 100_000_000;
    let s = AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: cap,
        period_duration: 3600,
        spent_in_period: 0,
        period_start: 0,
        expiry: env.ledger().timestamp() + 3600,
        revoked: false,
        per_execution_max: cap, // unrestricted relative to cap_per_period — not under test here
    };
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    // Fund the agent and deposit (mock_all_auths stands in for the session-key path here;
    // the real session-key auth tree is Phase 2). Shares mint to the agent — this is the
    // vault's first-ever deposit, so DEAD_SHARES is carved out and locked in the vault itself.
    token_admin.mint(&agent, &60_000_000);
    crate::vault_client::VaultClient::new(&env, &vault).deposit(&agent, &50_000_000);
    assert_eq!(
        crate::vault_client::VaultClient::new(&env, &vault).balance(&agent),
        50_000_000 - VAULT_DEAD_SHARES
    );

    // Act: owner sweeps everything back.
    let swept = AgentAccountClient::new(&env, &agent).owner_withdraw(&owner);

    // Assert: agent emptied, owner holds principal (50m redeemed at par minus the
    // DEAD_SHARES dust permanently locked in the vault, + 10m never deposited). Exit is
    // redeem-only now (no dividend claim) — nothing else contributes to the swept total.
    assert_eq!(
        crate::vault_client::VaultClient::new(&env, &vault).balance(&agent),
        0
    );
    assert_eq!(token_client.balance(&agent), 0);
    assert_eq!(token_client.balance(&owner), 60_000_000 - VAULT_DEAD_SHARES);
    assert_eq!(swept, 60_000_000 - VAULT_DEAD_SHARES);
}

#[test]
fn owner_withdraw_rejects_non_owner() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let stranger = Address::generate(&env);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token = sac.address();
    let vault = Address::generate(&env);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let s = AgentScope {
        owner: owner.clone(),
        target: vault,
        token,
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: 1,
        period_duration: 3600,
        spent_in_period: 0,
        period_start: 0,
        expiry: env.ledger().timestamp() + 3600,
        revoked: false,
        per_execution_max: 1,
    };
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    // Only the stranger authorizes — owner.require_auth() must fail.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &stranger,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &agent,
            fn_name: "owner_withdraw",
            args: (stranger.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = AgentAccountClient::new(&env, &agent).try_owner_withdraw(&stranger);
    assert!(res.is_err());
}

// --- Task 4: the session-key (__check_auth) path stays deposit-only after Tasks 2/3 ---
#[test]
fn session_key_path_still_rejects_non_deposit_contexts() {
    let env = Env::default();
    let token = sac_token(&env);
    let vault = Address::generate(&env);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let s = AgentScope {
        owner: Address::generate(&env),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: 1_000,
        period_duration: 3600,
        spent_in_period: 0,
        period_start: 0,
        expiry: env.ledger().timestamp() + 3600,
        revoked: false,
        per_execution_max: 1_000,
    };
    let agent = env.register(
        AgentAccount,
        (
            Address::generate(&env),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    // An `approve@token` context must be rejected by the deposit-only enforcer — the session
    // key never gained approve power (the self-approve / withdraw use invoker / owner auth).
    let approve_ctx = Context::Contract(ContractContext {
        contract: token,
        fn_name: symbol_short!("approve"),
        args: (1i128,).into_val(&env),
    });
    let res = env.as_contract(&agent, || {
        AgentAccount::enforce_scope_for_test(env.clone(), Vec::from_array(&env, [approve_ctx]))
    });
    assert!(res.is_err()); // rejected — only deposit@vault is allowed for the session key
}

#[test]
fn test_set_and_get_exit_signer_owner_only() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[7u8; 32]);
    let exit_pubkey = BytesN::from_array(&env, &[8u8; 32]);
    let s = scope(&env, &owner, &vault, &token);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let client = AgentAccountClient::new(&env, &id);

    // Initial check: exit_signer is not set.
    assert!(client.try_exit_signer().is_err());

    // Call set_exit_signer with owner auth.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &owner,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &id,
            fn_name: "set_exit_signer",
            args: (exit_pubkey.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.set_exit_signer(&exit_pubkey);
    assert_eq!(client.exit_signer(), exit_pubkey);

    // Call set_exit_signer as non-owner (stranger) should fail.
    let stranger = Address::generate(&env);
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &stranger,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &id,
            fn_name: "set_exit_signer",
            args: (exit_pubkey.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_set_exit_signer(&exit_pubkey).is_err());
}

fn redeem_ctx(env: &Env, vault: &Address, agent: &Address, shares: i128) -> Vec<Context> {
    let args: Vec<Val> = (agent.clone(), shares).into_val(env);
    Vec::from_array(
        env,
        [Context::Contract(ContractContext {
            contract: vault.clone(),
            fn_name: soroban_sdk::Symbol::new(env, "redeem"),
            args,
        })],
    )
}

fn transfer_ctx(
    env: &Env,
    token: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
) -> Vec<Context> {
    let args: Vec<Val> = (from.clone(), to.clone(), amount).into_val(env);
    Vec::from_array(
        env,
        [Context::Contract(ContractContext {
            contract: token.clone(),
            fn_name: soroban_sdk::Symbol::new(env, "transfer"),
            args,
        })],
    )
}

#[test]
fn test_exit_scope_enforcement() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = scope(&env, &owner, &vault, &token);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    // 1. Valid redeem context (vault.redeem(agent_account, shares)) should pass.
    let ctx1 = redeem_ctx(&env, &vault, &id, 100);
    let res1 = env.as_contract(&id, || {
        AgentAccount::enforce_exit_scope_for_test(env.clone(), ctx1)
    });
    assert!(res1.is_ok());

    // 2. Valid transfer context (token.transfer(agent_account, owner, amount)) should pass.
    let ctx2 = transfer_ctx(&env, &token, &id, &owner, 100);
    let res2 = env.as_contract(&id, || {
        AgentAccount::enforce_exit_scope_for_test(env.clone(), ctx2)
    });
    assert!(res2.is_ok());

    // 3. Redeem context with wrong from (not agent account itself) should reject.
    let ctx3 = redeem_ctx(&env, &vault, &Address::generate(&env), 100);
    let res3 = env.as_contract(&id, || {
        AgentAccount::enforce_exit_scope_for_test(env.clone(), ctx3)
    });
    assert_eq!(res3, Err(AccountError::NotOwner));

    // 4. Transfer context with wrong to (not owner) should reject.
    let stranger = Address::generate(&env);
    let ctx4 = transfer_ctx(&env, &token, &id, &stranger, 100);
    let res4 = env.as_contract(&id, || {
        AgentAccount::enforce_exit_scope_for_test(env.clone(), ctx4)
    });
    assert_eq!(res4, Err(AccountError::NotOwner));

    // 5. Context with wrong contract (not vault or token) should reject.
    let wrong_contract = Address::generate(&env);
    let ctx5 = redeem_ctx(&env, &wrong_contract, &id, 100);
    let res5 = env.as_contract(&id, || {
        AgentAccount::enforce_exit_scope_for_test(env.clone(), ctx5)
    });
    assert_eq!(res5, Err(AccountError::VaultMismatch));

    // 6. Context with wrong fn_name on vault (e.g. deposit instead of redeem) should reject.
    let deposit_args: Vec<Val> = (id.clone(), 100i128).into_val(&env);
    let ctx6 = Vec::from_array(
        &env,
        [Context::Contract(ContractContext {
            contract: vault.clone(),
            fn_name: soroban_sdk::Symbol::new(&env, "deposit"),
            args: deposit_args,
        })],
    );
    let res6 = env.as_contract(&id, || {
        AgentAccount::enforce_exit_scope_for_test(env.clone(), ctx6)
    });
    assert_eq!(res6, Err(AccountError::FnNotAllowed));
}

// --- owner revoke kill switch (security hardening Task 3) ---

#[test]
fn owner_revoke_flips_scope_clears_allowance_blocks_sessions_and_is_idempotent() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = sac.address();
    let vault = Address::generate(&env);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let cap: i128 = 100_000_000;
    let s = AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: cap,
        period_duration: 3600,
        spent_in_period: 0,
        period_start: 0,
        expiry: env.ledger().timestamp() + 3600,
        revoked: false,
        per_execution_max: cap, // unrestricted relative to cap_per_period — not under test here
    };
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let client = AgentAccountClient::new(&env, &agent);
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    // Constructor self-approved the vault for every spending window in the 3600s / 3600s scope.
    assert_eq!(token_client.allowance(&agent, &vault), cap * 2);

    client.revoke();

    // Exactly one agent_revoked event from the agent itself (asserted first —
    // SDK 26 events().all() only holds the LAST invocation's events; the SAC's
    // own approve event lives on the token contract, filtered out here).
    assert_eq!(
        env.events().all().filter_by_contract(&agent).events().len(),
        1
    );
    // Scope flipped, allowance dead.
    assert!(client.scope_of().revoked);
    assert_eq!(token_client.allowance(&agent, &vault), 0);

    // The session-key deposit path fails closed from now on.
    let ctx = deposit_ctx(&env, &vault, &agent, 10);
    let res = env.as_contract(&agent, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::Revoked));

    // Idempotent: a second revoke succeeds and changes nothing.
    client.revoke();
    assert!(client.scope_of().revoked);
    assert_eq!(token_client.allowance(&agent, &vault), 0);
}

#[test]
fn stranger_cannot_revoke() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[7u8; 32]);
    let s = scope(&env, &owner, &vault, &token);
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let client = AgentAccountClient::new(&env, &agent);

    // Only the stranger authorizes — owner.require_auth() must fail and the scope stays live.
    let stranger = Address::generate(&env);
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &stranger,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &agent,
            fn_name: "revoke",
            args: soroban_sdk::vec![&env],
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_revoke().is_err());
    assert!(!client.scope_of().revoked);
}

#[test]
fn owner_withdraw_clears_vault_allowance() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token = sac.address();
    let token_admin = soroban_sdk::token::StellarAssetClient::new(&env, &token);
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    let vault = env.register(
        autofarm_vault::AutofarmVault,
        (
            admin.clone(),
            token.clone(),
            soroban_sdk::String::from_str(&env, "Vault"),
            soroban_sdk::String::from_str(&env, "vfVLT"),
        ),
    );
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let cap: i128 = 100_000_000;
    let s = AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: cap,
        period_duration: 3600,
        spent_in_period: 0,
        period_start: 0,
        expiry: env.ledger().timestamp() + 3600,
        revoked: false,
        per_execution_max: cap, // unrestricted relative to cap_per_period — not under test here
    };
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    token_admin.mint(&agent, &60_000_000);
    crate::vault_client::VaultClient::new(&env, &vault).deposit(&agent, &50_000_000);
    // Constructor granted 2 windows (expiry now+3600, period 3600) = 200m; the 50m deposit
    // consumed part of it, leaving 150m standing.
    assert_eq!(token_client.allowance(&agent, &vault), cap * 2 - 50_000_000);

    let client = AgentAccountClient::new(&env, &agent);
    client.owner_withdraw(&owner);

    // Exit also kills the standing vault allowance — nothing left to pull from a dead agent.
    assert_eq!(token_client.allowance(&agent, &vault), 0);
    // Exit is terminal: scope is revoked, so the session key can no longer authorize a
    // funding pull into the swept-empty agent (enforce gates on this flag).
    assert!(client.scope_of().revoked);
    let ctx = deposit_ctx(&env, &vault, &agent, 10);
    let res = env.as_contract(&agent, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::Revoked));
}

// --- one-popup grant: the session key may fund itself via the DEPLOYING router only ---

// Build a `pull(agent, amount)` auth context on `router`.
fn pull_ctx(env: &Env, router: &Address, agent: &Address, amount: i128) -> Vec<Context> {
    let args: Vec<Val> = (agent.clone(), amount).into_val(env);
    Vec::from_array(
        env,
        [Context::Contract(ContractContext {
            contract: router.clone(),
            fn_name: symbol_short!("pull"),
            args,
        })],
    )
}

fn pull_v3_ctx(env: &Env, router: &Address, agent: &Address, amount: i128) -> Vec<Context> {
    let permission_id = BytesN::from_array(env, &[0x31; 32]);
    let execution_id = BytesN::from_array(env, &[0x32; 32]);
    let args: Vec<Val> = (permission_id, execution_id, agent.clone(), amount).into_val(env);
    Vec::from_array(
        env,
        [Context::Contract(ContractContext {
            contract: router.clone(),
            fn_name: symbol_short!("pull_v3"),
            args,
        })],
    )
}

#[test]
fn session_key_accepts_pull_on_deploying_router_without_spending_cap() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let router = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            scope(&env, &owner, &vault, &token),
            Some(router.clone()),
            None::<BytesN<32>>,
        ),
    );
    // Constructor stored the deploying router.
    assert_eq!(
        AgentAccountClient::new(&env, &id).router(),
        Some(router.clone())
    );

    // pull@router is accepted for the session key…
    let ctx = pull_ctx(&env, &router, &id, 500_000_000);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert!(res.is_ok());

    // …and did NOT count toward spent_in_period: a FULL-cap deposit still fits after it
    // (cap accounting stays deposit-only; funding is bounded by the token allowance).
    let dep = deposit_ctx(&env, &vault, &id, 1_000_000_000);
    let res2 = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), dep)
    });
    assert!(res2.is_ok());
}

#[test]
fn session_key_accepts_pull_v3_on_deploying_router_without_spending_cap() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let router = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            scope(&env, &owner, &vault, &token),
            Some(router.clone()),
            None::<BytesN<32>>,
        ),
    );

    let ctx = pull_v3_ctx(&env, &router, &id, 500_000_000);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert!(res.is_ok());

    let dep = deposit_ctx(&env, &vault, &id, 1_000_000_000);
    let res2 = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), dep)
    });
    assert!(res2.is_ok());
}

#[test]
fn session_key_rejects_pull_when_router_not_set() {
    // Legacy direct deploy (router = None): a pull context is just a foreign contract.
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let router = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            scope(&env, &owner, &vault, &token),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let ctx = pull_ctx(&env, &router, &id, 1_000_000);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::VaultMismatch));
}

#[test]
fn session_key_rejects_pull_on_other_contract() {
    // Router IS set, but the pull targets some OTHER contract — refused.
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let router = Address::generate(&env);
    let other = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            scope(&env, &owner, &vault, &token),
            Some(router),
            None::<BytesN<32>>,
        ),
    );
    let ctx = pull_ctx(&env, &other, &id, 1_000_000);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::VaultMismatch));
}

#[test]
fn session_key_rejects_non_pull_fn_on_router() {
    // Router IS set; any fn other than `pull` on it stays forbidden.
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let router = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey,
            scope(&env, &owner, &vault, &token),
            Some(router.clone()),
            None::<BytesN<32>>,
        ),
    );
    let args: Vec<Val> = (id.clone(), 1_000_000i128).into_val(&env);
    let ctx = Vec::from_array(
        &env,
        [Context::Contract(ContractContext {
            contract: router,
            fn_name: symbol_short!("transfer"),
            args,
        })],
    );
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::FnNotAllowed));
}

#[test]
fn session_key_pull_still_gated_by_revoked_and_expiry() {
    // Revoked scope: pull@router refused before any context matching.
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let router = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let mut s = scope(&env, &owner, &vault, &token);
    s.revoked = true;
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            pubkey.clone(),
            s,
            Some(router.clone()),
            None::<BytesN<32>>,
        ),
    );
    let ctx = pull_ctx(&env, &router, &id, 1_000_000);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::Revoked));

    // Expired scope: same refusal.
    let env2 = Env::default();
    env2.ledger().set_timestamp(5_000_000_000); // past the far-future expiry
    let owner2 = Address::generate(&env2);
    let vault2 = Address::generate(&env2);
    let token2 = sac_token(&env2);
    let router2 = Address::generate(&env2);
    let pubkey2 = BytesN::from_array(&env2, &[1u8; 32]);
    let id2 = env2.register(
        AgentAccount,
        (
            owner2.clone(),
            pubkey2,
            scope(&env2, &owner2, &vault2, &token2),
            Some(router2.clone()),
            None::<BytesN<32>>,
        ),
    );
    let ctx2 = pull_ctx(&env2, &router2, &id2, 1_000_000);
    let res2 = env2.as_contract(&id2, || {
        AgentAccount::enforce_scope_for_test(env2.clone(), ctx2)
    });
    assert_eq!(res2, Err(AccountError::Expired));
}

// --- Task 1 (v3): owner_withdraw on a Bridge-kind scope skips the vault redeem ---

#[test]
fn test_owner_withdraw_bridge_skips_redeem_and_sweeps() {
    // scope kind=1, target = a dummy address that is NOT a vault (stand-in for
    // TokenMessengerMinter), token = a real SAC. Mint token to the agent, call
    // owner_withdraw(to=owner) → balance moves to owner. No redeem call happens
    // (would panic if `target` were treated as a vault).
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let token = sac_token(&env);
    let messenger = Address::generate(&env);
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let mut s = scope(&env, &owner, &messenger, &token);
    s.kind = 1;
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&id, &500i128);
    let client = AgentAccountClient::new(&env, &id);
    assert_eq!(client.owner_withdraw(&owner), 500i128);
    assert_eq!(
        soroban_sdk::token::TokenClient::new(&env, &token).balance(&owner),
        500i128
    );
}

// --- Task 2 (v3): enforce() bridge branch (kind=1, session-key deposit_for_burn) ---

// A kind=1 (Bridge) scope on top of the kind=0 `scope()` base: destination_domain and
// mint_recipient are only meaningful for Bridge, so they get real (nonzero) values here.
fn bridge_scope(env: &Env, owner: &Address, messenger: &Address, token: &Address) -> AgentScope {
    let mut s = scope(env, owner, messenger, token);
    s.kind = 1;
    s.destination_domain = 6;
    s.mint_recipient = BytesN::from_array(env, &[7u8; 32]);
    s
}

// Build a `deposit_for_burn` auth context on `scope.target`, arg order:
// (from, amount, destination_domain, mint_recipient, burn_token, destination_caller,
//  max_fee, min_finality_threshold) — pinned to the live burn signature. `agent` fills
// `from`; the last three (dest_caller/max_fee/min_finality) are always the pinned values
// (zero/zero/2000) here — tests that need those wrong build the Context by hand.
fn burn_ctx(env: &Env, agent: &Address, scope: &AgentScope, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: scope.target.clone(),
        fn_name: soroban_sdk::Symbol::new(env, "deposit_for_burn"),
        args: soroban_sdk::vec![
            env,
            agent.into_val(env),
            amount.into_val(env),
            scope.destination_domain.into_val(env),
            scope.mint_recipient.into_val(env),
            scope.token.into_val(env),
            BytesN::<32>::from_array(env, &[0u8; 32]).into_val(env),
            0i128.into_val(env),
            2000u32.into_val(env),
        ],
    })
}

#[test]
fn bridge_allows_valid_burn_and_counts_cap() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    let ctx = burn_ctx(&env, &id, &s, 500_000_000); // half of the 1,000,000,000 cap
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert!(res.is_ok());
    assert_eq!(
        AgentAccountClient::new(&env, &id)
            .scope_of()
            .spent_in_period,
        500_000_000
    );
}

#[test]
fn bridge_rejects_wrong_mint_recipient() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    let mut wrong = s;
    wrong.mint_recipient = BytesN::from_array(&env, &[9u8; 32]);
    let ctx = burn_ctx(&env, &id, &wrong, 100);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::BridgeArgMismatch));
}

#[test]
fn bridge_rejects_wrong_domain() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    let mut wrong = s;
    wrong.destination_domain = 99;
    let ctx = burn_ctx(&env, &id, &wrong, 100);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::BridgeArgMismatch));
}

#[test]
fn bridge_rejects_wrong_token() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    let mut wrong = s;
    wrong.token = Address::generate(&env);
    let ctx = burn_ctx(&env, &id, &wrong, 100);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::BridgeArgMismatch));
}

#[test]
fn bridge_rejects_nonzero_dest_caller() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    // burn_ctx always pins dest_caller to zero — build the context by hand to set it
    // to something nonzero.
    let ctx = Context::Contract(ContractContext {
        contract: s.target.clone(),
        fn_name: soroban_sdk::Symbol::new(&env, "deposit_for_burn"),
        args: soroban_sdk::vec![
            &env,
            id.into_val(&env),
            100i128.into_val(&env),
            s.destination_domain.into_val(&env),
            s.mint_recipient.into_val(&env),
            s.token.into_val(&env),
            BytesN::<32>::from_array(&env, &[1u8; 32]).into_val(&env), // nonzero dest_caller
            0i128.into_val(&env),
            2000u32.into_val(&env),
        ],
    });
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::BridgeArgMismatch));
}

#[test]
fn bridge_rejects_nonzero_max_fee_or_fast_finality() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let zero = BytesN::<32>::from_array(&env, &[0u8; 32]);

    // Nonzero max_fee (args[6]) — the burn must be free, per the pinned convention.
    let ctx_fee = Context::Contract(ContractContext {
        contract: s.target.clone(),
        fn_name: soroban_sdk::Symbol::new(&env, "deposit_for_burn"),
        args: soroban_sdk::vec![
            &env,
            id.into_val(&env),
            100i128.into_val(&env),
            s.destination_domain.into_val(&env),
            s.mint_recipient.into_val(&env),
            s.token.into_val(&env),
            zero.clone().into_val(&env),
            1i128.into_val(&env), // nonzero max_fee
            2000u32.into_val(&env),
        ],
    });
    assert_eq!(
        env.as_contract(&id, || AgentAccount::enforce_scope_for_test(
            env.clone(),
            soroban_sdk::vec![&env, ctx_fee]
        )),
        Err(AccountError::BridgeArgMismatch)
    );

    // Fast (non-standard) finality threshold (args[7]) — only the pinned 2000 is allowed.
    let ctx_finality = Context::Contract(ContractContext {
        contract: s.target.clone(),
        fn_name: soroban_sdk::Symbol::new(&env, "deposit_for_burn"),
        args: soroban_sdk::vec![
            &env,
            id.into_val(&env),
            100i128.into_val(&env),
            s.destination_domain.into_val(&env),
            s.mint_recipient.into_val(&env),
            s.token.into_val(&env),
            zero.into_val(&env),
            0i128.into_val(&env),
            1000u32.into_val(&env), // fast finality, not the pinned 2000
        ],
    });
    assert_eq!(
        env.as_contract(&id, || AgentAccount::enforce_scope_for_test(
            env.clone(),
            soroban_sdk::vec![&env, ctx_finality]
        )),
        Err(AccountError::BridgeArgMismatch)
    );
}

#[test]
fn bridge_rejects_from_not_self() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    // args[0] (`from`) is some other address, not the agent contract itself.
    let ctx = burn_ctx(&env, &Address::generate(&env), &s, 100);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::BridgeArgMismatch));
}

#[test]
fn bridge_cap_exceeded() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    let ctx = burn_ctx(&env, &id, &s, 2_000_000_000); // > 1,000,000,000 cap
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::CapExceeded));
}

#[test]
fn bridge_rejects_vault_deposit_context() {
    // A kind=1 (Bridge) scope must not accept the kind=0 `deposit` function, even
    // though the contract address (`target`) matches.
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = bridge_scope(&env, &owner, &messenger, &token);
    let id = env.register(
        AgentAccount,
        (owner, pubkey, s, None::<Address>, None::<BytesN<32>>),
    );

    let ctx = deposit_ctx(&env, &messenger, &id, 100);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::FnNotAllowed));
}

#[test]
fn deposit_kind_rejects_burn_context() {
    // A kind=0 (Deposit) scope must not accept `deposit_for_burn`, even though the
    // contract address (`target`) matches.
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let s = scope(&env, &owner, &vault, &token); // kind=0
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    let ctx = burn_ctx(&env, &id, &s, 100);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::FnNotAllowed));
}

// --- Task 1 review gap: enforce_exit's redeem branch is gated on scope.kind == 0 ---

#[test]
fn exit_signer_redeem_context_on_bridge_kind_is_rejected() {
    // A kind=1 (Bridge) scope has no vault to redeem from. enforce_exit only special-cases
    // redeem for kind==0; here contract == scope.target but kind != 0, so the redeem branch
    // doesn't match, contract != scope.token either, and it falls through to the final
    // catch-all: VaultMismatch (current logic — not a dedicated bridge error).
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let mut s = scope(&env, &owner, &messenger, &token);
    s.kind = 1;
    let id = env.register(
        AgentAccount,
        (owner, pubkey, s, None::<Address>, None::<BytesN<32>>),
    );

    let ctx = redeem_ctx(&env, &messenger, &id, 100);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_exit_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::VaultMismatch));
}

// --- Task 4 (v4): owner_withdraw rejects a foreign `to` BEFORE any mutation ---

#[test]
fn owner_withdraw_rejects_foreign_recipient_leaves_state_unchanged() {
    // An otherwise fully owner-authorized owner_withdraw (mock_all_auths stands in for the
    // owner's real signature) naming a foreign `to` must be rejected before the revoked flip,
    // the vault redeem, the token sweep, or the allowance clear — shares, balance, revoked
    // state, and allowance must all be observably unchanged afterward.
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let foreign = Address::generate(&env);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token = sac.address();
    let token_admin = soroban_sdk::token::StellarAssetClient::new(&env, &token);
    let token_client = soroban_sdk::token::TokenClient::new(&env, &token);
    let vault = env.register(
        autofarm_vault::AutofarmVault,
        (
            admin.clone(),
            token.clone(),
            soroban_sdk::String::from_str(&env, "Vault"),
            soroban_sdk::String::from_str(&env, "vfVLT"),
        ),
    );
    let signer = BytesN::from_array(&env, &[7u8; 32]);
    let cap: i128 = 100_000_000;
    let s = AgentScope {
        owner: owner.clone(),
        target: vault.clone(),
        token: token.clone(),
        kind: 0,
        mint_recipient: BytesN::from_array(&env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: cap,
        period_duration: 3600,
        spent_in_period: 0,
        period_start: 0,
        expiry: env.ledger().timestamp() + 3600,
        revoked: false,
        per_execution_max: cap,
    };
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    token_admin.mint(&agent, &60_000_000);
    crate::vault_client::VaultClient::new(&env, &vault).deposit(&agent, &50_000_000);

    let shares_before = crate::vault_client::VaultClient::new(&env, &vault).balance(&agent);
    let balance_before = token_client.balance(&agent);
    let allowance_before = token_client.allowance(&agent, &vault);
    // Fixture sanity: every value under test starts strictly inside its bounds (non-zero), so a
    // mutation the test is meant to catch actually moves an observed value.
    assert!(shares_before > 0);
    assert!(balance_before > 0);
    assert!(allowance_before > 0);

    let client = AgentAccountClient::new(&env, &agent);
    let res = client.try_owner_withdraw(&foreign);
    assert!(res.is_err());

    assert_eq!(
        crate::vault_client::VaultClient::new(&env, &vault).balance(&agent),
        shares_before
    );
    assert_eq!(token_client.balance(&agent), balance_before);
    assert_eq!(token_client.allowance(&agent, &vault), allowance_before);
    assert!(!client.scope_of().revoked);
}

// --- Task 4 (v4): per_execution_max — a single execution above it is rejected even when the
// rolling cumulative cap_per_period still has headroom ---

#[test]
fn deposit_rejects_single_execution_above_per_execution_max_within_cumulative_cap() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let mut s = scope(&env, &owner, &vault, &token);
    s.cap_per_period = 1_000_000_000; // cumulative cap stays generous
    s.per_execution_max = 400_000_000; // strictly tighter than the cumulative cap
    let id = env.register(
        AgentAccount,
        (owner, pubkey, s, None::<Address>, None::<BytesN<32>>),
    );

    // 500,000,000 is comfortably under the 1,000,000,000 cumulative cap (first spend of a fresh
    // period) but strictly above the 400,000,000 per-execution cap.
    let ctx = deposit_ctx(&env, &vault, &id, 500_000_000);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert_eq!(res, Err(AccountError::PerExecutionMaxExceeded));
    // Rejected before any mutation: spent_in_period stays at 0.
    assert_eq!(
        AgentAccountClient::new(&env, &id)
            .scope_of()
            .spent_in_period,
        0
    );
}

#[test]
fn deposit_allows_execution_at_exactly_per_execution_max() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let mut s = scope(&env, &owner, &vault, &token);
    s.cap_per_period = 1_000_000_000;
    s.per_execution_max = 400_000_000;
    let id = env.register(
        AgentAccount,
        (owner, pubkey, s, None::<Address>, None::<BytesN<32>>),
    );

    let ctx = deposit_ctx(&env, &vault, &id, 400_000_000); // exactly at the cap
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), ctx)
    });
    assert!(res.is_ok());
}

#[test]
fn bridge_rejects_single_burn_above_per_execution_max_within_cumulative_cap() {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let owner = Address::generate(&env);
    let messenger = Address::generate(&env);
    let token = sac_token(&env);
    let pubkey = BytesN::from_array(&env, &[1u8; 32]);
    let mut s = bridge_scope(&env, &owner, &messenger, &token);
    s.per_execution_max = 400_000_000; // strictly tighter than the 1,000,000,000 cumulative cap
    let id = env.register(
        AgentAccount,
        (
            owner,
            pubkey,
            s.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    let ctx = burn_ctx(&env, &id, &s, 500_000_000);
    let res = env.as_contract(&id, || {
        AgentAccount::enforce_scope_for_test(env.clone(), soroban_sdk::vec![&env, ctx])
    });
    assert_eq!(res, Err(AccountError::PerExecutionMaxExceeded));
}

// --- A28-15a: real 64-byte and 65-byte (tag 0 session / tag 1 exit) __check_auth dispatch ---
const SESSION_PUB: [u8; 32] = [
    147, 87, 48, 143, 210, 92, 190, 203, 142, 36, 203, 9, 76, 23, 89, 172, 97, 194, 141, 84, 69,
    179, 235, 25, 105, 63, 106, 187, 166, 94, 247, 115,
];
const SESSION_SIG: [u8; 64] = [
    159, 107, 56, 174, 225, 89, 78, 55, 96, 109, 55, 35, 145, 220, 30, 66, 9, 204, 29, 170, 152,
    104, 208, 22, 95, 105, 201, 98, 235, 92, 162, 163, 163, 139, 177, 147, 118, 43, 214, 174, 61,
    101, 124, 71, 20, 119, 143, 19, 50, 150, 14, 0, 88, 236, 103, 191, 117, 197, 231, 156, 167,
    155, 63, 11,
];
const EXIT_PUB: [u8; 32] = [
    60, 48, 31, 174, 151, 210, 60, 230, 170, 0, 95, 190, 227, 101, 166, 149, 164, 50, 45, 181, 182,
    86, 108, 237, 11, 109, 218, 145, 168, 30, 20, 4,
];
const EXIT_SIG: [u8; 64] = [
    41, 64, 66, 60, 142, 102, 150, 123, 119, 176, 102, 243, 161, 43, 205, 120, 98, 235, 148, 195,
    101, 242, 35, 217, 22, 250, 203, 5, 127, 72, 214, 158, 36, 223, 60, 97, 149, 134, 210, 236, 60,
    128, 182, 24, 172, 61, 148, 234, 10, 56, 155, 107, 87, 153, 47, 168, 37, 23, 214, 9, 34, 9,
    112, 9,
];

fn dispatch_agent(env: &Env) -> Address {
    let owner = Address::generate(env);
    let vault = Address::generate(env);
    let token = sac_token(env);
    let signer = BytesN::from_array(env, &SESSION_PUB);
    let exit_signer = BytesN::from_array(env, &EXIT_PUB);
    let s = scope(env, &owner, &vault, &token);
    let id = env.register(
        AgentAccount,
        (
            owner.clone(),
            signer,
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let client = AgentAccountClient::new(env, &id);
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    env.mock_auths(&[MockAuth {
        address: &owner,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "set_exit_signer",
            args: (exit_signer.clone(),).into_val(env),
            sub_invokes: &[],
        },
    }]);
    client.set_exit_signer(&exit_signer);
    env.set_auths(&[]);
    id
}

fn check_auth_bytes(
    env: &Env,
    id: &Address,
    bytes: &[u8],
) -> Result<(), Result<AccountError, soroban_sdk::InvokeError>> {
    let payload = BytesN::from_array(env, &[3u8; 32]);
    let signature = soroban_sdk::Bytes::from_slice(env, bytes);
    let contexts: Vec<Context> = Vec::new(env);
    env.try_invoke_contract_check_auth::<AccountError>(
        id,
        &payload,
        signature.into_val(env),
        &contexts,
    )
}

#[test]
fn check_auth_accepts_64_byte_session_signature_and_rejects_exit_key() {
    let env = Env::default();
    let id = dispatch_agent(&env);
    assert_eq!(check_auth_bytes(&env, &id, &SESSION_SIG), Ok(()));
    assert!(check_auth_bytes(&env, &id, &EXIT_SIG).is_err());
}

#[test]
fn check_auth_tag0_and_tag1_route_to_the_correct_ed25519_key() {
    let env = Env::default();
    let id = dispatch_agent(&env);

    let mut tag0_session = [0u8; 65];
    tag0_session[0] = 0;
    tag0_session[1..].copy_from_slice(&SESSION_SIG);
    assert_eq!(check_auth_bytes(&env, &id, &tag0_session), Ok(()));

    let mut tag0_exit = [0u8; 65];
    tag0_exit[0] = 0;
    tag0_exit[1..].copy_from_slice(&EXIT_SIG);
    assert!(check_auth_bytes(&env, &id, &tag0_exit).is_err());

    let mut tag1_exit = [0u8; 65];
    tag1_exit[0] = 1;
    tag1_exit[1..].copy_from_slice(&EXIT_SIG);
    assert_eq!(check_auth_bytes(&env, &id, &tag1_exit), Ok(()));

    let mut tag1_session = [0u8; 65];
    tag1_session[0] = 1;
    tag1_session[1..].copy_from_slice(&SESSION_SIG);
    assert!(check_auth_bytes(&env, &id, &tag1_session).is_err());

    let mut unknown_tag = [0u8; 65];
    unknown_tag[0] = 2;
    unknown_tag[1..].copy_from_slice(&SESSION_SIG);
    assert_eq!(
        check_auth_bytes(&env, &id, &unknown_tag),
        Err(Ok(AccountError::BadSignature))
    );
}

// ───────────────────── v5: constructor exit_signer + real ed25519 enter auth ─────────────────────

use ed25519_dalek::{Signer as _, SigningKey};
use soroban_sdk::xdr::WriteXdr;
use soroban_sdk::{contract, contractimpl, xdr};

#[contract]
struct MockEnterRouter;

#[contractimpl]
impl MockEnterRouter {
    pub fn init(env: Env, vault: Address, direct_transfer: bool) {
        env.storage()
            .instance()
            .set(&soroban_sdk::symbol_short!("vlt"), &vault);
        env.storage()
            .instance()
            .set(&soroban_sdk::symbol_short!("dir"), &direct_transfer);
    }

    /// Mirrors `funding_router::enter` calling `agent.require_auth()` then `vault.deposit`.
    pub fn enter(
        env: Env,
        permission_id: BytesN<32>,
        run_id: BytesN<32>,
        step: u32,
        decision_digest: BytesN<32>,
        agent: Address,
        amount: i128,
    ) {
        // Real auth check on the 6-arg canonical `enter` invocation.
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(permission_id.into_val(&env));
        args.push_back(run_id.into_val(&env));
        args.push_back(step.into_val(&env));
        args.push_back(decision_digest.into_val(&env));
        args.push_back(agent.clone().into_val(&env));
        args.push_back(amount.into_val(&env));
        agent.require_auth_for_args(args);
        let vault: Address = env
            .storage()
            .instance()
            .get(&soroban_sdk::symbol_short!("vlt"))
            .unwrap();
        let direct_transfer: bool = env
            .storage()
            .instance()
            .get(&soroban_sdk::symbol_short!("dir"))
            .unwrap();
        if direct_transfer {
            MockDirectVaultClient::new(&env, &vault).deposit(&agent, &amount);
        } else {
            crate::vault_client::VaultClient::new(&env, &vault).deposit(&agent, &amount);
        }
    }

    pub fn set_playbook(_env: Env, agent: Address) {
        agent.require_auth();
    }
}

#[contract]
struct MockDirectVault;

#[contractimpl]
impl MockDirectVault {
    pub fn deposit(env: Env, from: Address, amount: i128) -> i128 {
        from.require_auth();
        let token: Address = env
            .storage()
            .instance()
            .get(&soroban_sdk::symbol_short!("tok"))
            .unwrap();
        let me = env.current_contract_address();
        soroban_sdk::token::TokenClient::new(&env, &token).transfer(&from, &me, &amount);
        amount
    }

    pub fn init(env: Env, token: Address) {
        env.storage()
            .instance()
            .set(&soroban_sdk::symbol_short!("tok"), &token);
    }

    pub fn redeem(_env: Env, from: Address, shares: i128) -> i128 {
        from.require_auth();
        shares
    }

    pub fn balance(_env: Env, _holder: Address) -> i128 {
        0
    }
}

fn sign_auth_entry(
    env: &Env,
    agent: &Address,
    signing_key: &SigningKey,
    tag: Option<u8>,
    root: soroban_sdk::testutils::MockAuthInvoke<'_>,
) -> xdr::SorobanAuthorizationEntry {
    let mut entry: xdr::SorobanAuthorizationEntry = soroban_sdk::testutils::MockAuth {
        address: agent,
        invoke: &root,
    }
    .into();
    let xdr::SorobanCredentials::Address(creds) = &mut entry.credentials else {
        unreachable!()
    };
    creds.nonce = 42;
    creds.signature_expiration_ledger = 1_000_000;
    let preimage =
        xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
            network_id: xdr::Hash([7u8; 32]),
            invocation: entry.root_invocation.clone(),
            nonce: creds.nonce,
            signature_expiration_ledger: creds.signature_expiration_ledger,
        });
    let payload_bytes = preimage.to_xdr(xdr::Limits::none()).unwrap();
    let hash = env
        .crypto()
        .sha256(&soroban_sdk::Bytes::from_slice(
            env,
            payload_bytes.as_slice(),
        ))
        .to_array();
    let sig = signing_key.sign(&hash).to_bytes();
    let sig_vec = match tag {
        None => sig.to_vec(),
        Some(t) => {
            let mut raw = [0u8; 65];
            raw[0] = t;
            raw[1..].copy_from_slice(&sig);
            raw.to_vec()
        }
    };
    creds.signature = xdr::ScVal::Bytes(xdr::ScBytes(sig_vec.as_slice().try_into().unwrap()));
    entry
}

fn check_auth_real(
    env: &Env,
    agent: &Address,
    signing_key: &SigningKey,
    tag: Option<u8>,
    contexts: &Vec<Context>,
) -> Result<(), Result<AccountError, soroban_sdk::InvokeError>> {
    let payload = BytesN::from_array(env, &[0x55u8; 32]);
    let sig = signing_key.sign(&payload.to_array()).to_bytes();
    let sig_bytes = match tag {
        None => soroban_sdk::Bytes::from_slice(env, &sig),
        Some(t) => {
            let mut raw = [0u8; 65];
            raw[0] = t;
            raw[1..].copy_from_slice(&sig);
            soroban_sdk::Bytes::from_slice(env, &raw)
        }
    };
    env.try_invoke_contract_check_auth::<AccountError>(
        agent,
        &payload,
        sig_bytes.into_val(env),
        contexts,
    )
}

fn enter_ctx(env: &Env, router: &Address, agent: &Address, amount: i128) -> Context {
    let pid = BytesN::from_array(env, &[0x11u8; 32]);
    let rid = BytesN::from_array(env, &[0x22u8; 32]);
    let dig = BytesN::from_array(env, &[0x33u8; 32]);
    Context::Contract(ContractContext {
        contract: router.clone(),
        fn_name: symbol_short!("enter"),
        args: (pid, rid, 1u32, dig, agent.clone(), amount).into_val(env),
    })
}

fn setup_v5(
    env: &Env,
) -> (
    Address,
    Address,
    Address,
    Address,
    Address,
    SigningKey,
    SigningKey,
) {
    env.ledger().set_network_id([7u8; 32]);
    env.ledger().set_timestamp(1_000);
    env.mock_all_auths();
    let owner = Address::generate(env);
    let admin = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let vault = real_vault(env, &admin, &token);
    let router = env.register(MockEnterRouter, ());
    MockEnterRouterClient::new(env, &router).init(&vault, &false);
    let session_sk = SigningKey::from_bytes(&[0xA1u8; 32]);
    let exit_sk = SigningKey::from_bytes(&[0xB2u8; 32]);
    let session_pk = BytesN::from_array(env, &session_sk.verifying_key().to_bytes());
    let exit_pk = BytesN::from_array(env, &exit_sk.verifying_key().to_bytes());
    let mut s = scope(env, &owner, &vault, &token);
    s.per_execution_max = 500_000_000;
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            session_pk,
            s,
            Some(router.clone()),
            Some(exit_pk),
        ),
    );
    (owner, token, vault, router, agent, session_sk, exit_sk)
}

#[test]
fn v5_generation_and_constructor_exit_signer() {
    let env = Env::default();
    let (_owner, _token, _vault, _router, agent, _session_sk, exit_sk) = setup_v5(&env);
    let client = AgentAccountClient::new(&env, &agent);
    assert_eq!(client.version(), 5);
    assert_eq!(
        client.exit_signer(),
        BytesN::from_array(&env, &exit_sk.verifying_key().to_bytes())
    );
}

#[test]
fn v5_single_ed25519_sig_authorizes_enter_plus_deposit_and_charges_once() {
    let env = Env::default();
    let (_owner, token, vault, router, agent, session_sk, _exit_sk) = setup_v5(&env);
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &200_000_000);

    let pid = BytesN::from_array(&env, &[0x11u8; 32]);
    let rid = BytesN::from_array(&env, &[0x22u8; 32]);
    let dig = BytesN::from_array(&env, &[0x33u8; 32]);
    let amount = 100_000_000i128;

    let auth = sign_auth_entry(
        &env,
        &agent,
        &session_sk,
        None,
        soroban_sdk::testutils::MockAuthInvoke {
            contract: &router,
            fn_name: "enter",
            args: (
                pid.clone(),
                rid.clone(),
                1u32,
                dig.clone(),
                agent.clone(),
                amount,
            )
                .into_val(&env),
            sub_invokes: &[soroban_sdk::testutils::MockAuthInvoke {
                contract: &vault,
                fn_name: "deposit",
                args: (agent.clone(), amount).into_val(&env),
                sub_invokes: &[],
            }],
        },
    );
    env.set_auths(&[auth]);
    MockEnterRouterClient::new(&env, &router).enter(&pid, &rid, &1, &dig, &agent, &amount);

    // Charged EXACTLY ONCE (not 2x).
    assert_eq!(
        AgentAccountClient::new(&env, &agent)
            .scope_of()
            .spent_in_period,
        amount
    );
    assert_eq!(
        soroban_sdk::token::TokenClient::new(&env, &token).balance(&vault),
        amount
    );
}

#[test]
fn v5_single_ed25519_sig_authorizes_enter_deposit_and_paired_transfer_once() {
    let env = Env::default();
    env.ledger().set_network_id([7u8; 32]);
    env.ledger().set_timestamp(1_000);
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let token = sac_token(&env);
    let vault = env.register(MockDirectVault, ());
    MockDirectVaultClient::new(&env, &vault).init(&token);
    let router = env.register(MockEnterRouter, ());
    MockEnterRouterClient::new(&env, &router).init(&vault, &true);
    let session_sk = SigningKey::from_bytes(&[0xC3u8; 32]);
    let exit_sk = SigningKey::from_bytes(&[0xD4u8; 32]);
    let session_pk = BytesN::from_array(&env, &session_sk.verifying_key().to_bytes());
    let exit_pk = BytesN::from_array(&env, &exit_sk.verifying_key().to_bytes());
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            session_pk,
            scope(&env, &owner, &vault, &token),
            Some(router.clone()),
            Some(exit_pk),
        ),
    );
    soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&agent, &100_000_000);

    let pid = BytesN::from_array(&env, &[0x11u8; 32]);
    let rid = BytesN::from_array(&env, &[0x22u8; 32]);
    let dig = BytesN::from_array(&env, &[0x33u8; 32]);
    let amount = 50_000_000i128;

    let auth = sign_auth_entry(
        &env,
        &agent,
        &session_sk,
        Some(0),
        soroban_sdk::testutils::MockAuthInvoke {
            contract: &router,
            fn_name: "enter",
            args: (
                pid.clone(),
                rid.clone(),
                1u32,
                dig.clone(),
                agent.clone(),
                amount,
            )
                .into_val(&env),
            sub_invokes: &[soroban_sdk::testutils::MockAuthInvoke {
                contract: &vault,
                fn_name: "deposit",
                args: (agent.clone(), amount).into_val(&env),
                sub_invokes: &[soroban_sdk::testutils::MockAuthInvoke {
                    contract: &token,
                    fn_name: "transfer",
                    args: (agent.clone(), vault.clone(), amount).into_val(&env),
                    sub_invokes: &[],
                }],
            }],
        },
    );
    env.set_auths(&[auth]);
    MockEnterRouterClient::new(&env, &router).init(&vault, &true);
    MockEnterRouterClient::new(&env, &router).enter(&pid, &rid, &1, &dig, &agent, &amount);

    // Charged EXACTLY ONCE across enter + deposit + transfer.
    assert_eq!(
        AgentAccountClient::new(&env, &agent)
            .scope_of()
            .spent_in_period,
        amount
    );
    assert_eq!(
        soroban_sdk::token::TokenClient::new(&env, &token).balance(&vault),
        amount
    );
}

#[test]
fn v5_check_auth_negative_matrix_with_real_ed25519() {
    let env = Env::default();
    let (owner, token, vault, router, agent, session_sk, exit_sk) = setup_v5(&env);
    let spoof_router = Address::generate(&env);
    let stranger = Address::generate(&env);
    let amt = 10_000_000i128;

    // 1. Spoofed router calling enter -> VaultMismatch.
    let ctx = soroban_sdk::vec![
        &env,
        enter_ctx(&env, &spoof_router, &agent, amt),
        deposit_ctx(&env, &vault, &agent, amt).get(0).unwrap(),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::VaultMismatch))
    );

    // 2. Real router calling non-enter function (set_playbook) -> FnNotAllowed.
    let ctx = soroban_sdk::vec![
        &env,
        Context::Contract(ContractContext {
            contract: router.clone(),
            fn_name: soroban_sdk::Symbol::new(&env, "set_playbook"),
            args: (BytesN::from_array(&env, &[0x11u8; 32]),).into_val(&env),
        }),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::FnNotAllowed))
    );

    // 3. Real router enter with wrong arg count (5 instead of 6) -> UnexpectedContexts.
    let ctx = soroban_sdk::vec![
        &env,
        Context::Contract(ContractContext {
            contract: router.clone(),
            fn_name: symbol_short!("enter"),
            args: (
                BytesN::from_array(&env, &[0x11u8; 32]),
                BytesN::from_array(&env, &[0x22u8; 32]),
                1u32,
                agent.clone(),
                amt,
            )
                .into_val(&env),
        }),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::UnexpectedContexts))
    );

    // 4. Vault non-deposit (redeem) with session key -> FnNotAllowed.
    let ctx = redeem_ctx(&env, &vault, &agent, amt);
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::FnNotAllowed))
    );

    // 5. Unpaired token.transfer without deposit -> UnpairedTransfer.
    let ctx = transfer_ctx(&env, &token, &agent, &vault, amt);
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::UnpairedTransfer))
    );

    // 6. Paired token.transfer with wrong recipient -> VaultMismatch.
    let ctx = soroban_sdk::vec![
        &env,
        deposit_ctx(&env, &vault, &agent, amt).get(0).unwrap(),
        transfer_ctx(&env, &token, &agent, &stranger, amt)
            .get(0)
            .unwrap(),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::VaultMismatch))
    );

    // 7. Paired token.transfer with wrong amount -> AmountMismatch.
    let ctx = soroban_sdk::vec![
        &env,
        deposit_ctx(&env, &vault, &agent, amt).get(0).unwrap(),
        transfer_ctx(&env, &token, &agent, &vault, amt + 1)
            .get(0)
            .unwrap(),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::AmountMismatch))
    );

    // 8. enter + deposit with mismatched amounts -> AmountMismatch.
    let ctx = soroban_sdk::vec![
        &env,
        enter_ctx(&env, &router, &agent, amt),
        deposit_ctx(&env, &vault, &agent, amt + 1).get(0).unwrap(),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::AmountMismatch))
    );

    // 9. enter alone without deposit -> UnexpectedContexts.
    let ctx = soroban_sdk::vec![&env, enter_ctx(&env, &router, &agent, amt)];
    assert_eq!(
        check_auth_real(&env, &agent, &session_sk, None, &ctx),
        Err(Ok(AccountError::UnexpectedContexts))
    );

    // 10. exit_signer (tag=1) rejected on router.enter -> VaultMismatch.
    let ctx = soroban_sdk::vec![
        &env,
        enter_ctx(&env, &router, &agent, amt),
        deposit_ctx(&env, &vault, &agent, amt).get(0).unwrap(),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &exit_sk, Some(1), &ctx),
        Err(Ok(AccountError::VaultMismatch))
    );

    // 11. exit_signer rejected on transfer to stranger -> NotOwner.
    let ctx = transfer_ctx(&env, &token, &agent, &stranger, amt);
    assert_eq!(
        check_auth_real(&env, &agent, &exit_sk, Some(1), &ctx),
        Err(Ok(AccountError::NotOwner))
    );

    // 12. exit_signer allowed on redeem + transfer to owner.
    let ctx = soroban_sdk::vec![
        &env,
        redeem_ctx(&env, &vault, &agent, amt).get(0).unwrap(),
        transfer_ctx(&env, &token, &agent, &owner, amt)
            .get(0)
            .unwrap(),
    ];
    assert_eq!(
        check_auth_real(&env, &agent, &exit_sk, Some(1), &ctx),
        Ok(())
    );

    // 13. Bad ed25519 signature (exit key signing as tag=0 session) -> host trap.
    let ctx = deposit_ctx(&env, &vault, &agent, amt);
    assert!(check_auth_real(&env, &agent, &exit_sk, Some(0), &ctx).is_err());

    // 14. spent_in_period stayed 0 after every rejected attempt.
    assert_eq!(
        AgentAccountClient::new(&env, &agent)
            .scope_of()
            .spent_in_period,
        0
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #27)")]
fn v5_constructor_rejects_same_session_and_exit_signer() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let session_pk = BytesN::from_array(&env, &[0x44u8; 32]);
    let s = scope(&env, &owner, &vault, &token);

    // Constructor must reject exit_signer == Some(signer) with AccountError::SameSigner (27).
    env.register(
        AgentAccount,
        (
            owner,
            session_pk.clone(),
            s,
            None::<Address>,
            Some(session_pk),
        ),
    );
}

#[test]
fn v5_set_exit_signer_rejects_same_session_signer() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let vault = Address::generate(&env);
    let token = sac_token(&env);
    let session_pk = BytesN::from_array(&env, &[0x44u8; 32]);
    let s = scope(&env, &owner, &vault, &token);

    // Valid deploy with exit_signer = None, then set_exit_signer(session_pk) must fail.
    let agent = env.register(
        AgentAccount,
        (
            owner,
            session_pk.clone(),
            s,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    let client = AgentAccountClient::new(&env, &agent);
    assert_eq!(
        client.try_set_exit_signer(&session_pk),
        Err(Ok(AccountError::SameSigner))
    );
    assert!(client.try_exit_signer().is_err());

    // Distinct exit_signer succeeds.
    let exit_pk = BytesN::from_array(&env, &[0x55u8; 32]);
    client.set_exit_signer(&exit_pk);
    assert_eq!(client.exit_signer(), exit_pk);

    // Attempt to rotate exit_signer back to session_pk fails and keeps exit_pk.
    assert_eq!(
        client.try_set_exit_signer(&session_pk),
        Err(Ok(AccountError::SameSigner))
    );
    assert_eq!(client.exit_signer(), exit_pk);
}
