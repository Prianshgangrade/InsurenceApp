/** CLM-001: GET /health (02 §0.1). */

import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { InMemoryClaimsRepository } from "../src/repo/memory.js";
import { MongoClaimsRepository } from "../src/repo/mongo.js";
import { BACKENDS, ISO_MS_Z, LIVE_URL, makeDeps, useBackend } from "./support/harness.js";

describe.each(BACKENDS)("%s", (backend) => {
  const ctx = useBackend(backend);

  it("CLM-001: 200 Health{service:'claims', status UP, checks.mongo UP}, no X-Internal-Key needed", async () => {
    const res = await request(ctx().app).get("/health");
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["checks", "service", "status", "time", "version"]);
    expect(res.body).toMatchObject({ service: "claims", status: "UP", version: "1.0.0", checks: { mongo: "UP" } });
    expect(res.body.time).toMatch(ISO_MS_Z);
    expect(res.headers["x-request-id"]).toBeTruthy();
  });
});

describe("health when Mongo is down", () => {
  it("CLM-001: 503 DOWN (not an error envelope) when the store does not answer", async () => {
    const repo = new InMemoryClaimsRepository();
    repo.up = false;
    const res = await request(createApp(makeDeps(repo).deps)).get("/health");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ service: "claims", status: "DOWN", version: "1.0.0", checks: { mongo: "DOWN" } });
    expect(res.body.error).toBeUndefined();
  });

  it("CLM-001: a hanging ping is cut off by the health timeout -> 503 quickly", async () => {
    class HangingRepo extends InMemoryClaimsRepository {
      override ping(): Promise<boolean> {
        return new Promise<boolean>(() => {});
      }
    }
    const hanging = new HangingRepo();
    const started = Date.now();
    const res = await request(createApp(makeDeps(hanging, { healthTimeoutMs: 200 }).deps)).get("/health");
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("CLM-001: real MongoClaimsRepository against an unreachable server -> 503 within the 2 s gateway budget", async () => {
    const repo = MongoClaimsRepository.fromUrl("mongodb://127.0.0.1:1/claims_db?serverSelectionTimeoutMS=500");
    try {
      const started = Date.now();
      const res = await request(createApp(makeDeps(repo, { healthTimeoutMs: 1500 }).deps)).get("/health");
      expect(res.status).toBe(503);
      expect(res.body.checks).toEqual({ mongo: "DOWN" });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await repo.close();
    }
  });

  it("CLM-001: index bootstrap deferred at startup is completed by /health once Mongo is back", async () => {
    const repo = new InMemoryClaimsRepository();
    repo.up = false;
    const app = createApp(makeDeps(repo).deps);
    expect((await request(app).get("/health")).status).toBe(503);
    expect(app.healthState.bootstrapped).toBe(false);
    repo.up = true;
    expect((await request(app).get("/health")).status).toBe(200);
    expect(app.healthState.bootstrapped).toBe(true);
    expect(repo.bootstrapCalls).toBe(1);
  });

  it.runIf(Boolean(LIVE_URL))("CLM-001: live Mongo via the production factory -> 200 UP", async () => {
    const repo = MongoClaimsRepository.fromUrl(LIVE_URL as string);
    try {
      const res = await request(createApp(makeDeps(repo, { healthTimeoutMs: 1500 }).deps)).get("/health");
      expect(res.status).toBe(200);
      expect(res.body.checks).toEqual({ mongo: "UP" });
    } finally {
      await repo.close();
    }
  });
});
