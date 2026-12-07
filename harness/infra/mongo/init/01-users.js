// Runs once (mongosh, root auth) on an empty data volume. LOCAL DEV ONLY credentials.
// One database + one readWrite user per service; each user exists only in its own database,
// so claims_svc cannot touch notify_db and vice versa (context/CLAUDE.md "Database-per-service").

db.getSiblingDB("claims_db").createUser({
  user: "claims_svc",
  pwd: "claims_pw",
  roles: [{ role: "readWrite", db: "claims_db" }],
});

db.getSiblingDB("notify_db").createUser({
  user: "notify_svc",
  pwd: "notify_pw",
  roles: [{ role: "readWrite", db: "notify_db" }],
});
