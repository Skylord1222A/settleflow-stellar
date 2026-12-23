#![no_std]
//! SettleFlow Intelligence — settlement registry (Stellar Soroban contract).
//!
//! TESTNET only. No users, no revenue, no real value. Deterministic, not AI.
//! Deployed to Soroban TESTNET (see README for the current contract ID and tx
//! hashes; old deployments are kept as legacy proofs):
//!   - The trusted registry operator registers invoices on-chain keyed by the
//!     SF-XXXXXX memo. The merchant address is stored invoice metadata only;
//!     merchant signatures are not required.
//!   - The off-chain watcher (operator) records payment attestations and hash
//!     commitments here. Every write rejects any address other than the
//!     constructor-stored operator with Unauthorized, then requires that
//!     operator's auth.
//!     Duplicates are rejected at operation level: operation_id identifies a
//!     Stellar operation, so two distinct operations inside one transaction
//!     both count, while a replayed attestation is rejected. Legacy payments
//!     without an operation_id fall back to tx_id and reject duplicate tx ids.
//!   - Status is recomputed from the recorded payments, never stored as a
//!     free-floating claim.
//!   - The sha256 of the canonical off-chain invoice record and of the
//!     canonical settlement report are committed on-chain (record_*_hash)
//!     and can be read back (get_*_hash) to verify the off-chain state.
//!
//! All amounts are u128 stroops (7 decimals, like Stellar).

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, vec, Address, Env, String, Symbol, Vec};

