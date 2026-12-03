import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { Quote } from "../../api/types.ts";
import {
  Async,
  Button,
  Card,
  DescriptionList,
  ErrorNotice,
  Notice,
  PageHeader,
  RiskBadge,
  StatusBadge,
} from "../../components/ui.tsx";
import { NextSteps, RiskGauge } from "../../components/journey/QuoteResult.tsx";
import { PRODUCT_ACCENT, ProductBadge, RingProgress } from "../../components/visual.tsx";
import { PRODUCTS } from "../../domain/products.ts";
import { formatCountdown, formatDateTime, formatInr } from "../../lib/format.ts";
import { useNow } from "../../lib/hooks.ts";

const QUOTE_VALID_HOURS = 24;
const HOUR_MS = 3_600_000;

function RiskMeter({ quote }: { quote: Quote }) {
  return (
    <div>
      <div className="mb-3 flex items-center justify-between text-sm">
        <span className="font-medium text-slate-800">Risk score</span>
        <RiskBadge tier={quote.risk_tier} score={quote.risk_score} />
      </div>
      <RiskGauge score={quote.risk_score} tier={quote.risk_tier} />
    </div>
  );
}

/** Ring that drains over the 24 hours a quote is valid; the exact countdown text stays next to it. */
function ExpiryRing({ msLeft }: { msLeft: number }) {
  const hours = Math.min(QUOTE_VALID_HOURS, Math.max(0, Math.ceil(msLeft / HOUR_MS)));
  return (
    <RingProgress
      value={msLeft}
      max={QUOTE_VALID_HOURS * HOUR_MS}
      size={92}
      color={msLeft < HOUR_MS ? "#d97706" : "#0f766e"}
      center={hours}
      caption={hours === 1 ? "hour left" : "hours left"}
      label={`Quote validity: ${hours} of ${QUOTE_VALID_HOURS} hours left`}
    />
  );
}

function QuoteView({ quote }: { quote: Quote }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const now = useNow(1000);
  const msLeft = new Date(quote.expires_at).getTime() - now;
  // The server derives EXPIRED lazily; once the countdown hits zero the offer is expired for the UI as well.
  const expired = quote.status === "EXPIRED" || (quote.status === "QUOTED" && msLeft <= 0);
  const declined = quote.status === "DECLINED" || quote.decision === "DECLINED";
  const converted = quote.status === "CONVERTED";
  const canBuy = quote.status === "QUOTED" && !expired && !declined && quote.annual_premium_inr !== null;
  const shownStatus = expired ? "EXPIRED" : quote.status;
  const product = PRODUCTS[quote.product_type];
  const accent = PRODUCT_ACCENT[quote.product_type];
  const offerOpen = quote.status === "QUOTED" && !expired;

  const buy = useMutation({
    mutationFn: () => api.policies.create(quote.id),
    onSuccess: async (policy) => {
      await queryClient.invalidateQueries({ queryKey: ["policies"] });
      await queryClient.invalidateQueries({ queryKey: ["invoices"] });
      await queryClient.invalidateQueries({ queryKey: ["quote", quote.id] });
      navigate(`/client/policies/${policy.id}`);
    },
  });

  return (
    <>
      <PageHeader
        title={`${product.label} quote`}
        subtitle={`Requested ${formatDateTime(quote.created_at)}`}
        actions={<StatusBadge value={shownStatus} />}
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <section aria-label="Your premium" className="animate-slide-up overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm">
            <div className={`h-1.5 bg-gradient-to-r ${accent.gradient}`} />
            <div className={`flex items-center gap-4 px-5 py-5 sm:px-6 ${accent.soft}`}>
              <ProductBadge type={quote.product_type} size="lg" />
              <div className="min-w-0">
                <p className={`text-xs font-semibold uppercase tracking-[0.14em] ${accent.text}`}>
                  {declined ? product.label : "Your annual premium"}
                </p>
                {declined ? (
                  <p className="mt-1 text-sm text-slate-700">No premium: this risk profile can't be covered.</p>
                ) : (
                  <>
                    <p data-testid="premium" className="font-display text-4xl font-extrabold tracking-tight text-slate-900 sm:text-5xl">
                      {formatInr(quote.annual_premium_inr)}
                      <span className="ml-1 text-base font-normal text-slate-500">/ year</span>
                    </p>
                    <p className="mt-1 text-sm text-slate-700">
                      for {formatInr(quote.coverage_amount_inr)} cover with a {formatInr(quote.deductible_inr)} deductible
                    </p>
                  </>
                )}
              </div>
            </div>
            <div className="space-y-5 p-5 sm:p-6">
              {declined && (
                <Notice tone="warning">
                  We're unable to offer cover for this risk profile (risk score {quote.risk_score}/100). You can request a
                  new quote with different details.
                </Notice>
              )}
              <RiskMeter quote={quote} />
            </div>
          </section>

          <Card title="Details you gave us">
            <DescriptionList
              items={[
                { label: "Product", value: product.label },
                { label: "Your age", value: quote.applicant_age },
                { label: "Claims in last 5 years", value: quote.prior_claims_count },
                { label: "Coverage", value: formatInr(quote.coverage_amount_inr) },
                { label: "Deductible", value: formatInr(quote.deductible_inr) },
                ...product.riskFields.map((f) => {
                  const v = (quote.risk_attributes as unknown as Record<string, number | boolean>)[f.key];
                  return { label: f.label, value: typeof v === "boolean" ? (v ? "Yes" : "No") : String(v) };
                }),
              ]}
            />
          </Card>
        </div>

        <aside className="space-y-4">
          <Card title="Next step">
            {offerOpen && (
              <div className="mb-3 flex items-center gap-4">
                <ExpiryRing msLeft={msLeft} />
                <p className="text-sm text-slate-600">
                  Offer valid for <strong data-testid="countdown">{formatCountdown(msLeft)}</strong>
                </p>
              </div>
            )}
            {expired && <Notice tone="warning">This quote has expired. Request a new one to continue.</Notice>}
            {converted && (
              <Notice tone="info">
                You've already bought a policy from this quote.{" "}
                <Link to="/client/policies" className="font-medium underline">
                  View your policies
                </Link>
              </Notice>
            )}
            {declined && <p className="text-sm text-slate-600">A declined quote can't be bought.</p>}
            <div className="mt-3 space-y-3">
              <ErrorNotice error={buy.error} title="We couldn't create your policy" />
              <Button className="w-full" disabled={!canBuy} loading={buy.isPending} onClick={() => buy.mutate()}>
                Buy this policy
              </Button>
              <Link to={`/client/quotes/new?product=${quote.product_type}`} className="block text-center text-sm text-teal-700 hover:underline">
                Get another quote
              </Link>
            </div>
          </Card>
          {(offerOpen || converted) && (
            <Card title="What happens next">
              <NextSteps done={converted ? 1 : 0} />
            </Card>
          )}
        </aside>
      </div>
    </>
  );
}

export function QuoteDetailPage() {
  const { id = "" } = useParams();
  const quote = useQuery({ queryKey: ["quote", id], queryFn: () => api.quotes.get(id) });
  return <Async query={quote}>{(q) => <QuoteView quote={q} />}</Async>;
}
