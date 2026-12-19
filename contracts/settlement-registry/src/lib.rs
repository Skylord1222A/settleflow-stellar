#![no_std]
//! SettleFlow Intelligence — settlement registry (Stellar Soroban contract).
//!
//! Deployed to Soroban TESTNET in Step 3 (see README for the contract ID and
//! tx hashes). Deterministic, not AI — same rules as the Node engine:
//!   - A merchant registers an invoice on-chain keyed by its SF-XXXXXX memo.
//!   - The off-chain watcher (Horizon) records payment attestations here;
//!     duplicates are rejected by tx id, so each transaction counts once.
//!   - Status is recomputed from the recorded payments, never stored as a
//!     free-floating claim.
//!   - The sha256 of the canonical off-chain invoice record and of the
//!     canonical settlement report are committed on-chain (record_*_hash)
//!     and can be read back (get_*_hash) to verify the off-chain state.
//!
//! All amounts are u128 stroops (7 decimals, like Stellar).

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, vec, Env, String, Symbol, Vec};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Error {
    /// Invoice with this memo code already exists.
    InvoiceAlreadyExists = 1,
    /// No invoice with this memo code.
    InvoiceNotFound = 2,
    /// Payment (transaction hash) already recorded — duplicates count once.
    DuplicatePayment = 3,
    /// Asset does not match the invoice asset.
    AssetMismatch = 4,
    /// Amount not positive.
    InvalidAmount = 5,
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
    pub customer: String,
    /// Invoice total in stroops (7 decimals).
    pub amount_stroops: u128,
    pub asset: Asset,
    pub due_date: u64,
    /// Recorded payment transaction hashes, in order.
    pub payment_tx_ids: Vec<String>,
    /// Sum of recorded payment amounts in stroops.
    pub received_stroops: u128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payment {
    pub tx_id: String,
    pub from: String,
    pub amount_stroops: u128,
    pub asset: Asset,
}

#[contracttype]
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
    /// Register an invoice. Fails if the memo code is taken.
    pub fn register_invoice(
        env: Env,
        memo_code: String,
        customer: String,
        amount_stroops: u128,
        asset: Asset,
        due_date: u64,
    ) -> Result<Invoice, Error> {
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
            amount_stroops,
            asset,
            due_date,
            payment_tx_ids: vec![&env],
            received_stroops: 0,
        };
        env.storage().persistent().set(&key, &invoice);
        Ok(invoice)
    }

    /// Record a payment attestation from the off-chain Horizon watcher.
    /// Idempotent by tx_id: a duplicate transaction is counted once and
    /// rejected with DuplicatePayment.
    pub fn record_payment(
        env: Env,
        memo_code: String,
        payment: Payment,
    ) -> Result<Invoice, Error> {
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
        if invoice.payment_tx_ids.contains(&payment.tx_id) {
            return Err(Error::DuplicatePayment);
        }

        invoice.payment_tx_ids.push_back(payment.tx_id);
        invoice.received_stroops = invoice
            .received_stroops
            .checked_add(payment.amount_stroops)
            .ok_or(Error::InvalidAmount)?;
        env.storage().persistent().set(&key, &invoice);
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
    /// Requires the invoice to exist on-chain. Overwrites allowed so the
    /// commitment can be updated if the off-chain record changes.
    pub fn record_invoice_hash(env: Env, memo_code: String, invoice_hash: String) -> Result<(), Error> {
        require_invoice(&env, &memo_code)?;
        env.storage()
            .persistent()
            .set(&invoice_hash_key(&env, &memo_code), &invoice_hash);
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
    /// for this invoice. Requires the invoice to exist on-chain.
    pub fn record_report_hash(env: Env, memo_code: String, report_hash: String) -> Result<(), Error> {
        require_invoice(&env, &memo_code)?;
        env.storage()
            .persistent()
            .set(&report_hash_key(&env, &memo_code), &report_hash);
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

fn require_invoice(env: &Env, memo_code: &String) -> Result<(), Error> {
    if env.storage().persistent().has(&invoice_key(env, memo_code)) {
        Ok(())
    } else {
        Err(Error::InvoiceNotFound)
    }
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

// NOTE (honest limits): testnet only. No users, no revenue, no real value.
// Matching is deterministic rule-based, not AI. The contract is a registry
// and attestation log — it does not custody funds or move value.
