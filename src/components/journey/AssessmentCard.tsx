// The ADMIN's view of the model's recommendation on a claim (context/02 section 8.1, 04 section 6.9). It is advice only:
// nothing here approves, rejects or pays. The verdict, the clauses it cites, the document findings (each file can be
// opened) and the warnings are shown next to the existing decision controls, and the admin decides.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../../api/endpoints.ts";
import type { Claim, ClaimAssessment, UUID, WarningCode } from "../../api/types.ts";
import { formatDate, formatInr } from "../../lib/format.ts";
import { Badge, Button, Card, ErrorNotice, LoadingBlock, Notice, Spinner, StatusBadge, tableClasses as t } from "../ui.tsx";

const POLL_MS = 3000;

function warningText(w: ClaimAssessment["warnings"][number], a: ClaimAssessment): string {
  const text: Record<WarningCode, string> = {
    MISSING_DOCUMENTS: "Some of the documents the policy requires are missing.",
    DOCUMENT_NEEDS_ATTENTION: "At least one document needs attention (unreadable or not the document asked for).",
    AMOUNT_NOT_SUPPORTED:
      a.documented_amount_inr === null
        ? "The documents do not support the amount claimed."
        : `Claimed ${formatInr(a.claimed_amount_inr)}, but the documents support ${formatInr(a.documented_amount_inr)}.`,
    NO_REQUIRED_DOCUMENTS: "The policy's terms list no required documents for this claim.",
    NO_WORDING: "No policy wording was in force when this policy started, so there was nothing to assess against.",
    CITATION_UNVERIFIED: "The model's reasons could not be tied to a clause of the policy, so this is left for your review.",
    NO_MODEL: "No AI model is configured; the documents were analysed without one.",
    INJECTION_SUSPECTED: "The claim description looks like an attempt to instruct the AI system, so the model was not asked; please read it yourself.",
  };
  return text[w.code] ?? w.message;
}

/** Fetches one stored claim document and shows it: an image or a PDF. Object URLs are revoked on close. */
function FilePreviewDialog({ submissionId, code, title, onClose }: Readonly<{ submissionId: UUID; code: string; title: string; onClose: () => void }>) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [file, setFile] = useState<{ url: string; type: string } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    api.rag
      .claimDocumentBlob(submissionId, code)
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setFile({ url: objectUrl, type: blob.type });
      })
      .catch((e: unknown) => alive && setError(e));
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [submissionId, code]);

  return (
    <div className="animate-fade-in fixed inset-0 z-40 flex items-center justify-center bg-slate-900/60 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`Document: ${title}`} className="animate-slide-up max-h-[92vh] w-full max-w-4xl overflow-auto rounded-2xl bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-start justify-between gap-3">
          <h3 className="text-lg font-semibold text-slate-900">{title}</h3>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
        {error !== null && <ErrorNotice error={error} title="We couldn't open this document" />}
        {error === null && file === null && <LoadingBlock label="Loading document…" rows={2} />}
        {file?.type.startsWith("image/") && <img src={file.url} alt={title} className="mx-auto max-h-[70vh] rounded-lg border border-slate-200" />}
        {file?.type === "application/pdf" && <iframe title={title} src={file.url} className="h-[70vh] w-full rounded-lg border border-slate-200" />}
        {file && !file.type.startsWith("image/") && file.type !== "application/pdf" && (
          <a href={file.url} download className="text-teal-700 underline">
            Download the file
          </a>
        )}
      </div>
    </div>
  );
}

