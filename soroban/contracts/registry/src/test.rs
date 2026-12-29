#![cfg(test)]
use crate::types::RegistryError;
use crate::{Registry, RegistryClient};
use agent_account::types::{AgentScope, DataKey as AgentDataKey};
use agent_account::AgentAccount;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::{Address, BytesN, Env, IntoVal};

fn scope(env: &Env, owner: &Address, target: &Address, token: &Address, kind: u32) -> AgentScope {
    AgentScope {
        owner: owner.clone(),
        target: target.clone(),
        token: token.clone(),
        kind,
        mint_recipient: BytesN::from_array(env, &[0u8; 32]),
        destination_domain: 0,
        cap_per_period: 1_000_000_000,
        period_duration: 86_400,
        spent_in_period: 0,
        period_start: 0,
        expiry: 4_000_000_000,
        revoked: false,
        per_execution_max: 500_000_000,
    }
}

fn sac_token(env: &Env) -> Address {
    let admin = Address::generate(env);
    env.register_stellar_asset_contract_v2(admin).address()
}

struct Setup {
    env: Env,
    registry: RegistryClient<'static>,
    owner: Address,
    agent: Address,
    agent_scope: AgentScope,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Registry, (admin,));
    let registry = RegistryClient::new(&env, &id);
    let owner = Address::generate(&env);
    let token = sac_token(&env);
    let vault = Address::generate(&env);
    let agent_scope = scope(&env, &owner, &vault, &token, 0);
    let agent = env.register(
        AgentAccount,
        (
            owner.clone(),
            BytesN::from_array(&env, &[7u8; 32]),
            agent_scope.clone(),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    Setup {
        env,
        registry,
        owner,
        agent,
        agent_scope,
    }
}

#[test]
fn authorize_derives_record_from_real_agent_scope() {
    let s = setup();
    s.env.mock_all_auths();

    s.registry.authorize(&s.agent);
    // authorize emits exactly one event (SDK 26 events().all() = last invocation only).
    assert_eq!(s.env.events().all().events().len(), 1);

    // Every stored field equals the real agent contract's own scope — no caller input.
    let rec = s.registry.record_of(&s.agent);
    assert_eq!(rec.owner, s.agent_scope.owner);
    assert_eq!(rec.vault, s.agent_scope.target);
    assert_eq!(rec.token, s.agent_scope.token);
    assert_eq!(rec.cap_per_period, s.agent_scope.cap_per_period);
    assert_eq!(rec.period_duration, s.agent_scope.period_duration);
    assert_eq!(rec.expiry, s.agent_scope.expiry);
    assert!(!rec.revoked);
    assert!(!s.registry.is_revoked(&s.agent));
    assert!(s.registry.is_active(&s.agent));
}

#[test]
fn authorize_rejects_non_vault_agent_kind() {
    let s = setup();
    s.env.mock_all_auths();
    let token = sac_token(&s.env);
    let messenger = Address::generate(&s.env);
    let bridge_scope = scope(&s.env, &s.owner, &messenger, &token, 1);
    let bridge = s.env.register(
        AgentAccount,
        (
            s.owner.clone(),
            BytesN::from_array(&s.env, &[9u8; 32]),
            bridge_scope,
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );

    assert_eq!(
        s.registry.try_authorize(&bridge),
        Err(Ok(RegistryError::NotVault))
    );
    assert!(s.registry.is_revoked(&bridge));
    assert!(!s.registry.is_active(&bridge));
}

#[test]
fn authorize_requires_the_derived_owner_auth() {
    let s = setup();
    // Nobody signs — the DERIVED owner's require_auth must fail; no record lands.
    s.env.set_auths(&[]);
    assert!(s.registry.try_authorize(&s.agent).is_err());
    assert!(s.registry.is_revoked(&s.agent)); // unknown stays fail-closed
    assert!(!s.registry.is_active(&s.agent));
}

#[test]
fn authorize_rejects_owner_swap_for_existing_record() {
    let s = setup();
    s.env.mock_all_auths();
    s.registry.authorize(&s.agent);

    // Attacker rewires the real agent contract's stored scope to claim a different owner and
    // re-authorizes (fully authed) — the existing record must not flip owner.
    let attacker = Address::generate(&s.env);
    let mut hostile = s.agent_scope.clone();
    hostile.owner = attacker;
    s.env.as_contract(&s.agent, || {
        s.env
            .storage()
            .instance()
            .set(&AgentDataKey::Scope, &hostile);
    });

    assert!(s.registry.try_authorize(&s.agent).is_err());
    assert_eq!(s.registry.record_of(&s.agent).owner, s.owner);
}

#[test]
fn is_active_is_fail_closed_and_tracks_revoke() {
    let s = setup();
    s.env.mock_all_auths();

    // Unknown agent: inactive + revoked (fail-closed).
    let unknown = Address::generate(&s.env);
    assert!(!s.registry.is_active(&unknown));
    assert!(s.registry.is_revoked(&unknown));

    s.registry.authorize(&s.agent);
    assert!(s.registry.is_active(&s.agent));

    // Metadata revoke kills liveness…
    s.registry.revoke(&s.owner, &s.agent);
    assert!(!s.registry.is_active(&s.agent));
    assert!(s.registry.is_revoked(&s.agent));
    // …but is METADATA ONLY: the real agent contract's own scope is untouched.
    let current = s.env.as_contract(&s.agent, || {
        s.env
            .storage()
            .instance()
            .get::<_, AgentScope>(&AgentDataKey::Scope)
            .unwrap()
    });
    assert!(!current.revoked);
}

#[test]
fn is_active_false_after_expiry() {
    let s = setup();
    s.env.mock_all_auths();
    s.registry.authorize(&s.agent);
    assert!(s.registry.is_active(&s.agent));

    s.env.ledger().set_timestamp(4_000_000_000); // == expiry: dead
    assert!(!s.registry.is_active(&s.agent));
}

#[test]
fn revoke_requires_owner() {
    let s = setup();
    s.env.mock_all_auths();
    s.registry.authorize(&s.agent);

    // Authorize the stranger on revoke so execution reaches the stored-owner comparison
    // (rather than failing earlier at owner.require_auth).
    let stranger = Address::generate(&s.env);
    let invoke = MockAuthInvoke {
        contract: &s.registry.address,
        fn_name: "revoke",
        args: (stranger.clone(), s.agent.clone()).into_val(&s.env),
        sub_invokes: &[],
    };
    s.env.set_auths(&[]);
    s.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &invoke,
    }]);
    assert_eq!(
        s.registry.try_revoke(&stranger, &s.agent),
        Err(Ok(RegistryError::NotOwner))
    );
    assert!(s.registry.is_active(&s.agent));
}

#[test]
fn revoke_unknown_agent_returns_not_found() {
    let s = setup();
    s.env.mock_all_auths();
    let unknown = Address::generate(&s.env);

    assert_eq!(
        s.registry.try_revoke(&s.owner, &unknown),
        Err(Ok(RegistryError::NotFound))
    );
}
