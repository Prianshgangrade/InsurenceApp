// Browser-side copy of the assistant's PII redaction (context/04 section 6.8), so raw PII never leaves the input box:
// not into the URL / browser history, not onto the screen, not over the network. The service redacts again (defence in
// depth); this must stay in step with services/rag/app/domain/redact.py.
const RULES: [string, RegExp][] = [
  ["EMAIL", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ["CARD", /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g],
  ["AADHAAR", /(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)/g],
  ["PAN", /(?<![A-Za-z0-9])[A-Za-z]{5}\d{4}[A-Za-z](?![A-Za-z0-9])/g],
  ["PHONE", /(?<!\d)(?:\+?91[ -]?|0)?[6-9]\d{9}(?!\d)/g],
];
const ORDER = RULES.map(([k]) => k);

export function redact(text: string): { text: string; kinds: string[] } {
  const kinds: string[] = [];
  let out = text;
  for (const [kind, re] of RULES) {
    if (new RegExp(re.source, re.flags).test(out)) kinds.push(kind);
    out = out.replace(re, `[${kind}]`);
  }
  return { text: out, kinds };
}

/** Union of redaction kinds from several sources, in the contracted order. */
export function mergeKinds(...lists: string[][]): string[] {
  const all = new Set(lists.flat());
  return ORDER.filter((k) => all.has(k));
}
