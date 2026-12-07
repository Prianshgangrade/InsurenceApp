-- Plan catalog (context/03 section 2, 02 section 2.1). Idempotent: safe to apply on every startup.
-- Applied independently of 001_init.sql so an existing policy_db gets the new table on its next start.

CREATE TABLE IF NOT EXISTS plans (
  id                   UUID PRIMARY KEY,
  product_type         TEXT        NOT NULL CHECK (product_type IN ('AUTO','HEALTH','HOME')),
  name                 TEXT        NOT NULL,
  tagline              TEXT        NOT NULL DEFAULT '',
  description          TEXT        NOT NULL DEFAULT '',
  min_coverage_inr     BIGINT      NOT NULL CHECK (min_coverage_inr > 0),
  max_coverage_inr     BIGINT      NOT NULL,
  indicative_rate_bps  INTEGER     NOT NULL CHECK (indicative_rate_bps BETWEEN 10 AND 2000),
  benefits             JSONB       NOT NULL DEFAULT '[]',
  exclusions           JSONB       NOT NULL DEFAULT '[]',
  tags                 JSONB       NOT NULL DEFAULT '[]',
  status               TEXT        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (min_coverage_inr < max_coverage_inr)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_plans_name ON plans (product_type, lower(name));

CREATE INDEX IF NOT EXISTS ix_plans_product ON plans (product_type, status);
