use soroban_sdk::auth::{Context, CustomAccountInterface};
use soroban_sdk::crypto::Hash;
use soroban_sdk::{
    contractimpl, symbol_short, Address, Bytes, BytesN, Env, Symbol, TryIntoVal, Vec,
};

use crate::types::{AccountError, AgentScope, DataKey};
use crate::{AgentAccount, AgentAccountArgs, AgentAccountClient};

const DEPOSIT_FN: Symbol = symbol_short!("deposit");
const ENTER_FN: Symbol = symbol_short!("enter");
const PULL_FN: Symbol = symbol_short!("pull");
const PULL_V3_FN: Symbol = symbol_short!("pull_v3");
const REDEEM_FN: Symbol = symbol_short!("redeem");
const TRANSFER_FN: Symbol = symbol_short!("transfer");
const TTL_THRESHOLD: u32 = 17_280; // ~1 day at 5s ledgers
const TTL_EXTEND: u32 = 518_400; // ~30 days
                                 // Pinned CCTP v2 `deposit_for_burn` args (kind=1 / Bridge scopes) — proven live values.
const MIN_FINALITY_STANDARD: u32 = 2000;
const MAX_FEE_PINNED: i128 = 0;

fn check_amount_bounds(scope: &AgentScope, amount: i128) -> Result<(), AccountError> {
    if amount <= 0 {
        return Err(AccountError::InvalidAmount);
    }
    // v4: a single execution above per_execution_max is rejected even when the rolling
    // cumulative cap_per_period still has headroom.
    if amount > scope.per_execution_max {
        return Err(AccountError::PerExecutionMaxExceeded);
    }
    let new_spent = scope
        .spent_in_period
        .checked_add(amount)
        .ok_or(AccountError::CapExceeded)?;
    if new_spent > scope.cap_per_period {
        return Err(AccountError::CapExceeded);
    }
    Ok(())
}

