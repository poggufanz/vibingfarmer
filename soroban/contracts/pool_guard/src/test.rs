#![cfg(test)]

use crate::{GuardError, PoolGuard, PoolGuardClient, Reserve, ReserveConfig, ReserveData};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{contract, contractimpl, contracttype, Address, Env};

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Reserve,
    Trap,
}

#[contract]
struct MockBlendPool;

#[contractimpl]
impl MockBlendPool {
    pub fn set_reserve(env: Env, reserve: Reserve) {
        env.storage().instance().set(&MockKey::Reserve, &reserve);
        env.storage().instance().set(&MockKey::Trap, &false);
    }

    pub fn set_trap(env: Env, trap: bool) {
        env.storage().instance().set(&MockKey::Trap, &trap);
    }

    pub fn get_reserve(env: Env, _asset: Address) -> Reserve {
        if env
            .storage()
            .instance()
            .get(&MockKey::Trap)
            .unwrap_or(false)
        {
            panic!("simulated Blend pool failure");
        }
        env.storage()
            .instance()
            .get(&MockKey::Reserve)
            .expect("reserve not set")
    }
}

/// Live Blend testnet snapshot from Spike S1-S3 (ledger 6499100):
/// b_rate=1086980050327, b_supply=3316857193784 -> supplied=3605357599426
/// d_rate=1109707061403, d_supply=2734605570602 -> borrowed=3034611111849
/// Expected utilizationBps = 8416 (identical to keeper/src/apr.js::utilizationBps).
fn live_reserve(_env: &Env, asset: &Address) -> Reserve {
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

fn setup() -> (Env, Address, Address, Address) {
    let env = Env::default();
    let pool = env.register(MockBlendPool, ());
    let token = Address::generate(&env);
    let guard = env.register(PoolGuard, (pool.clone(),));
    MockBlendPoolClient::new(&env, &pool).set_reserve(&live_reserve(&env, &token));
    (env, pool, token, guard)
}

#[test]
fn matches_live_testnet_formula_and_boundary_checks() {
    let (env, _pool, token, guard) = setup();
    let client = PoolGuardClient::new(&env, &guard);

    assert_eq!(client.utilization_bps(&token), 8_416);
    assert_eq!(client.check(&token, &8_500), 8_416);
    assert_eq!(client.check(&token, &8_416), 8_416);
    assert_eq!(
        client.try_check(&token, &8_415),
        Err(Ok(GuardError::UtilizationTooHigh))
    );
    assert_eq!(
        client.try_check(&token, &8_000),
        Err(Ok(GuardError::UtilizationTooHigh))
    );
}

#[test]
fn pins_pool_address_in_constructor() {
    let (env, pool, _token, guard) = setup();
    assert_eq!(PoolGuardClient::new(&env, &guard).pool(), pool);
}

#[test]
fn rejects_invalid_max_util_bps() {
    let (env, _pool, token, guard) = setup();
    let client = PoolGuardClient::new(&env, &guard);
    assert_eq!(
        client.try_check(&token, &10_001),
        Err(Ok(GuardError::InvalidMaxUtil))
    );
    assert_eq!(
        client.try_check(&token, &u32::MAX),
        Err(Ok(GuardError::InvalidMaxUtil))
    );
}

#[test]
fn rejects_zero_b_supply_and_zero_underlying_supply() {
    let (env, pool, token, guard) = setup();
    let mock = MockBlendPoolClient::new(&env, &pool);
    let client = PoolGuardClient::new(&env, &guard);

    let mut zero_bs = live_reserve(&env, &token);
    zero_bs.data.b_supply = 0;
    mock.set_reserve(&zero_bs);
    assert_eq!(
        client.try_check(&token, &8_500),
        Err(Ok(GuardError::NoSupply))
    );

    let mut zero_br = live_reserve(&env, &token);
    zero_br.data.b_rate = 0;
    mock.set_reserve(&zero_br);
    assert_eq!(
        client.try_check(&token, &8_500),
        Err(Ok(GuardError::NoSupply))
    );
}

#[test]
fn rejects_disabled_reserve() {
    let (env, pool, token, guard) = setup();
    let mut r = live_reserve(&env, &token);
    r.config.enabled = false;
    MockBlendPoolClient::new(&env, &pool).set_reserve(&r);

    assert_eq!(
        PoolGuardClient::new(&env, &guard).try_check(&token, &8_500),
        Err(Ok(GuardError::ReserveDisabled))
    );
}

#[test]
fn rejects_negative_reserve_fields() {
    let (env, pool, token, guard) = setup();
    let mock = MockBlendPoolClient::new(&env, &pool);
    let client = PoolGuardClient::new(&env, &guard);

    let mut r = live_reserve(&env, &token);
    r.data.b_rate = -1;
    mock.set_reserve(&r);
    assert_eq!(
        client.try_check(&token, &8_500),
        Err(Ok(GuardError::AbnormalReserveData))
    );

    let mut r = live_reserve(&env, &token);
    r.data.d_rate = -1;
    mock.set_reserve(&r);
    assert_eq!(
        client.try_check(&token, &8_500),
        Err(Ok(GuardError::AbnormalReserveData))
    );

    let mut r = live_reserve(&env, &token);
    r.data.b_supply = -1;
    mock.set_reserve(&r);
    assert_eq!(
        client.try_check(&token, &8_500),
        Err(Ok(GuardError::AbnormalReserveData))
    );

    let mut r = live_reserve(&env, &token);
    r.data.d_supply = -1;
    mock.set_reserve(&r);
    assert_eq!(
        client.try_check(&token, &8_500),
        Err(Ok(GuardError::AbnormalReserveData))
    );
}

#[test]
fn rejects_utilization_above_100_percent() {
    let (env, pool, token, guard) = setup();
    let mut r = live_reserve(&env, &token);
    r.data.b_rate = 1_000_000_000_000;
    r.data.d_rate = 1_000_000_000_000;
    r.data.b_supply = 1_000_000;
    r.data.d_supply = 1_050_000; // 105%
    MockBlendPoolClient::new(&env, &pool).set_reserve(&r);

    assert_eq!(
        PoolGuardClient::new(&env, &guard).try_check(&token, &10_000),
        Err(Ok(GuardError::AbnormalReserveData))
    );
}

#[test]
fn rejects_overflow_without_panic() {
    let (env, pool, token, guard) = setup();
    let mut r = live_reserve(&env, &token);
    r.data.b_rate = 1_000_000_000_000;
    r.data.b_supply = 1_000_000;
    r.data.d_rate = i128::MAX;
    r.data.d_supply = i128::MAX;
    MockBlendPoolClient::new(&env, &pool).set_reserve(&r);

    assert_eq!(
        PoolGuardClient::new(&env, &guard).try_check(&token, &10_000),
        Err(Ok(GuardError::MathOverflow))
    );
}

#[test]
fn rejects_pool_read_trap_fail_closed() {
    let (env, pool, token, guard) = setup();
    MockBlendPoolClient::new(&env, &pool).set_trap(&true);

    let client = PoolGuardClient::new(&env, &guard);
    assert_eq!(
        client.try_check(&token, &10_000),
        Err(Ok(GuardError::PoolReadFailed))
    );
    assert_eq!(
        client.try_utilization_bps(&token),
        Err(Ok(GuardError::PoolReadFailed))
    );
}

#[test]
fn zero_borrow_reports_zero_bps() {
    let (env, pool, token, guard) = setup();
    let mut r = live_reserve(&env, &token);
    r.data.d_supply = 0;
    MockBlendPoolClient::new(&env, &pool).set_reserve(&r);

    assert_eq!(PoolGuardClient::new(&env, &guard).check(&token, &0), 0);
}
