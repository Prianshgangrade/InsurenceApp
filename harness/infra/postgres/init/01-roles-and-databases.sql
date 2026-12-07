-- Runs once, as the superuser, on an empty data volume. LOCAL DEV ONLY credentials.
-- One database + one owning login per service. PUBLIC is stripped of CONNECT so a service login
-- cannot open another service's database (context/CLAUDE.md "Database-per-service").

CREATE ROLE policy_svc  LOGIN PASSWORD 'policy_pw';
CREATE ROLE billing_svc LOGIN PASSWORD 'billing_pw';

CREATE DATABASE policy_db  OWNER policy_svc;
CREATE DATABASE billing_db OWNER billing_svc;

REVOKE ALL ON DATABASE policy_db  FROM PUBLIC;
REVOKE ALL ON DATABASE billing_db FROM PUBLIC;
GRANT CONNECT ON DATABASE policy_db  TO policy_svc;
GRANT CONNECT ON DATABASE billing_db TO billing_svc;