/// Enforce the scope for one session authorization context set, mutating spent_in_period
/// exactly once per logical deposit/enter/burn. Pure of signature concerns — called by
/// __check_auth after the ed25519 signature passes, and directly by unit tests.
fn enforce(env: &Env, contexts: &Vec<Context>) -> Result<(), AccountError> {
    let mut scope: AgentScope = env
        .storage()
        .instance()
        .get(&DataKey::Scope)
        .ok_or(AccountError::NotInit)?;

    if scope.revoked {
        return Err(AccountError::Revoked);
    }
    let now = env.ledger().timestamp();
    if now >= scope.expiry {
        return Err(AccountError::Expired);
    }

    // Rolling period reset.
    if now >= scope.period_start.saturating_add(scope.period_duration) {
        scope.period_start = now;
        scope.spent_in_period = 0;
    }

    // funding_router that deployed this agent — absent for legacy direct deploys.
    let router: Option<Address> = env.storage().instance().get(&DataKey::Router);
    let current = env.current_contract_address();

    let mut saw_legacy_pull = false;
    let mut enter_amount: Option<i128> = None;
    let mut deposit_amount: Option<i128> = None;
    let mut transfer_amount: Option<i128> = None;
    let mut burn_amount: Option<i128> = None;

    for ctx in contexts.iter() {
        let cc = match ctx {
            Context::Contract(cc) => cc,
            _ => return Err(AccountError::UnexpectedContexts),
        };

        // 1. Deploying router: legacy `pull`/`pull_v3` (funding only, never counted against
        //    deposit cap) or v5 `enter` (strictly paired with `vault.deposit`, single charge).
        if let Some(ref r) = router {
            if cc.contract == *r {
                if cc.fn_name == PULL_FN {
                    if cc.args.len() != 2 {
                        return Err(AccountError::UnexpectedContexts);
                    }
                    let agent_arg: Address = cc
                        .args
                        .get(0)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    if agent_arg != current {
                        return Err(AccountError::NotOwner);
                    }
                    let amount: i128 = cc
                        .args
                        .get(1)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::InvalidAmount)?;
                    if amount <= 0 {
                        return Err(AccountError::InvalidAmount);
                    }
                    saw_legacy_pull = true;
                    continue;
                }
                if cc.fn_name == PULL_V3_FN {
                    if cc.args.len() != 4 {
                        return Err(AccountError::UnexpectedContexts);
                    }
                    let _: BytesN<32> = cc
                        .args
                        .get(0)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    let _: BytesN<32> = cc
                        .args
                        .get(1)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    let agent_arg: Address = cc
                        .args
                        .get(2)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    if agent_arg != current {
                        return Err(AccountError::NotOwner);
                    }
                    let amount: i128 = cc
                        .args
                        .get(3)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::InvalidAmount)?;
                    if amount <= 0 {
                        return Err(AccountError::InvalidAmount);
                    }
                    saw_legacy_pull = true;
                    continue;
                }
                if cc.fn_name == ENTER_FN {
                    if scope.kind != 0 {
                        return Err(AccountError::FnNotAllowed);
                    }
                    // Pinned layout: enter(permission_id, run_id, step, decision_digest, agent, amount).
                    if cc.args.len() != 6 {
                        return Err(AccountError::UnexpectedContexts);
                    }
                    let _: BytesN<32> = cc
                        .args
                        .get(0)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    let _: BytesN<32> = cc
                        .args
                        .get(1)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    let _: u32 = cc
                        .args
                        .get(2)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    let _: BytesN<32> = cc
                        .args
                        .get(3)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    let agent_arg: Address = cc
                        .args
                        .get(4)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::UnexpectedContexts)?;
                    if agent_arg != current {
                        return Err(AccountError::NotOwner);
                    }
                    let amount: i128 = cc
                        .args
                        .get(5)
                        .ok_or(AccountError::UnexpectedContexts)?
                        .try_into_val(env)
                        .map_err(|_| AccountError::InvalidAmount)?;
                    check_amount_bounds(&scope, amount)?;
                    if let Some(prev) = enter_amount {
                        if prev != amount {
                            return Err(AccountError::AmountMismatch);
                        }
                        return Err(AccountError::UnexpectedContexts);
                    }
                    enter_amount = Some(amount);
                    continue;
                }
                return Err(AccountError::FnNotAllowed);
            }
        }

        // 2. Scoped target: vault `deposit` (kind 0) or CCTP `deposit_for_burn` (kind 1).
        if cc.contract == scope.target {
            if scope.kind == 0 {
                if cc.fn_name != DEPOSIT_FN {
                    return Err(AccountError::FnNotAllowed);
                }
                // Pinned convention: deposit(from: Address, amount: i128).
                if cc.args.len() != 2 {
                    return Err(AccountError::UnexpectedContexts);
                }
                let from: Address = cc
                    .args
                    .get(0)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::UnexpectedContexts)?;
                if from != current {
                    return Err(AccountError::NotOwner);
                }
                let amount: i128 = cc
                    .args
                    .get(1)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::InvalidAmount)?;
                check_amount_bounds(&scope, amount)?;
                if let Some(prev) = deposit_amount {
                    if prev != amount {
                        return Err(AccountError::AmountMismatch);
                    }
                    return Err(AccountError::UnexpectedContexts);
                }
                deposit_amount = Some(amount);
                continue;
            } else if scope.kind == 1 {
                if cc.fn_name != Symbol::new(env, "deposit_for_burn") {
                    return Err(AccountError::FnNotAllowed);
                }
                // Pinned CCTP v2 order: (from, amount, destination_domain, mint_recipient,
                // burn_token, destination_caller, max_fee, min_finality_threshold).
                if cc.args.len() != 8 {
                    return Err(AccountError::UnexpectedContexts);
                }
                let from: Address = cc
                    .args
                    .get(0)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::BridgeArgMismatch)?;
                if from != current {
                    return Err(AccountError::BridgeArgMismatch);
                }
                let amount: i128 = cc
                    .args
                    .get(1)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::InvalidAmount)?;
                check_amount_bounds(&scope, amount)?;
                let domain: u32 = cc
                    .args
                    .get(2)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::BridgeArgMismatch)?;
                let recipient: BytesN<32> = cc
                    .args
                    .get(3)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::BridgeArgMismatch)?;
                let burn_token: Address = cc
                    .args
                    .get(4)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::BridgeArgMismatch)?;
                let dest_caller: BytesN<32> = cc
                    .args
                    .get(5)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::BridgeArgMismatch)?;
                let max_fee: i128 = cc
                    .args
                    .get(6)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::BridgeArgMismatch)?;
                let min_finality: u32 = cc
                    .args
                    .get(7)
                    .ok_or(AccountError::UnexpectedContexts)?
                    .try_into_val(env)
                    .map_err(|_| AccountError::BridgeArgMismatch)?;
                let zero = BytesN::from_array(env, &[0u8; 32]);
                if domain != scope.destination_domain
                    || recipient != scope.mint_recipient
                    || burn_token != scope.token
                    || dest_caller != zero
                    || max_fee != MAX_FEE_PINNED
                    || min_finality != MIN_FINALITY_STANDARD
                {
                    return Err(AccountError::BridgeArgMismatch);
                }
                burn_amount = Some(match burn_amount {
                    Some(prev) => prev.checked_add(amount).ok_or(AccountError::CapExceeded)?,
                    None => amount,
                });
                continue;
            } else {
                return Err(AccountError::KindInvalid);
            }
        }

        // 3. Nested `token.transfer(agent, vault, amount)` — ONLY allowed for kind 0 when
        //    paired with a matching `vault.deposit` in the same authorization batch.
        if cc.contract == scope.token && cc.fn_name == TRANSFER_FN {
            if scope.kind != 0 {
                return Err(AccountError::FnNotAllowed);
            }
            if cc.args.len() != 3 {
                return Err(AccountError::UnexpectedContexts);
            }
            let from: Address = cc
                .args
                .get(0)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::UnexpectedContexts)?;
            let to: Address = cc
                .args
                .get(1)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::UnexpectedContexts)?;
            let amount: i128 = cc
                .args
                .get(2)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::InvalidAmount)?;
            if from != current || to != scope.target {
                return Err(AccountError::VaultMismatch);
            }
            check_amount_bounds(&scope, amount)?;
            if let Some(prev) = transfer_amount {
                if prev != amount {
                    return Err(AccountError::AmountMismatch);
                }
                return Err(AccountError::UnexpectedContexts);
            }
            transfer_amount = Some(amount);
            continue;
        }

        return Err(AccountError::VaultMismatch);
    }

    // Reconcile paired contexts before charging `spent_in_period` EXACTLY ONCE.
    if enter_amount.is_some() && saw_legacy_pull {
        return Err(AccountError::UnexpectedContexts);
    }
    if let Some(xfer) = transfer_amount {
        let Some(dep) = deposit_amount else {
            return Err(AccountError::UnpairedTransfer);
        };
        if dep != xfer {
            return Err(AccountError::AmountMismatch);
        }
    }
    let charge = match (enter_amount, deposit_amount, burn_amount) {
        (Some(ent), Some(dep), None) => {
            if ent != dep {
                return Err(AccountError::AmountMismatch);
            }
            Some(ent)
        }
        (Some(_), None, _) => return Err(AccountError::UnexpectedContexts),
        (None, Some(dep), None) => Some(dep),
        (None, None, Some(burn)) => Some(burn),
        (None, None, None) => None,
        _ => return Err(AccountError::UnexpectedContexts),
    };
    if let Some(amount) = charge {
        let new_spent = scope
            .spent_in_period
            .checked_add(amount)
            .ok_or(AccountError::CapExceeded)?;
        if new_spent > scope.cap_per_period {
            return Err(AccountError::CapExceeded);
        }
        scope.spent_in_period = new_spent;
    }

    env.storage().instance().set(&DataKey::Scope, &scope);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
    Ok(())
}

