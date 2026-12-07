// GET /health (gateway's own) and GET /api/v1/system/health (ADMIN aggregate), context/02 sections 0.1 and 1.
import type { RequestHandler } from "express";
import type { HealthProbe } from "../clients/healthProbe";
import { aggregateSystemHealth, gatewayHealth, type ServiceHealth } from "../domain/health";
import { SERVICE_NAMES, type ServiceName } from "../domain/types";
import { locals } from "./pipeline";

export function healthHandler(now: () => Date): RequestHandler {
  return (_req, res) => {
    res.status(200).json(gatewayHealth(now()));
  };
}

function portOf(baseUrl: string): number {
  const u = new URL(baseUrl);
  return u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
}

export interface SystemHealthDeps {
  gatewayPort: number;
  services: Record<ServiceName, string>;
  timeoutMs: number;
  probe: HealthProbe;
  now: () => Date;
}

/** Always 200; probes the five services in parallel (2 s each); gateway itself is UP because it is answering. */
export function systemHealthHandler(deps: SystemHealthDeps): RequestHandler {
  return async (_req, res) => {
    const requestId = locals(res).requestId;
    const probed = await Promise.all(
      SERVICE_NAMES.map(async (name): Promise<ServiceHealth> => {
        const r = await deps.probe(deps.services[name], deps.timeoutMs, requestId);
        return { name, port: portOf(deps.services[name]), status: r.status, latency_ms: r.latency_ms };
      }),
    );
    const self: ServiceHealth = { name: "gateway", port: deps.gatewayPort, status: "UP", latency_ms: 0 };
    res.status(200).json(aggregateSystemHealth([self, ...probed], deps.now()));
  };
}
