-- Billing & Payouts schema (context/03 §5). Owned exclusively by services/billing (database billing_db).
-- Idempotent: applied at startup by app/repo/sql.py when any object is missing; safe to re-run.
-- Other services' ids (policy_id, claim_id, owner_user_id) are plain UUID references: no foreign keys.

CREATE TABLE IF NOT EXISTS invoices (
  id             UUID PRIMARY KEY,
  policy_id      UUID        NOT NULL UNIQUE,            -- idempotency key; reference into Policy
  owner_user_id  UUID        NOT NULL,
  amount_inr     BIGINT      NOT NULL CHECK (amount_inr > 0),
  status         TEXT        NOT NULL CHECK (status IN ('OPEN','PAID','VOID')),
  due_date       DATE        NOT NULL,                   -- created date + 14 days
  paid_at        TIMESTAMPTZ NULL,
  policy_synced  BOOLEAN     NOT NULL DEFAULT FALSE,     -- true once Policy confirmed activation
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'PAID') = (paid_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_invoices_owner ON invoices (owner_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payments (
  id            UUID PRIMARY KEY,
  invoice_id    UUID        NOT NULL REFERENCES invoices(id),
  amount_inr    BIGINT      NOT NULL CHECK (amount_inr > 0),
  status        TEXT        NOT NULL CHECK (status IN ('SUCCEEDED','FAILED')),
  method_type   TEXT        NOT NULL CHECK (method_type = 'CARD'),
  token_last4   TEXT        NOT NULL,                    -- last 4 chars of token only
  failure_code  TEXT        NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_payments_invoice ON payments (invoice_id);

CREATE TABLE IF NOT EXISTS payouts (
  id             UUID PRIMARY KEY,
  claim_id       UUID        NOT NULL UNIQUE,            -- idempotency key; reference into Claims
  policy_id      UUID        NOT NULL,
  owner_user_id  UUID        NOT NULL,
  amount_inr     BIGINT      NOT NULL CHECK (amount_inr > 0),
  status         TEXT        NOT NULL CHECK (status IN ('PENDING','PAID')),
  paid_at        TIMESTAMPTZ NULL,
  claim_synced   BOOLEAN     NOT NULL DEFAULT FALSE,     -- true once Claims confirmed PAID
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'PAID') = (paid_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_payouts_owner ON payouts (owner_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ledger_entries (               -- append-only double-entry ledger
  seq           BIGSERIAL PRIMARY KEY,
  id            UUID        NOT NULL UNIQUE,
  txn_id        UUID        NOT NULL,
  account       TEXT        NOT NULL CHECK (account IN ('CASH','PREMIUM_REVENUE','CLAIMS_EXPENSE')),
  direction     TEXT        NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  amount_inr    BIGINT      NOT NULL CHECK (amount_inr > 0),
  ref_type      TEXT        NOT NULL CHECK (ref_type IN ('INVOICE','PAYOUT')),
  ref_id        UUID        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_ledger_txn ON ledger_entries (txn_id);
CREATE INDEX IF NOT EXISTS ix_ledger_ref ON ledger_entries (ref_type, ref_id);

-- Immutability: any UPDATE or DELETE on a ledger row raises (03 §5 ledger invariants).
CREATE OR REPLACE FUNCTION ledger_entries_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS trg_ledger_entries_immutable ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_immutable();
