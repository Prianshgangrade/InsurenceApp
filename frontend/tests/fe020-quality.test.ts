import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
/** Comments may legitimately mention "paise" or "/internal" (to forbid them); only code counts. */
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:'"`])\/\/.*$/gm, "$1");
const files: { path: string; text: string; code: string }[] = [];
(function walk(dir: string) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.(ts|tsx)$/.test(name)) {
      const text = readFileSync(full, "utf8");
      files.push({ path: relative(SRC, full).replace(/\\/g, "/"), text, code: stripComments(text) });
    }
  }
})(SRC);

const offenders = (re: RegExp, allow: string[] = []) =>
  files.filter((f) => !allow.includes(f.path) && re.test(f.code)).map((f) => f.path);

// `npm run typecheck && npm run lint && npm run build` is what FE-020 is verified by; these checks guard the
// architectural rules in CLAUDE.md that tsc and eslint cannot see.
describe("frontend quality rules", () => {
  it("FE-020: the SPA only talks to the gateway - one fetch call site, no backend ports, no internal routes", () => {
    expect(offenders(/\bfetch\s*\(/)).toEqual(["api/client.ts"]);
    expect(offenders(/localhost:800[1-5]|127\.0\.0\.1:800[1-5]/)).toEqual([]);
    expect(offenders(/\/internal\b|X-Internal-Key|INTERNAL_API_KEY|_SERVICE_URL|_DATABASE_URL/i)).toEqual([]);
    const client = files.find((f) => f.path === "api/client.ts")!.text;
    expect(client).toContain('"http://localhost:8000/api/v1"'); // default VITE_API_BASE_URL (context/01 section 7)
  });

  it("FE-020: the token lives only in localStorage['access_token'] behind the API client", () => {
    expect(offenders(/localStorage/, ["api/client.ts"])).toEqual([]);
    expect(offenders(/sessionStorage|document\.cookie/)).toEqual([]);
    expect(files.find((f) => f.path === "api/client.ts")!.text).toContain('TOKEN_KEY = "access_token"');
  });

  it("FE-020: money is whole rupees - no cents/paise, no float parsing of amounts", () => {
    expect(offenders(/_cents\b|\bpaise\b|parseFloat|Number\.parseFloat/i)).toEqual([]);
    expect(offenders(/new Intl\.NumberFormat/)).toEqual(["lib/format.ts"]); // one formatter, at the UI edge
    const fmt = files.find((f) => f.path === "lib/format.ts")!.text;
    expect(fmt).toContain('"en-IN"');
    expect(fmt).toContain('currency: "INR"');
    expect(fmt).toContain("maximumFractionDigits: 0");
  });

  it("FE-020: every amount field in the contract types is a *_inr rupee field", () => {
    const types = files.find((f) => f.path === "api/types.ts")!.text;
    const amountish = [...types.matchAll(/^\s+(\w*(?:amount|premium|deductible|position|collected|paid|payouts|invoices)\w*)\??:/gm)]
      .map((m) => m[1])
      .filter((n) => !n.endsWith("_at") && n !== "premium_breakdown"); // timestamps; the bps breakdown object
    expect(amountish.length).toBeGreaterThan(10);
    expect(amountish.filter((n) => !n.endsWith("_inr"))).toEqual([]);
  });

  it("FE-020: the package exposes the scripts the quality gate runs", () => {
    const pkg = JSON.parse(readFileSync(join(SRC, "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
    for (const s of ["lint", "typecheck", "test", "build"]) expect(pkg.scripts[s]).toBeTruthy();
    expect(pkg.scripts.test).toContain("vitest run"); // non-watch, as quality_gate.sh requires
  });
});
