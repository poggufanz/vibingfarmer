//! PoolGuard — small, immutable, fail-closed Blend v2 utilization gate.
//!
//! Decouples `funding_router` from Blend internals: the Blend pool address is pinned once in
//! `__constructor`, so `funding_router` only calls `check(token, max_util_bps)`.
//!
//! Mirrors the exact `Reserve` / `ReserveConfig` / `ReserveData` XDR layout from
//! `soroban/contracts/blend_strategy/src/blend.rs` and the exact utilization formula from
//! `keeper/src/apr.js::utilizationBps` (imported by `keeper/src/chain.js`):
//!
//! ```text
//! supplied = floor(b_supply * b_rate / 1e12)
//! borrowed = floor(d_supply * d_rate / 1e12)
//! util_bps = floor(borrowed * 10_000 / supplied)
//! ```
//!
//! Fail-closed on every error path (typed errors, no uncontrolled panic):
//! - `max_util_bps > 10_000`
//! - pool read failure / trap (`try_get_reserve`)
//! - negative reserve rates or supplies
//! - disabled reserve (`config.enabled == false`)
//! - `b_supply == 0` or `supplied <= 0`
//! - arithmetic overflow (`checked_mul_div_floor`, `checked_mul`, `u32::try_from`)
//! - abnormal utilization (`> 10_000` bps)
//! - utilization strictly exceeding `max_util_bps`
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, Address, Env,
};
use stellar_contract_utils::math::i128_fixed_point;

/// Blend v2 fixed-point scale for `b_rate` and `d_rate`.
pub const SCALAR_12: i128 = 1_000_000_000_000;
/// Basis-points denominator (100% == 10_000 bps).
pub const BPS_DENOMINATOR: i128 = 10_000;
/// Maximum allowed basis points (100%).
pub const MAX_BPS: u32 = 10_000;

/// Exact mirror of Blend v2 `ReserveConfig` (field names/order match `blend_strategy/src/blend.rs`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

/// Exact mirror of Blend v2 `ReserveData`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveData {
    pub d_rate: i128,
    pub b_rate: i128,
    pub ir_mod: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub backstop_credit: i128,
    pub last_time: u64,
}

/// Exact mirror of Blend v2 `Reserve` (`get_reserve` return type).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

#[contractclient(name = "BlendReserveClient")]
pub trait BlendReserveSource {
    fn get_reserve(e: Env, asset: Address) -> Reserve;
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Pool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum GuardError {
    NotInit = 1,
    InvalidMaxUtil = 2,
    PoolReadFailed = 3,
    AbnormalReserveData = 4,
    ReserveDisabled = 5,
    NoSupply = 6,
    MathOverflow = 7,
    UtilizationTooHigh = 8,
}

/// Pure utilization calculation identical to `keeper/src/apr.js::utilizationBps`.
pub fn compute_utilization_bps(e: &Env, reserve: &Reserve) -> Result<u32, GuardError> {
    let d = &reserve.data;
    if d.b_rate < 0 || d.d_rate < 0 || d.b_supply < 0 || d.d_supply < 0 {
        return Err(GuardError::AbnormalReserveData);
    }
    if !reserve.config.enabled {
        return Err(GuardError::ReserveDisabled);
    }
    if d.b_supply == 0 {
        return Err(GuardError::NoSupply);
    }
    let supplied = i128_fixed_point::checked_mul_div_floor(e, &d.b_supply, &d.b_rate, &SCALAR_12)
        .ok_or(GuardError::MathOverflow)?;
    if supplied <= 0 {
        return Err(GuardError::NoSupply);
    }
    let borrowed = i128_fixed_point::checked_mul_div_floor(e, &d.d_supply, &d.d_rate, &SCALAR_12)
        .ok_or(GuardError::MathOverflow)?;
    let num = borrowed
        .checked_mul(BPS_DENOMINATOR)
        .ok_or(GuardError::MathOverflow)?;
    let bps_i128 = num / supplied;
    if !(0..=BPS_DENOMINATOR).contains(&bps_i128) {
        return Err(GuardError::AbnormalReserveData);
    }
    u32::try_from(bps_i128).map_err(|_| GuardError::MathOverflow)
}

fn read_reserve(env: &Env, token: &Address) -> Result<Reserve, GuardError> {
    let pool: Address = env
        .storage()
        .instance()
        .get(&DataKey::Pool)
        .ok_or(GuardError::NotInit)?;
    let client = BlendReserveClient::new(env, &pool);
    client
        .try_get_reserve(token)
        .map_err(|_| GuardError::PoolReadFailed)?
        .map_err(|_| GuardError::PoolReadFailed)
}

#[contract]
pub struct PoolGuard;

#[contractimpl]
impl PoolGuard {
    /// Pins the Blend v2 pool address immutably. No admin, no upgrade.
    pub fn __constructor(env: Env, pool: Address) {
        env.storage().instance().set(&DataKey::Pool, &pool);
    }

    /// Returns the pinned Blend pool address.
    pub fn pool(env: Env) -> Result<Address, GuardError> {
        env.storage()
            .instance()
            .get(&DataKey::Pool)
            .ok_or(GuardError::NotInit)
    }

    /// Checks live Blend pool utilization for `token` against `max_util_bps`.
    /// Returns the measured utilization in bps on success; fails closed on any error.
    pub fn check(env: Env, token: Address, max_util_bps: u32) -> Result<u32, GuardError> {
        if max_util_bps > MAX_BPS {
            return Err(GuardError::InvalidMaxUtil);
        }
        let reserve = read_reserve(&env, &token)?;
        let util_bps = compute_utilization_bps(&env, &reserve)?;
        if util_bps > max_util_bps {
            return Err(GuardError::UtilizationTooHigh);
        }
        Ok(util_bps)
    }

    /// Read-only view returning raw computed utilization bps without enforcing a cap.
    pub fn utilization_bps(env: Env, token: Address) -> Result<u32, GuardError> {
        let reserve = read_reserve(&env, &token)?;
        compute_utilization_bps(&env, &reserve)
    }
}

#[cfg(test)]
mod test;