fn enforce_exit(env: &Env, contexts: &Vec<Context>) -> Result<(), AccountError> {
    let scope: AgentScope = env
        .storage()
        .instance()
        .get(&DataKey::Scope)
        .ok_or(AccountError::NotInit)?;

    if scope.revoked {
        return Err(AccountError::Revoked);
    }
    let now = env.ledger().timestamp();
    if now >= scope.expiry {
        return Err(AccountError::Expired);
    }

    let current = env.current_contract_address();

    for ctx in contexts.iter() {
        let cc = match ctx {
            Context::Contract(cc) => cc,
            _ => return Err(AccountError::UnexpectedContexts),
        };
        if cc.contract == scope.target && scope.kind == 0 {
            if cc.fn_name != REDEEM_FN {
                return Err(AccountError::FnNotAllowed);
            }
            if cc.args.len() != 2 {
                return Err(AccountError::UnexpectedContexts);
            }
            let from: Address = cc
                .args
                .get(0)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::UnexpectedContexts)?;
            if from != current {
                return Err(AccountError::NotOwner);
            }
            let shares: i128 = cc
                .args
                .get(1)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::InvalidAmount)?;
            if shares <= 0 {
                return Err(AccountError::InvalidAmount);
            }
        } else if cc.contract == scope.token {
            if cc.fn_name != TRANSFER_FN {
                return Err(AccountError::FnNotAllowed);
            }
            if cc.args.len() != 3 {
                return Err(AccountError::UnexpectedContexts);
            }
            let from: Address = cc
                .args
                .get(0)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::UnexpectedContexts)?;
            let to: Address = cc
                .args
                .get(1)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::UnexpectedContexts)?;
            let amount: i128 = cc
                .args
                .get(2)
                .ok_or(AccountError::UnexpectedContexts)?
                .try_into_val(env)
                .map_err(|_| AccountError::InvalidAmount)?;
            if from != current || to != scope.owner {
                return Err(AccountError::NotOwner);
            }
            if amount <= 0 {
                return Err(AccountError::InvalidAmount);
            }
        } else {
            return Err(AccountError::VaultMismatch);
        }
    }
    Ok(())
}

