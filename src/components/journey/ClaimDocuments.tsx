// The client's side of the claim-documents flow (context/02 section 8.1, 04 section 6.9): one upload slot per required
// document with its analysis result, the progress line, and the read-only lists used on the review step and on the
// claim page. Nothing here ever shows a verdict: only per-document results reach the client.
import { type DragEvent, useRef, useState } from "react";
import type { ClaimDocument, ClaimSubmission, RequiredDocument } from "../../api/types.ts";
import { CLAIM_FILE_ACCEPT, formatBytes } from "../../lib/files.ts";
import { Button, Spinner, StatusBadge } from "../ui.tsx";

/** Every requirement has a file (true when there are no requirements). Derived locally so racing uploads can't lose a tick. */
export const isComplete = (requirements: RequiredDocument[], documents: ClaimDocument[]) =>
  requirements.every((r) => documents.some((d) => d.requirement_code === r.code));

export function DocumentsProgress({ done, total }: Readonly<{ done: number; total: number }>) {
  const pct = total === 0 ? 100 : Math.round((done / total) * 100);
  return (
    <div className="mb-4">
      <p className="mb-1.5 text-sm font-medium text-slate-800">
        {done} of {total} documents uploaded
      </p>
      <div
        role="progressbar"
        aria-label="Documents uploaded"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        className="h-2 overflow-hidden rounded-full bg-slate-200"
      >
        <div className="h-full rounded-full bg-teal-600 transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

interface SlotProps {
  requirement: RequiredDocument;
  document: ClaimDocument | undefined;
  uploading: boolean;
  error?: string;
  onFile: (file: File) => void;
}

/** One required document: an empty drop zone, "Analysing…", or the analysed result with a replace button. */
export function DocumentSlot({ requirement, document, uploading, error, onFile }: Readonly<SlotProps>) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const pick = (files: FileList | null) => {
    const file = files?.[0];
    if (file) onFile(file);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (!uploading) pick(e.dataTransfer.files);
  };
  const flagged = document?.status === "NEEDS_ATTENTION";

  return (
    <li
      className={`rounded-2xl border p-4 transition ${
        flagged ? "border-amber-300 bg-amber-50/50" : document ? "border-emerald-300 bg-emerald-50/40" : "border-slate-200 bg-white"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-semibold text-slate-900">{requirement.label}</p>
          {requirement.description && <p className="mt-0.5 text-sm text-slate-600">{requirement.description}</p>}
        </div>
        {document && !uploading && <StatusBadge value={document.status} />}
      </div>

      <input
        ref={input}
        type="file"
        accept={CLAIM_FILE_ACCEPT}
        aria-label={`Upload ${requirement.label}`}
        disabled={uploading}
        className="sr-only"
        onChange={(e) => {
          pick(e.target.files);
          e.target.value = ""; // choosing the same file again must fire a change
        }}
      />

      {uploading ? (
        <div role="status" className="mt-3 flex items-center gap-2 rounded-xl bg-slate-50 px-3 py-4 text-sm text-slate-700">
          <Spinner className="h-4 w-4 text-teal-700" />
          Analysing…
        </div>
      ) : document ? (
        <div className="mt-3 space-y-2 text-sm">
          <p className="text-slate-700">
            <span className="font-medium text-slate-900">{document.filename}</span> · {formatBytes(document.size_bytes)}
          </p>
          {document.analysis.summary && <p className={flagged ? "text-slate-700" : "text-emerald-900"}>{document.analysis.summary}</p>}
          {document.analysis.issues.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-amber-900">
              {document.analysis.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}
          <Button variant="secondary" size="sm" onClick={() => input.current?.click()}>
            Replace file
          </Button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => input.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
          className={`mt-3 flex w-full flex-col items-center gap-1 rounded-xl border-2 border-dashed px-4 py-5 text-center transition ${
            over ? "border-teal-600 bg-teal-50" : "border-slate-300 bg-slate-50 hover:border-teal-400 hover:bg-teal-50/40"
          }`}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-6 w-6 text-teal-700" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 16V4m0 0-4 4m4-4 4 4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
          </svg>
          <span className="text-sm font-medium text-slate-800">Drop a file here or choose one</span>
          <span className="text-xs text-slate-500">PDF, JPG or PNG · up to 5 MB</span>
        </button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs font-medium text-red-700">
          {error}
        </p>
      )}
    </li>
  );
}

/** Requirement label for a document (falls back to its code if the checklist no longer lists it). */
const labelOf = (submission: Pick<ClaimSubmission, "requirements">, code: string) =>
  submission.requirements.find((r) => r.code === code)?.label ?? code;

/** Read-only list of the submitted documents with their status and issues (review step, client claim page). */
export function SubmittedDocuments({ submission, label }: Readonly<{ submission: ClaimSubmission; label: string }>) {
  if (submission.documents.length === 0) return <p className="text-sm text-slate-600">No documents were submitted with this claim.</p>;
  return (
    <ul aria-label={label} className="divide-y divide-slate-100">
      {submission.documents.map((d) => (
        <li key={d.requirement_code} className="flex flex-wrap items-start justify-between gap-2 py-2.5 text-sm">
          <div>
            <p className="font-medium text-slate-900">{labelOf(submission, d.requirement_code)}</p>
            <p className="text-xs text-slate-500">
              {d.filename} · {formatBytes(d.size_bytes)}
            </p>
            {d.analysis.issues.length > 0 && (
              <ul className="mt-1 list-disc pl-5 text-xs text-amber-900">
                {d.analysis.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            )}
          </div>
          <StatusBadge value={d.status} />
        </li>
      ))}
    </ul>
  );
}