// Storage TTL policy: bump instance and persistent entries only when they fall
// below 30 days, extending them to 90 days (~5s ledgers, well below the
// network's max entry TTL).
const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const INSTANCE_TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;
const PERSISTENT_TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const PERSISTENT_TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Error {
    /// Invoice with this memo code already exists.
    InvoiceAlreadyExists = 1,
    /// No invoice with this memo code.
    InvoiceNotFound = 2,
    /// Payment attestation (operation id, or tx id for legacy) already recorded.
    DuplicatePayment = 3,
    /// Asset does not match the invoice asset.
    AssetMismatch = 4,
    /// Amount not positive.
    InvalidAmount = 5,
    /// Caller is not the trusted registry operator or lacks authorization.
    Unauthorized = 6,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    NativeXlm,
    Usdc,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub memo_code: String,
    /// Salted customer hash (plaintext customer names are never stored on-chain).
    pub customer: String,
    /// Merchant that owns this invoice (stored metadata, not an auth signer).
    pub merchant: Address,
    /// Invoice total in stroops (7 decimals).
    pub amount_stroops: u128,
    pub asset: Asset,
    pub due_date: u64,
    /// Recorded payment transaction hashes, in order (may repeat for
    /// multiple distinct operations in the same transaction).
    pub payment_tx_ids: Vec<String>,
    /// Recorded operation-level payment identities, in order. A payment with
    /// a non-empty operation_id uses that id; legacy attestations without one
    /// fall back to tx_id. Duplicate identities are rejected.
    pub payment_operation_ids: Vec<String>,
    /// Sum of recorded payment amounts in stroops.
    pub received_stroops: u128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payment {
    pub tx_id: String,
    /// Stellar operation id (or paging token) for operation-level identity.
    /// Empty string means legacy attestation, fall back to tx_id.
    pub operation_id: String,
    pub from: String,
    pub amount_stroops: u128,
    pub asset: Asset,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Status {
    Unpaid,
    Partial,
    Paid,
    Overpaid,
}

#[contract]
pub struct SettlementRegistry;

#[contractimpl]
impl SettlementRegistry {
    /// Store the trusted registry operator at deploy time.
    pub fn __constructor(env: Env, operator: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "operator"), &operator);
        extend_instance_ttl(&env);
    }

    /// Register an invoice. Requires the trusted operator's auth; the merchant
    /// address is stored as metadata without requiring its signature.
    /// Fails if the memo code is taken.
    pub fn register_invoice(
        env: Env,
        operator: Address,
        merchant: Address,
        memo_code: String,
        customer: String,
        amount_stroops: u128,
        asset: Asset,
        due_date: u64,
    ) -> Result<Invoice, Error> {
        require_operator(&env, &operator)?;
        if amount_stroops == 0 {
            return Err(Error::InvalidAmount);
        }
        let key = invoice_key(&env, &memo_code);
        if env.storage().persistent().has(&key) {
            return Err(Error::InvoiceAlreadyExists);
        }
        let invoice = Invoice {
            memo_code: memo_code.clone(),
            customer,
            merchant,
            amount_stroops,
            asset,
            due_date,
            payment_tx_ids: vec![&env],
            payment_operation_ids: vec![&env],
            received_stroops: 0,
        };
        env.storage().persistent().set(&key, &invoice);
        extend_persistent_ttl(&env, &key);
        extend_instance_ttl(&env);
        env.events().publish(
            (
                Symbol::new(&env, "register_invoice"),
                Symbol::new(&env, "invoice"),
            ),
            (
                invoice.memo_code.clone(),
                invoice.merchant.clone(),
                invoice.amount_stroops,
            ),
        );
        Ok(invoice)
    }

    /// Record a payment attestation from the off-chain Horizon watcher.
    /// Operator authorization is required. Identity is operation-level:
    /// duplicate operation ids (or legacy duplicate tx ids) are rejected,
    /// while two distinct operations in one transaction both count.
    pub fn record_payment(
        env: Env,
        operator: Address,
        memo_code: String,
        payment: Payment,
    ) -> Result<Invoice, Error> {
        require_operator(&env, &operator)?;
        let key = invoice_key(&env, &memo_code);
        let mut invoice: Invoice = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::InvoiceNotFound)?;

        if payment.amount_stroops == 0 {
            return Err(Error::InvalidAmount);
        }
        if payment.asset != invoice.asset {
            return Err(Error::AssetMismatch);
        }

        let identity = if payment.operation_id.len() > 0 {
            // A modern op attestation must not replay an op id, and must not
            // double-count a legacy attestation already keyed by this tx id.
            if invoice.payment_operation_ids.contains(&payment.operation_id)
                || invoice.payment_operation_ids.contains(&payment.tx_id)
            {
                return Err(Error::DuplicatePayment);
            }
            payment.operation_id.clone()
        } else {
            // Legacy fallback: tx id is the identity. Reject if that tx was
            // already recorded in any form (legacy or modern operation).
            if invoice.payment_operation_ids.contains(&payment.tx_id)
                || invoice.payment_tx_ids.contains(&payment.tx_id)
            {
                return Err(Error::DuplicatePayment);
            }
            payment.tx_id.clone()
        };

        invoice.payment_tx_ids.push_back(payment.tx_id);
        invoice.payment_operation_ids.push_back(identity.clone());
        invoice.received_stroops = invoice
            .received_stroops
            .checked_add(payment.amount_stroops)
            .ok_or(Error::InvalidAmount)?;
        env.storage().persistent().set(&key, &invoice);
        extend_persistent_ttl(&env, &key);
        extend_instance_ttl(&env);
        env.events().publish(
            (
                Symbol::new(&env, "record_payment"),
                Symbol::new(&env, "payment"),
            ),
            (
                invoice.memo_code.clone(),
                identity,
                payment.amount_stroops,
                invoice.received_stroops,
            ),
        );
        Ok(invoice)
    }

    /// Deterministically derive status from recorded payments.
    pub fn invoice_status(env: Env, memo_code: String) -> Result<Status, Error> {
        let key = invoice_key(&env, &memo_code);
        let invoice: Invoice = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::InvoiceNotFound)?;
        Ok(status_of(&invoice))
    }

    pub fn get_invoice(env: Env, memo_code: String) -> Result<Invoice, Error> {
        let key = invoice_key(&env, &memo_code);
        env.storage()
            .persistent()
            .get(&key)
            .ok_or(Error::InvoiceNotFound)
    }

    /// Commit the sha256 (hex) of the canonical off-chain invoice record.
    /// Requires the invoice to exist on-chain and the trusted operator's auth.
    /// Overwrites allowed so the commitment can be updated if the off-chain
    /// record changes.
    pub fn record_invoice_hash(
        env: Env,
        operator: Address,
        memo_code: String,
        invoice_hash: String,
    ) -> Result<(), Error> {
        require_operator(&env, &operator)?;
        load_invoice(&env, &memo_code)?;
        let key = invoice_hash_key(&env, &memo_code);
        env.storage().persistent().set(&key, &invoice_hash);
        extend_persistent_ttl(&env, &key);
        extend_instance_ttl(&env);
        env.events().publish(
            (
                Symbol::new(&env, "record_invoice_hash"),
                Symbol::new(&env, "hash_commit"),
            ),
            (memo_code.clone(), invoice_hash.clone()),
        );
        Ok(())
    }

    /// Read back the committed invoice hash (empty string if not recorded).
    pub fn get_invoice_hash(env: Env, memo_code: String) -> String {
        env.storage()
            .persistent()
            .get(&invoice_hash_key(&env, &memo_code))
            .unwrap_or_else(|| String::from_str(&env, ""))
    }

    /// Commit the sha256 (hex) of the canonical off-chain settlement report
    /// for this invoice. Requires the trusted operator's auth.
    pub fn record_report_hash(
        env: Env,
        operator: Address,
        memo_code: String,
        report_hash: String,
    ) -> Result<(), Error> {
        require_operator(&env, &operator)?;
        load_invoice(&env, &memo_code)?;
        let key = report_hash_key(&env, &memo_code);
        env.storage().persistent().set(&key, &report_hash);
        extend_persistent_ttl(&env, &key);
        extend_instance_ttl(&env);
        env.events().publish(
            (
                Symbol::new(&env, "record_report_hash"),
                Symbol::new(&env, "hash_commit"),
            ),
            (memo_code.clone(), report_hash.clone()),
        );
        Ok(())
    }

    /// Read back the committed settlement report hash (empty string if not recorded).
    pub fn get_report_hash(env: Env, memo_code: String) -> String {
        env.storage()
            .persistent()
            .get(&report_hash_key(&env, &memo_code))
            .unwrap_or_else(|| String::from_str(&env, ""))
    }
}

