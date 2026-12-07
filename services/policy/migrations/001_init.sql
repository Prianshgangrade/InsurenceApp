-- Policy service schema (context/03 §2). Idempotent: safe to apply on every startup.
-- EXPIRED is never stored for quotes or policies; it is derived at read time (02 §2, 04 §2).

CREATE TABLE IF NOT EXISTS quotes (
  id                    UUID PRIMARY KEY,
  owner_user_id         UUID        NOT NULL,
  status                TEXT        NOT NULL CHECK (status IN ('QUOTED','DECLINED','CONVERTED')),
  product_type          TEXT        NOT NULL CHECK (product_type IN ('AUTO','HEALTH','HOME')),
  applicant_age         SMALLINT    NOT NULL CHECK (applicant_age BETWEEN 18 AND 99),
  prior_claims_count    SMALLINT    NOT NULL CHECK (prior_claims_count BETWEEN 0 AND 10),
  coverage_amount_inr   BIGINT      NOT NULL CHECK (coverage_amount_inr > 0),
  deductible_inr        BIGINT      NOT NULL CHECK (deductible_inr >= 0),
  risk_attributes       JSONB       NOT NULL,
  assessment_id         UUID        NOT NULL,
  risk_score            SMALLINT    NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
  risk_tier             TEXT        NOT NULL CHECK (risk_tier IN ('LOW','MEDIUM','HIGH','VERY_HIGH')),
  decision              TEXT        NOT NULL CHECK (decision IN ('APPROVED','DECLINED')),
  annual_premium_inr    BIGINT      NULL CHECK (annual_premium_inr > 0),
  expires_at            TIMESTAMPTZ NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((decision = 'DECLINED') = (annual_premium_inr IS NULL)),
  CHECK (decision = 'APPROVED' OR status = 'DECLINED')
);
CREATE INDEX IF NOT EXISTS ix_quotes_owner ON quotes (owner_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS policies (
  id                    UUID PRIMARY KEY,
  quote_id              UUID        NOT NULL UNIQUE REFERENCES quotes(id),
  owner_user_id         UUID        NOT NULL,
  product_type          TEXT        NOT NULL CHECK (product_type IN ('AUTO','HEALTH','HOME')),
  status                TEXT        NOT NULL CHECK (status IN ('PENDING_PAYMENT','ACTIVE','CANCELLED')),
  coverage_amount_inr   BIGINT      NOT NULL CHECK (coverage_amount_inr > 0),
  deductible_inr        BIGINT      NOT NULL CHECK (deductible_inr >= 0),
  annual_premium_inr    BIGINT      NOT NULL CHECK (annual_premium_inr > 0),
  risk_score            SMALLINT    NOT NULL,
  risk_tier             TEXT        NOT NULL,
  invoice_id            UUID        NOT NULL,
  start_date            DATE        NULL,
  end_date              DATE        NULL,
  cancelled_at          TIMESTAMPTZ NULL,
  cancel_reason         TEXT        NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((start_date IS NULL) = (end_date IS NULL)),
  CHECK (end_date IS NULL OR end_date = start_date + 364)
);
CREATE INDEX IF NOT EXISTS ix_policies_owner  ON policies (owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_policies_status ON policies (status);