#[contractimpl]
impl CustomAccountInterface for AgentAccount {
    type Signature = Bytes;
    type Error = AccountError;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Bytes,
        auth_contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        let payload: Bytes = signature_payload.into();

        if signature.len() == 64 {
            let pubkey: BytesN<32> = env
                .storage()
                .instance()
                .get(&DataKey::Signer)
                .ok_or(AccountError::NotInit)?;
            let sig_bytes: BytesN<64> = signature
                .try_into()
                .map_err(|_| AccountError::BadSignature)?;
            env.crypto().ed25519_verify(&pubkey, &payload, &sig_bytes);
            enforce(&env, &auth_contexts)
        } else if signature.len() == 65 {
            let tag: u8 = signature.get(0).ok_or(AccountError::BadSignature)?;
            let sig_bytes: BytesN<64> = signature
                .slice(1..65)
                .try_into()
                .map_err(|_| AccountError::BadSignature)?;

            if tag == 0 {
                let pubkey: BytesN<32> = env
                    .storage()
                    .instance()
                    .get(&DataKey::Signer)
                    .ok_or(AccountError::NotInit)?;
                env.crypto().ed25519_verify(&pubkey, &payload, &sig_bytes);
                enforce(&env, &auth_contexts)
            } else if tag == 1 {
                let pubkey: BytesN<32> = env
                    .storage()
                    .instance()
                    .get(&DataKey::ExitSigner)
                    .ok_or(AccountError::NotInit)?;
                env.crypto().ed25519_verify(&pubkey, &payload, &sig_bytes);
                enforce_exit(&env, &auth_contexts)
            } else {
                Err(AccountError::BadSignature)
            }
        } else {
            Err(AccountError::BadSignature)
        }
    }
}

// Test-only shim so unit tests can exercise scope logic without crafting valid
// ed25519 signatures. Compiled only under cfg(test).
#[cfg(test)]
impl AgentAccount {
    pub fn enforce_scope_for_test(env: Env, contexts: Vec<Context>) -> Result<(), AccountError> {
        enforce(&env, &contexts)
    }
    pub fn enforce_exit_scope_for_test(
        env: Env,
        contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        enforce_exit(&env, &contexts)
    }
}