fn extend_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

fn extend_persistent_ttl(env: &Env, key: &(Symbol, String)) {
    env.storage()
        .persistent()
        .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
}

fn require_operator(env: &Env, operator: &Address) -> Result<(), Error> {
    let trusted: Address = env
        .storage()
        .instance()
        .get(&Symbol::new(env, "operator"))
        .ok_or(Error::Unauthorized)?;
    if trusted != *operator {
        return Err(Error::Unauthorized);
    }
    operator.require_auth();
    Ok(())
}

fn load_invoice(env: &Env, memo_code: &String) -> Result<Invoice, Error> {
    env.storage()
        .persistent()
        .get(&invoice_key(env, memo_code))
        .ok_or(Error::InvoiceNotFound)
}

fn invoice_key(env: &Env, memo_code: &String) -> (Symbol, String) {
    (Symbol::new(env, "invoice"), memo_code.clone())
}

fn invoice_hash_key(env: &Env, memo_code: &String) -> (Symbol, String) {
    (Symbol::new(env, "invoice_hash"), memo_code.clone())
}

fn report_hash_key(env: &Env, memo_code: &String) -> (Symbol, String) {
    (Symbol::new(env, "report_hash"), memo_code.clone())
}

/// Pure status computation — the same rule as the Node matching engine:
/// 0 received => Unpaid, < total => Partial, == total => Paid, > total => Overpaid.
fn status_of(invoice: &Invoice) -> Status {
    if invoice.received_stroops == 0 {
        Status::Unpaid
    } else if invoice.received_stroops < invoice.amount_stroops {
        Status::Partial
    } else if invoice.received_stroops == invoice.amount_stroops {
        Status::Paid
    } else {
        Status::Overpaid
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::storage::{Instance, Persistent};
    use soroban_sdk::testutils::{Address as _, Events, MockAuth, MockAuthInvoke};
    use soroban_sdk::{IntoVal, TryIntoVal};

    fn setup() -> (Env, Address, SettlementRegistryClient<'static>, Address, Address) {
        let env = Env::default();
        let operator = Address::generate(&env);
        let contract_id = env.register(SettlementRegistry, (operator.clone(),));
        let client = SettlementRegistryClient::new(&env, &contract_id);
        let merchant = Address::generate(&env);
        (env, contract_id, client, operator, merchant)
    }

    fn register_args(
        env: &Env,
        operator: &Address,
        merchant: &Address,
        memo: &String,
    ) -> soroban_sdk::Val {
        (
            operator.clone(),
            merchant.clone(),
            memo.clone(),
            String::from_str(env, "Auth Co"),
            1000u128,
            Asset::NativeXlm,
            1_800_000_000u64,
        )
            .into_val(env)
    }

    fn pay(env: &Env, tx: &str, op: &str, amount: u128) -> Payment {
        Payment {
            tx_id: String::from_str(env, tx),
            operation_id: String::from_str(env, op),
            from: String::from_str(env, "GWALLET"),
            amount_stroops: amount,
            asset: Asset::NativeXlm,
        }
    }

    #[test]
    fn register_and_pay_status_flow() {
        let (env, _cid, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-AUTH01");
        let invoice = client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Auth Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        assert_eq!(invoice.merchant, merchant);
        assert_eq!(client.invoice_status(&memo), Status::Unpaid);

        client.record_payment(&operator, &memo, &pay(&env, "tx-1", "op-1", 400));
        assert_eq!(client.invoice_status(&memo), Status::Partial);
        let paid = client.record_payment(&operator, &memo, &pay(&env, "tx-2", "op-2", 600));
        assert_eq!(paid.received_stroops, 1000);
        assert_eq!(client.invoice_status(&memo), Status::Paid);
    }

    #[test]
    fn register_requires_operator_auth_and_stores_merchant_without_signature() {
        let env = Env::default();
        let operator = Address::generate(&env);
        let contract_id = env.register(SettlementRegistry, (operator.clone(),));
        let client = SettlementRegistryClient::new(&env, &contract_id);
        let merchant = Address::generate(&env);
        let memo = String::from_str(&env, "SF-AUTH02");
        let args = register_args(&env, &operator, &merchant, &memo);

        // No auth at all (unauthorized caller) -> rejected.
        assert!(client
            .try_register_invoice(
                &operator, &merchant, &memo, &String::from_str(&env, "Auth Co"),
                &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
            )
            .is_err());

        // Only merchant authorizes, operator missing -> rejected.
        let merchant_auth = MockAuth {
            address: &merchant,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "register_invoice",
                args: args.clone().into_val(&env),
                sub_invokes: &[],
            },
        };
        env.mock_auths(&[merchant_auth]);
        assert!(client
            .try_register_invoice(
                &operator, &merchant, &memo, &String::from_str(&env, "Auth Co"),
                &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
            )
            .is_err());

        // Only operator authorizes -> succeeds; merchant is stored metadata
        // and does not need to sign.
        let operator_auth = MockAuth {
            address: &operator,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "register_invoice",
                args: args.clone().into_val(&env),
                sub_invokes: &[],
            },
        };
        env.mock_auths(&[operator_auth]);
        let invoice = client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Auth Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        assert_eq!(invoice.memo_code, memo);
        assert_eq!(invoice.merchant, merchant);
    }

    #[test]
    fn record_payment_and_hash_commits_require_auth() {
        let (env, contract_id, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-AUTH03");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Auth Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );

        // Drop all mocked auth entries: every write below must be rejected.
        env.mock_auths(&[]);
        assert!(client
            .try_record_payment(&operator, &memo, &pay(&env, "tx-u", "op-u", 100))
            .is_err());
        assert!(client
            .try_record_invoice_hash(&operator, &memo, &String::from_str(&env, "hash"))
            .is_err());
        assert!(client
            .try_record_report_hash(&operator, &memo, &String::from_str(&env, "hash"))
            .is_err());

        // Reads still work, and nothing unauthorized was recorded.
        assert_eq!(client.invoice_status(&memo), Status::Unpaid);
        assert_eq!(client.get_invoice_hash(&memo), String::from_str(&env, ""));
        assert_eq!(client.get_report_hash(&memo), String::from_str(&env, ""));

        // Operator auth alone succeeds for hash commits; merchant signature
        // is not required.
        let invoice_hash = String::from_str(&env, "inv-hash");
        let inv_args = (operator.clone(), memo.clone(), invoice_hash.clone()).into_val(&env);
        let inv_auth = MockAuth {
            address: &operator,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "record_invoice_hash",
                args: inv_args,
                sub_invokes: &[],
            },
        };
        env.mock_auths(&[inv_auth]);
        client.record_invoice_hash(&operator, &memo, &invoice_hash);
        assert_eq!(client.get_invoice_hash(&memo), invoice_hash);

        let report_hash = String::from_str(&env, "rep-hash");
        let rep_args = (operator.clone(), memo.clone(), report_hash.clone()).into_val(&env);
        let rep_auth = MockAuth {
            address: &operator,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "record_report_hash",
                args: rep_args,
                sub_invokes: &[],
            },
        };
        env.mock_auths(&[rep_auth]);
        client.record_report_hash(&operator, &memo, &report_hash);
        assert_eq!(client.get_report_hash(&memo), report_hash);
    }

    #[test]
    fn duplicate_operation_attestation_rejected() {
        let (env, _cid, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-DUP001");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Dup Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        client.record_payment(&operator, &memo, &pay(&env, "tx-1", "op-1", 250));
        let err = client
            .try_record_payment(&operator, &memo, &pay(&env, "tx-1", "op-1", 250))
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::DuplicatePayment);
        let inv = client.get_invoice(&memo);
        assert_eq!(inv.received_stroops, 250);
        assert_eq!(inv.payment_operation_ids.len(), 1);
    }

    #[test]
    fn duplicate_legacy_txid_attestation_rejected() {
        let (env, _cid, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-DUP002");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Dup Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        client.record_payment(&operator, &memo, &pay(&env, "tx-legacy", "", 250));
        let err = client
            .try_record_payment(&operator, &memo, &pay(&env, "tx-legacy", "", 250))
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::DuplicatePayment);
        assert_eq!(client.get_invoice(&memo).received_stroops, 250);
    }

    #[test]
    fn multi_op_single_tx_both_count_and_replay_rejected() {
        let (env, _cid, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-MULTI1");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Multi Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        // Same tx hash, two different operations (e.g. two payments in one tx).
        client.record_payment(&operator, &memo, &pay(&env, "tx-same", "op-1", 300));
        let inv = client.record_payment(&operator, &memo, &pay(&env, "tx-same", "op-2", 700));
        assert_eq!(inv.received_stroops, 1000);
        assert_eq!(inv.payment_tx_ids.len(), 2);
        assert_eq!(inv.payment_tx_ids.get(0).unwrap(), String::from_str(&env, "tx-same"));
        assert_eq!(inv.payment_tx_ids.get(1).unwrap(), String::from_str(&env, "tx-same"));
        assert_eq!(inv.payment_operation_ids.get(0).unwrap(), String::from_str(&env, "op-1"));
        assert_eq!(inv.payment_operation_ids.get(1).unwrap(), String::from_str(&env, "op-2"));
        assert_eq!(client.invoice_status(&memo), Status::Paid);

        // Replaying either operation is rejected (same tx, same op).
        let err = client
            .try_record_payment(&operator, &memo, &pay(&env, "tx-same", "op-2", 700))
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::DuplicatePayment);
        assert_eq!(client.get_invoice(&memo).received_stroops, 1000);
    }

    #[test]
    fn legacy_fallback_after_modern_op_same_tx_rejected() {
        let (env, _cid, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-LEG001");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Legacy Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        client.record_payment(&operator, &memo, &pay(&env, "tx-same", "op-1", 400));
        let err = client
            .try_record_payment(&operator, &memo, &pay(&env, "tx-same", "", 400))
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::DuplicatePayment);
        assert_eq!(client.get_invoice(&memo).received_stroops, 400);
    }

    #[test]
    fn attacker_with_own_signature_cannot_call_any_write() {
        let (env, _cid, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-ATK001");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "Attack Co"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );

        // The attacker controls and signs with their own address, but it is
        // not the constructor-configured operator.
        let attacker = Address::generate(&env);
        let err = client
            .try_record_payment(&attacker, &memo, &pay(&env, "tx-atk", "op-atk", 500))
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::Unauthorized);

        let err = client
            .try_record_invoice_hash(&attacker, &memo, &String::from_str(&env, "atk-hash"))
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::Unauthorized);

        let err = client
            .try_record_report_hash(&attacker, &memo, &String::from_str(&env, "atk-report"))
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::Unauthorized);

        let new_memo = String::from_str(&env, "SF-ATK002");
        let err = client
            .try_register_invoice(
                &attacker, &merchant, &new_memo, &String::from_str(&env, "Attack Co"),
                &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
            )
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::Unauthorized);

        let inv = client.get_invoice(&memo);
        assert_eq!(inv.received_stroops, 0);
        assert_eq!(inv.payment_operation_ids.len(), 0);
        assert_eq!(client.get_invoice_hash(&memo), String::from_str(&env, ""));
        assert_eq!(client.get_report_hash(&memo), String::from_str(&env, ""));
        assert!(client.try_get_invoice(&new_memo).is_err());
    }

    fn event_symbols(env: &Env, topics: &Vec<soroban_sdk::Val>) -> (Symbol, Symbol) {
        (
            topics.get(0).unwrap().try_into_val(env).unwrap(),
            topics.get(1).unwrap().try_into_val(env).unwrap(),
        )
    }

    #[test]
    fn register_emits_event_and_extends_storage_ttls() {
        let (env, contract_id, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-EVTREG");
        let customer_hash = String::from_str(&env, "salted-hash");
        client.register_invoice(
            &operator, &merchant, &memo, &customer_hash,
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );

        let events = env.events().all();
        assert_eq!(events.len(), 1);
        let (emitter, topics, data) = events.get(0).unwrap();
        assert_eq!(emitter, contract_id);
        assert_eq!(topics.len(), 2);
        assert_eq!(
            event_symbols(&env, &topics),
            (
                Symbol::new(&env, "register_invoice"),
                Symbol::new(&env, "invoice"),
            )
        );
        let payload: (String, Address, u128) = data.try_into_val(&env).unwrap();
        assert_eq!(payload.0, memo);
        assert_eq!(payload.1, merchant);
        assert_eq!(payload.2, 1000);

        let invoice_key = (Symbol::new(&env, "invoice"), memo.clone());
        let (instance_ttl, invoice_ttl) = env.as_contract(&contract_id, || {
            (
                env.storage().instance().get_ttl(),
                env.storage().persistent().get_ttl(&invoice_key),
            )
        });
        assert!(instance_ttl >= INSTANCE_TTL_THRESHOLD);
        assert!(instance_ttl >= INSTANCE_TTL_EXTEND_TO - 1);
        assert!(invoice_ttl >= PERSISTENT_TTL_THRESHOLD);
        assert!(invoice_ttl >= PERSISTENT_TTL_EXTEND_TO - 1);
    }

    #[test]
    fn payment_and_hash_commits_emit_events_and_extend_ttls() {
        let (env, contract_id, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-EVTPAY");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "salted-hash"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        assert_eq!(env.events().all().len(), 1);
        client.record_payment(&operator, &memo, &pay(&env, "tx-evt", "op-evt", 400));

        let events = env.events().all();
        assert_eq!(events.len(), 1);
        let (_, payment_topics, payment_data) = events.get(0).unwrap();
        assert_eq!(
            event_symbols(&env, &payment_topics),
            (
                Symbol::new(&env, "record_payment"),
                Symbol::new(&env, "payment"),
            )
        );
        let payment_payload: (String, String, u128, u128) =
            payment_data.try_into_val(&env).unwrap();
        assert_eq!(payment_payload.0, memo);
        assert_eq!(payment_payload.1, String::from_str(&env, "op-evt"));
        assert_eq!(payment_payload.2, 400);
        assert_eq!(payment_payload.3, 400);

        let invoice_hash = String::from_str(&env, "invoice-hash-evt");
        client.record_invoice_hash(&operator, &memo, &invoice_hash);
        let events = env.events().all();
        assert_eq!(events.len(), 1);
        let (_, inv_hash_topics, inv_hash_data) = events.get(0).unwrap();
        assert_eq!(
            event_symbols(&env, &inv_hash_topics),
            (
                Symbol::new(&env, "record_invoice_hash"),
                Symbol::new(&env, "hash_commit"),
            )
        );
        let inv_hash_payload: (String, String) = inv_hash_data.try_into_val(&env).unwrap();
        assert_eq!(inv_hash_payload.0, memo);
        assert_eq!(inv_hash_payload.1, invoice_hash);

        let report_hash = String::from_str(&env, "report-hash-evt");
        client.record_report_hash(&operator, &memo, &report_hash);
        let events = env.events().all();
        assert_eq!(events.len(), 1);
        let (_, rep_hash_topics, rep_hash_data) = events.get(0).unwrap();
        assert_eq!(
            event_symbols(&env, &rep_hash_topics),
            (
                Symbol::new(&env, "record_report_hash"),
                Symbol::new(&env, "hash_commit"),
            )
        );
        let rep_hash_payload: (String, String) = rep_hash_data.try_into_val(&env).unwrap();
        assert_eq!(rep_hash_payload.0, memo);
        assert_eq!(rep_hash_payload.1, report_hash);

        let invoice_key = (Symbol::new(&env, "invoice"), memo.clone());
        let invoice_hash_key = (Symbol::new(&env, "invoice_hash"), memo.clone());
        let report_hash_key = (Symbol::new(&env, "report_hash"), memo.clone());
        let (instance_ttl, invoice_ttl, inv_hash_ttl, rep_hash_ttl) =
            env.as_contract(&contract_id, || {
                (
                    env.storage().instance().get_ttl(),
                    env.storage().persistent().get_ttl(&invoice_key),
                    env.storage().persistent().get_ttl(&invoice_hash_key),
                    env.storage().persistent().get_ttl(&report_hash_key),
                )
            });
        assert!(instance_ttl >= INSTANCE_TTL_EXTEND_TO - 1);
        assert!(invoice_ttl >= PERSISTENT_TTL_EXTEND_TO - 1);
        assert!(inv_hash_ttl >= PERSISTENT_TTL_EXTEND_TO - 1);
        assert!(rep_hash_ttl >= PERSISTENT_TTL_EXTEND_TO - 1);
    }

    #[test]
    fn rejected_writes_emit_no_events() {
        let (env, _cid, client, operator, merchant) = setup();
        env.mock_all_auths();
        let memo = String::from_str(&env, "SF-EVTNO");
        client.register_invoice(
            &operator, &merchant, &memo, &String::from_str(&env, "salted-hash"),
            &1000u128, &Asset::NativeXlm, &1_800_000_000u64,
        );
        assert_eq!(env.events().all().len(), 1);
        client.record_payment(&operator, &memo, &pay(&env, "tx-1", "op-1", 250));
        assert_eq!(env.events().all().len(), 1);
        assert!(client
            .try_record_payment(&operator, &memo, &pay(&env, "tx-1", "op-1", 250))
            .is_err());
        assert_eq!(env.events().all().len(), 0);
        let attacker = Address::generate(&env);
        assert!(client
            .try_record_invoice_hash(&attacker, &memo, &String::from_str(&env, "bad"))
            .is_err());
        assert_eq!(env.events().all().len(), 0);
    }
}
