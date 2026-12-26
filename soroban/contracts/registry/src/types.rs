use soroban_sdk::{contracterror, contractevent, contracttype, Address, BytesN};

/// Wire-compatible mirror of `agent_account::types::AgentScope` — an identical
/// field list encodes identically (contracttype maps key by field name). Read
/// via `AgentClient.scope_of()`; never accepted from a caller.
#[contracttype]
#[derive(Clone)]
pub struct AgentScope {
    pub owner: Address,
    pub target: Address,
    pub token: Address,
    pub kind: u32,
    pub mint_recipient: BytesN<32>,
    pub destination_domain: u32,
    pub cap_per_period: i128,
    pub period_duration: u64,
    pub spent_in_period: i128,
    pub period_start: u64,
    pub expiry: u64,
    pub revoked: bool,
    pub per_execution_max: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct AgentRecord {
    pub owner: Address,
    pub vault: Address,
    pub token: Address,
    pub cap_per_period: i128,
    pub period_duration: u64,
    pub expiry: u64,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Record(Address), // keyed by agent address
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RegistryError {
    NotFound = 1,
    NotOwner = 2,
    /// An existing record's owner can never be replaced.
    OwnerMismatch = 3,
    /// Only vault-kind agents (kind 0) have a vault target to record.
    NotVault = 4,
}

#[contractevent(topics = ["agent_authorized"])]
pub struct AgentAuthorized {
    pub owner: Address,
    pub agent: Address,
    pub vault: Address,
    pub token: Address,
    pub cap_per_period: i128,
    pub expiry: u64,
}

#[contractevent(topics = ["agent_revoked"])]
pub struct AgentRevoked {
    pub owner: Address,
    pub agent: Address,
}
