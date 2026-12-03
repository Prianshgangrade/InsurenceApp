import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { ProductType } from "../../api/types.ts";
import { Card, ErrorNotice, PageHeader, SelectField, StatusBadge, TextField, Button, Notice } from "../../components/ui.tsx";
import { isProductType, PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import {
  DEDUCTIBLE_MAX_PCT,
  emptyQuoteForm,
  type FormErrors,
  mapServerIssues,
  maxDeductible,
  riskKey,
  type QuoteFormValues,
  validateQuoteForm,
} from "../../domain/quoteRules.ts";
import { formatDate, formatInr, parseRupees } from "../../lib/format.ts";
import { CoverSlider, CoverSummary, DeductibleChips, isValidCover, StepHeader, StepTitle } from "../../components/journey/QuoteControls.tsx";
import { PRODUCT_ACCENT, ProductBadge } from "../../components/visual.tsx";

function ProductPicker({ value, onChange }: { value: ProductType; onChange: (p: ProductType) => void }) {
  return (
    <div role="radiogroup" aria-label="Insurance product" className="grid gap-3 sm:grid-cols-3">
      {PRODUCT_ORDER.map((type) => {
        const p = PRODUCTS[type];
        const selected = value === type;
        return (
          <button
            key={type}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(type)}
            className={`group relative overflow-hidden rounded-2xl border p-4 text-left transition duration-200 hover:-translate-y-0.5 hover:shadow-md ${
              selected ? `border-teal-700 ${PRODUCT_ACCENT[type].soft} ring-2 ring-teal-700` : "border-slate-200 bg-white hover:border-slate-300"
            }`}
          >
            {selected && (
              <span aria-hidden="true" className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-teal-700 text-[11px] font-bold text-white">
                ✓
              </span>
            )}
            <ProductBadge type={type} />
            <span className="mt-3 block font-display font-bold text-slate-900">{p.label}</span>
            <span className="mt-1 block text-sm text-slate-600">{p.tagline}</span>
            <span className="mt-2 block text-xs font-medium text-slate-500">
              Cover {formatInr(p.coverageMin)} – {formatInr(p.coverageMax)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function QuoteNewPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const initial = params.get("product");
  const [values, setValues] = useState<QuoteFormValues>(() => {
    const form = emptyQuoteForm(isProductType(initial) ? initial : "AUTO");
    const coverage = params.get("coverage"); // from a plan card (Plans page)
    return coverage && /^\d{1,9}$/.test(coverage) ? { ...form, coverage_amount_inr: coverage } : form;
  });
  const [errors, setErrors] = useState<FormErrors>({});

  const product = PRODUCTS[values.product_type];
  const recent = useQuery({ queryKey: ["quotes", "recent"], queryFn: () => api.quotes.list({ page_size: 5 }) });

  const create = useMutation({
    mutationFn: api.quotes.create,
    onSuccess: async (quote) => {
      await queryClient.invalidateQueries({ queryKey: ["quotes"] });
      navigate(`/client/quotes/${quote.id}`);
    },
    onError: (err) => {
      if (isApiError(err) && err.code === "VALIDATION_ERROR") setErrors(mapServerIssues(err.details, values.product_type));
    },
  });

  const set = (patch: Partial<QuoteFormValues>) => setValues((v) => ({ ...v, ...patch }));
  const setRisk = (key: string, value: string) => setValues((v) => ({ ...v, risk: { ...v.risk, [key]: value } }));

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    create.reset();
    const result = validateQuoteForm(values);
    setErrors(result.errors);
    if (result.input) create.mutate(result.input);
  }

  const coverage = parseRupees(values.coverage_amount_inr);
  const validCover = isValidCover(values.product_type, coverage) ? coverage : null;
  const serverFormError = create.error && !(isApiError(create.error) && create.error.code === "VALIDATION_ERROR");
  const unmappedIssue = errors._form;

  // Live (silent) validation only drives the step ticks; the inline errors still appear on submit.
  const live = validateQuoteForm(values).errors;
  const steps = [
    { label: "Product", done: true },
    { label: "About you", done: !live.applicant_age && !live.prior_claims_count },
    { label: "Your cover", done: !live.coverage_amount_inr && !live.deductible_inr },
    { label: "Details", done: product.riskFields.every((f) => !live[riskKey(f.key)]) },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Instant quote"
        title="Get a quote"
        subtitle="Pick a product and tell us about the risk. Our underwriting service prices it instantly."
      />
      <StepHeader steps={steps} />
      <form onSubmit={onSubmit} noValidate className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title={<StepTitle n={1} done={steps[0].done}>Choose a product</StepTitle>}>
            <ProductPicker
              value={values.product_type}
              onChange={(p) => {
                setValues({ ...emptyQuoteForm(p), applicant_age: values.applicant_age, prior_claims_count: values.prior_claims_count });
                setErrors({});
              }}
            />
          </Card>
          <Card title={<StepTitle n={2} done={steps[1].done}>About you</StepTitle>}>
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                label="Your age"
                inputMode="numeric"
                value={values.applicant_age}
                onChange={(e) => set({ applicant_age: e.target.value })}
                error={errors.applicant_age}
                hint="18 to 99"
              />
              <TextField
                label="Claims in the last 5 years"
                inputMode="numeric"
                value={values.prior_claims_count}
                onChange={(e) => set({ prior_claims_count: e.target.value })}
                error={errors.prior_claims_count}
                hint="0 to 10"
              />
            </div>
          </Card>
          <Card title={<StepTitle n={3} done={steps[2].done}>Cover and deductible</StepTitle>}>
            <div className="space-y-6">
              <div>
                <TextField
                  label="Coverage amount (₹)"
                  inputMode="numeric"
                  placeholder="e.g. 500000"
                  value={values.coverage_amount_inr}
                  onChange={(e) => set({ coverage_amount_inr: e.target.value })}
                  error={errors.coverage_amount_inr}
                  hint={`${formatInr(product.coverageMin)} to ${formatInr(product.coverageMax)}`}
                />
                <div className="mt-3">
                  <CoverSlider product={values.product_type} value={values.coverage_amount_inr} onChange={(v) => set({ coverage_amount_inr: v })} />
                </div>
              </div>
              <div>
                <TextField
                  label="Deductible (₹)"
                  inputMode="numeric"
                  value={values.deductible_inr}
                  onChange={(e) => set({ deductible_inr: e.target.value })}
                  error={errors.deductible_inr}
                  hint={
                    coverage !== null
                      ? `Up to ${DEDUCTIBLE_MAX_PCT}% of coverage: ${formatInr(maxDeductible(coverage))}`
                      : `Up to ${DEDUCTIBLE_MAX_PCT}% of the coverage amount`
                  }
                />
                <p className="mb-1.5 mt-3 text-xs font-medium text-slate-600">Quick picks: the share of a claim you pay first</p>
                <DeductibleChips cover={validCover} current={values.deductible_inr} onPick={(v) => set({ deductible_inr: v })} />
              </div>
            </div>
          </Card>
          <Card title={<StepTitle n={4} done={steps[3].done}>{`${product.label} details`}</StepTitle>}>
            <div className="grid gap-4 sm:grid-cols-2">
              {product.riskFields.map((field) =>
                field.kind === "bool" ? (
                  <SelectField
                    key={`${product.type}-${field.key}`}
                    label={field.label}
                    value={values.risk[field.key] ?? ""}
                    onChange={(e) => setRisk(field.key, e.target.value)}
                    error={errors[riskKey(field.key)]}
                  >
                    <option value="">Select…</option>
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </SelectField>
                ) : (
                  <TextField
                    key={`${product.type}-${field.key}`}
                    label={field.label}
                    inputMode={field.kind === "number" ? "decimal" : "numeric"}
                    value={values.risk[field.key] ?? ""}
                    onChange={(e) => setRisk(field.key, e.target.value)}
                    error={errors[riskKey(field.key)]}
                    hint={field.hint ?? `${field.min} to ${field.max}`}
                  />
                ),
              )}
            </div>
          </Card>
          {serverFormError && <ErrorNotice error={create.error} title="We couldn't get your quote" />}
          {unmappedIssue && <Notice tone="warning">{unmappedIssue}</Notice>}
          {isApiError(create.error) && create.error.code === "VALIDATION_ERROR" && (
            <ErrorNotice error={create.error} title="Please fix the highlighted fields" />
          )}
          <div className="flex items-center gap-3">
            <Button type="submit" loading={create.isPending}>
              Calculate premium
            </Button>
            <span className="text-sm text-slate-500">Quotes are valid for 24 hours.</span>
          </div>
        </div>

        <aside className="space-y-6">
          <CoverSummary product={values.product_type} cover={validCover} deductible={parseRupees(values.deductible_inr)} />
          <Card title="Recent quotes">
            {recent.isPending ? (
              <p className="text-sm text-slate-500">Loading…</p>
            ) : recent.data && recent.data.items.length > 0 ? (
              <ul className="divide-y divide-slate-100">
                {recent.data.items.map((q) => (
                  <li key={q.id} className="py-2 text-sm">
                    <Link to={`/client/quotes/${q.id}`} className="font-medium text-teal-700 hover:underline">
                      {PRODUCTS[q.product_type].label}
                    </Link>
                    <span className="ml-2 inline-block">
                      <StatusBadge value={q.status} />
                    </span>
                    <p className="text-xs text-slate-500">
                      {formatInr(q.coverage_amount_inr)} cover · {formatDate(q.created_at)}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-slate-500">You haven't requested a quote yet.</p>
            )}
          </Card>
        </aside>
      </form>
    </>
  );
}
