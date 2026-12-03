import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { isApiError } from "../api/client.ts";
import { api } from "../api/endpoints.ts";
import type { Claim } from "../api/types.ts";
import {
  availableActions,
  maxPayable,
  NOTE_MAX,
  REJECT_REASON_MAX,
  validateApprovedAmount,
  validateRejectReason,
} from "../domain/claimRules.ts";
import { formatInr, parseRupees } from "../lib/format.ts";
import { Button, ErrorNotice, Notice, StatusBadge, TextAreaField, TextField } from "./ui.tsx";

type Mode = "approve" | "reject" | "disburse" | null;

/**
 * Admin actions for one claim. Buttons are shown only for transitions that are valid from the claim's current
 * status (04 section 3.1); the server still enforces them (409/422 are shown verbatim).
 */
export function ClaimActionPanel({ claim }: { claim: Claim }) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>(null);
  const limit = maxPayable(claim);
  const [amount, setAmount] = useState(String(limit));
  const [amountError, setAmountError] = useState<string>();
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string>();

  const payoutQuery = useQuery({
    queryKey: ["payout", claim.payout_id],
    queryFn: () => api.billing.payout(claim.payout_id as string),
    enabled: claim.status === "APPROVED" && Boolean(claim.payout_id),
  });
  const actions = availableActions(claim, payoutQuery.data);

  const refresh = () =>
    Promise.all(
      ["claim", "claims", "payout", "payouts", "ledger", "summary", "stats", "audit"].map((k) =>
        queryClient.invalidateQueries({ queryKey: [k] }),
      ),
    );
  const onSettled = () => {
    setMode(null);
    void refresh();
  };
  const review = useMutation({ mutationFn: () => api.claims.review(claim.id), onSettled });
  const approve = useMutation({
    mutationFn: () => api.claims.approve(claim.id, parseRupees(amount) as number, note.trim() || undefined),
    onSuccess: onSettled,
    // A 409 means someone else moved the claim: refresh so the right buttons show.
    onError: (e) => isApiError(e) && e.status === 409 && void refresh(),
  });
  const reject = useMutation({
    mutationFn: () => api.claims.reject(claim.id, reason.trim()),
    onSuccess: onSettled,
    onError: (e) => isApiError(e) && e.status === 409 && void refresh(),
  });
  const disburse = useMutation({
    mutationFn: () => api.billing.disburse(claim.payout_id as string),
    onSettled: () => void refresh(),
    onSuccess: () => setMode(null),
  });

  const lastError = review.error ?? approve.error ?? reject.error;
  const syncRetry = payoutQuery.data?.status === "PAID" && !payoutQuery.data.claim_synced;
  const none = !actions.review && !actions.approve && !actions.reject && !actions.disburse;

  function open(next: Mode) {
    review.reset();
    approve.reset();
    reject.reset();
    disburse.reset();
    setMode(next);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {actions.review && (
          <Button size="sm" loading={review.isPending} onClick={() => { open(null); review.mutate(); }}>
            Review
          </Button>
        )}
        {actions.approve && (
          <Button size="sm" disabled={limit === 0} onClick={() => open("approve")} title={limit === 0 ? "Nothing is payable on this claim" : undefined}>
            Approve
          </Button>
        )}
        {actions.reject && (
          <Button size="sm" variant="danger" onClick={() => open("reject")}>
            Reject
          </Button>
        )}
        {actions.disburse && (
          <Button size="sm" onClick={() => open("disburse")}>
            {syncRetry ? "Retry payout sync" : "Disburse payout"}
          </Button>
        )}
        {none && (
          <span className="flex items-center gap-2 text-sm text-slate-600">
            No actions available <StatusBadge value={claim.status} />
          </span>
        )}
      </div>

      {claim.status === "UNDER_REVIEW" && limit === 0 && (
        <Notice tone="warning">Nothing is payable on this claim (the deductible covers it), so it can only be rejected.</Notice>
      )}

      {mode === "approve" && (
        <form
          aria-label="Approve claim"
          noValidate
          className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const err = validateApprovedAmount(amount, limit);
            setAmountError(err ?? undefined);
            if (!err) approve.mutate();
          }}
        >
          <TextField
            label="Approved amount (₹)"
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={amountError}
            hint={`Maximum payable: ${formatInr(limit)} (the lower of claimed and covered amount, minus deductible)`}
          />
          <TextField label="Note (optional)" value={note} maxLength={NOTE_MAX} onChange={(e) => setNote(e.target.value)} />
          <div className="flex gap-2">
            <Button type="submit" size="sm" loading={approve.isPending}>
              Confirm approval
            </Button>
            <Button size="sm" variant="secondary" onClick={() => open(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {mode === "reject" && (
        <form
          aria-label="Reject claim"
          noValidate
          className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const err = validateRejectReason(reason);
            setReasonError(err ?? undefined);
            if (!err) reject.mutate();
          }}
        >
          <TextAreaField
            label="Rejection reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            error={reasonError}
            hint={`10 to ${REJECT_REASON_MAX} characters. The client will see this.`}
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant="danger" loading={reject.isPending}>
              Confirm rejection
            </Button>
            <Button size="sm" variant="secondary" onClick={() => open(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {mode === "disburse" && payoutQuery.data && (
        <div role="group" aria-label="Confirm payout" className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <p className="text-sm text-slate-800">
            {syncRetry
              ? `The payout of ${formatInr(payoutQuery.data.amount_inr)} was already recorded; this retries marking the claim as paid.`
              : `Disburse ${formatInr(payoutQuery.data.amount_inr)} to the policyholder (simulated bank transfer)?`}
          </p>
          <div className="flex gap-2">
            <Button size="sm" loading={disburse.isPending} onClick={() => disburse.mutate()}>
              Confirm payout
            </Button>
            <Button size="sm" variant="secondary" onClick={() => open(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      <ErrorNotice error={lastError} />
      {disburse.error && (
        <>
          <ErrorNotice error={disburse.error} />
          {isApiError(disburse.error) && (disburse.error.status === 502 || disburse.error.status === 504) && (
            <Notice tone="warning">The payout was recorded but the claim couldn't be updated yet. Use “Retry payout sync”.</Notice>
          )}
        </>
      )}
      {claim.status === "APPROVED" && payoutQuery.isError && <ErrorNotice error={payoutQuery.error} />}
    </div>
  );
}
