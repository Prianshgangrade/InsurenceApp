// Stand-alone fake gateway on http://localhost:8000 for the browser smoke run (`npm run mock:gateway`).
// Reference implementation of context/02 only - the real services are NOT involved.
import { createServer } from "node:http";
import { createFakeGateway } from "./fakeGateway.ts";

const PORT = Number(process.env.PORT ?? 8000);
const ORIGIN = process.env.CORS_ORIGIN ?? "http://localhost:5173";
const gateway = createFakeGateway();

const server = createServer(async (req, res) => {
  const cors = {
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Request-Id",
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Expose-Headers": "X-Request-Id",
    Vary: "Origin",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const request = new Request(`http://localhost:${PORT}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" || body.length === 0 ? undefined : body,
  });
  const response = await gateway.handle(request);
  const out: Record<string, string> = { ...cors };
  response.headers.forEach((v, k) => (out[k] = v));
  res.writeHead(response.status, out).end(Buffer.from(await response.arrayBuffer()));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`fake gateway listening on http://127.0.0.1:${PORT}/api/v1  (CORS ${ORIGIN})`);
});