function Ready({ a, onView }: Readonly<{ a: ClaimAssessment; onView: (code: string, label: string) => void }>) {
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        {a.verdict && <StatusBadge value={a.verdict} />}
        <span className="text-sm font-medium text-slate-600">Recommendation only — you decide</span>
      </div>
      {a.summary && <p className="text-sm text-slate-800">{a.summary}</p>}

      {a.warnings.length > 0 && (
        <ul aria-label="Warnings" className="space-y-2">
          {a.warnings.map((w) => (
            <li key={w.code}>
              <Notice tone="warning">{warningText(w, a)}</Notice>
            </li>
          ))}
        </ul>
      )}

      {a.reasons.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-900">Reasons, with the clauses they rest on</h3>
          <ul aria-label="Reasons" className="space-y-3">
            {a.reasons.map((r) => (
              <li key={r.finding} className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
                <p className="text-slate-900">{r.finding}</p>
                <ul className="mt-1.5 space-y-0.5">
                  {r.clauses.map((c) => (
                    <li key={c.chunk_id} className="text-xs text-slate-600">
                      {c.title} v{c.version} · {c.section}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}

      {a.document_findings.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-900">Documents</h3>
          <div className={t.wrap}>
            <table aria-label="Document findings" className={t.table}>
              <thead>
                <tr>
                  {["Document", "Status", "Finding", ""].map((h, i) => (
                    <th key={h || `col-${i}`} scope="col" className={t.th}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {a.document_findings.map((f) => (
                  <tr key={f.requirement_code} className={t.row}>
                    <td className={t.td}>{f.label}</td>
                    <td className={t.td}>{f.present && f.status ? <StatusBadge value={f.status} /> : <Badge tone="red">Missing</Badge>}</td>
                    <td className={t.td}>{f.finding}</td>
                    <td className={t.td}>
                      {f.present && a.submission_id && (
                        <Button variant="secondary" size="sm" aria-label={`View file for ${f.label}`} onClick={() => onView(f.requirement_code, f.label)}>
                          View file
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="rounded-xl bg-slate-50 p-3 text-sm text-slate-700">
        <p>
          If you approve, the most payable is <strong className="text-slate-900">{formatInr(a.max_payable_inr)}</strong>.
        </p>
        <p className="mt-1 text-xs text-slate-500">
          {a.wording
            ? `Based on ${a.wording.title} · version ${a.wording.version} · as of ${formatDate(a.wording.as_of)}`
            : "No policy wording was applied."}
          {" · "}
          {a.assessor === "foundry" ? "Assessed by an AI model" : "No model configured"}
        </p>
      </div>
    </div>
  );
}

/** The model's verdict as a small badge, for lists and summaries. Shares the card's query (same key), so on the claim
 * page it costs no extra request. Advice only: it never decides anything. */
export function RecommendationBadge({ claimId }: Readonly<{ claimId: UUID }>) {
  const assessment = useQuery({
    queryKey: ["claim-assessment", claimId],
    queryFn: () => api.rag.claimAssessment(claimId),
    staleTime: 30_000,
  });
  const a = assessment.data;
  if (assessment.isPending) return <span className="text-slate-400">…</span>;
  if (assessment.isError || !a) return <span className="text-sm text-slate-500">Not assessed</span>;
  if (a.state === "RUNNING") return <span className="text-sm text-slate-500">Assessing…</span>;
  if (a.state === "FAILED" || !a.verdict) return <span className="text-sm text-slate-500">Unavailable</span>;
  return <StatusBadge value={a.verdict} />;
}

export function AssessmentCard({ claim }: Readonly<{ claim: Pick<Claim, "id"> }>) {
  const queryClient = useQueryClient();
  const key = ["claim-assessment", claim.id];
  const [viewing, setViewing] = useState<{ code: string; label: string } | null>(null);

  const assessment = useQuery({
    queryKey: key,
    queryFn: () => api.rag.claimAssessment(claim.id),
    // Poll only while Rag is still working on it.
    refetchInterval: (q) => (q.state.data?.state === "RUNNING" ? POLL_MS : false),
  });
  const run = useMutation({
    mutationFn: () => api.claims.runAssessment(claim.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });

  const data = assessment.data;
  const runButton = (label: string) => (
    <Button size="sm" variant="secondary" loading={run.isPending} onClick={() => run.mutate()}>
      {label}
    </Button>
  );

  let body;
  if (assessment.isPending) body = <LoadingBlock label="Loading assessment…" rows={2} />;
  else if (assessment.isError) body = <ErrorNotice error={assessment.error} />;
  else if (data === null || data === undefined)
    body = (
      <div className="space-y-3">
        <p className="text-sm text-slate-600">No assessment yet.</p>
        {runButton("Run assessment")}
      </div>
    );
  else if (data.state === "RUNNING")
    body = (
      <div role="status" className="flex items-center gap-2 text-sm text-slate-700">
        <Spinner className="h-4 w-4 text-teal-700" />
        Assessment in progress…
      </div>
    );
  else if (data.state === "FAILED")
    body = (
      <div className="space-y-3">
        <Notice tone="warning">{data.error ?? "The assessment could not be completed."}</Notice>
        {runButton("Run again")}
      </div>
    );
  else body = <Ready a={data} onView={(code, label) => setViewing({ code, label })} />;

  return (
    <Card title="Assessment" actions={data?.state === "READY" ? runButton("Run assessment again") : undefined}>
      {body}
      <ErrorNotice error={run.error} title="We couldn't start the assessment" />
      {viewing && data?.submission_id && (
        <FilePreviewDialog submissionId={data.submission_id} code={viewing.code} title={viewing.label} onClose={() => setViewing(null)} />
      )}
    </Card>
  );
}
