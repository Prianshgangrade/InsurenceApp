import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import { PlanAdvisor } from "../../components/AgentHelpers.tsx";
import { CompareDialog } from "../../components/CompareDialog.tsx";
import { PRODUCT_ACCENT, ProductBadge } from "../../components/visual.tsx";
import { useToast } from "../../components/Toast.tsx";
import { PRODUCT_COPY } from "../../content/copy.ts";
import { isProductType } from "../../domain/products.ts";
import type { Plan, ProductType, Recommendation, RecommendationResult } from "../../api/types.ts";
import {
  Async,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorNotice,
  Notice,
  PageHeader,
  Pagination,
  SelectField,
  Tabs,
  TextField,
} from "../../components/ui.tsx";
import {
  formatRate,
  indicativePremium,
  MAX_PRIORITIES,
  PLAN_TAGS,
  type RequirementsForm,
  tagLabel,
  validateRequirements,
} from "../../domain/planRules.ts";
import { PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import { formatInr } from "../../lib/format.ts";
import { usePageState } from "../../lib/hooks.ts";

const PAGE = 6;

const quoteLink = (product: ProductType, coverage: number) => `/client/quotes/new?product=${product}&coverage=${coverage}`;

function TagChips({ tags, highlight = [] }: { tags: string[]; highlight?: string[] }) {
  return (
    <ul aria-label="Tags" className="flex flex-wrap gap-1.5">
      {tags.map((t) => (
        <li key={t}>
          <Badge tone={highlight.includes(t) ? "green" : "slate"}>{tagLabel(t)}</Badge>
        </li>
      ))}
    </ul>
  );
}

export interface CompareControl {
  checked: boolean;
  onToggle: () => void;
}

export function PlanCard({ plan, coverage, footer, compare }: { plan: Plan; coverage?: number; footer?: ReactNode; compare?: CompareControl }) {
  const [open, setOpen] = useState(false);
  const example = coverage ?? plan.min_coverage_inr;
  return (
    <article aria-label={plan.name} className="animate-slide-up flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md">
      <div aria-hidden="true" className={`-mx-5 -mt-5 mb-4 h-1.5 rounded-t-xl bg-gradient-to-r ${PRODUCT_ACCENT[plan.product_type].gradient}`} />
      <div className="mb-3 flex items-center gap-3">
        <ProductBadge type={plan.product_type} size="sm" />
        <h3 className="font-display text-lg font-extrabold leading-tight tracking-tight text-slate-900">{plan.name}</h3>
      </div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <Badge tone="blue">{PRODUCTS[plan.product_type].label}</Badge>
        <span className="text-xs text-slate-500">~{formatRate(plan.indicative_rate_bps)} of cover / yr</span>
      </div>
      {compare && (
        <label className="mb-1 flex w-fit cursor-pointer items-center gap-2 text-xs font-medium text-slate-600">
          <input type="checkbox" aria-label={`Compare ${plan.name}`} checked={compare.checked} onChange={compare.onToggle} className="h-4 w-4 rounded border-slate-300 text-teal-700" />
          Compare
        </label>
      )}
      {plan.tagline && <p className="text-sm text-slate-600">{plan.tagline}</p>}
      <p className="mt-3 text-sm text-slate-800">
        Cover {formatInr(plan.min_coverage_inr)} – {formatInr(plan.max_coverage_inr)}
      </p>
      <p className="text-xs text-slate-500">
        e.g. about {formatInr(indicativePremium(example, plan.indicative_rate_bps))} a year for {formatInr(example)} (indicative)
      </p>
      <ul className="mt-3 list-disc space-y-0.5 pl-5 text-sm text-slate-700">
        {(open ? plan.benefits : plan.benefits.slice(0, 3)).map((b) => (
          <li key={b}>{b}</li>
        ))}
      </ul>
      {open && (
        <div className="mt-3 space-y-2 text-sm">
          {plan.description && <p className="text-slate-700">{plan.description}</p>}
          {plan.exclusions.length > 0 && (
            <div>
              <p className="font-medium text-slate-900">Not covered</p>
              <ul className="list-disc space-y-0.5 pl-5 text-slate-700">
                {plan.exclusions.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <div className="mt-3">
        <TagChips tags={plan.tags} />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Link to={quoteLink(plan.product_type, example)}>
          <Button size="sm">Get a quote</Button>
        </Link>
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide details" : "Show details"}
        </Button>
      </div>
      {footer}
    </article>
  );
}

function Browse({ compareFor }: { compareFor: (p: Plan) => CompareControl }) {
  const [params] = useSearchParams();
  const fromUrl = params.get("product");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [product, setProduct] = useState<ProductType | "">(isProductType(fromUrl) ? fromUrl : "");
  // Search as you type (after a short pause); the Search button applies it immediately.
  useEffect(() => {
    const id = window.setTimeout(() => setQ(qInput.trim()), 300);
    return () => window.clearTimeout(id);
  }, [qInput]);
  const [tag, setTag] = useState("");
  const [page, setPage] = usePageState(`${q}|${product}|${tag}`);
  const plans = useQuery({
    queryKey: ["plans", "browse", { q, product, tag, page }],
    queryFn: () => api.plans.list({ q: q || undefined, product_type: product || undefined, tag: tag || undefined, page, page_size: PAGE }),
  });
  return (
    <div className="space-y-4">
      <form
        role="search"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setQ(qInput.trim());
        }}
        className="grid gap-3 sm:grid-cols-[1fr_14rem_auto] sm:items-end"
      >
        <TextField label="Search plans" placeholder="e.g. family, flood, zero depreciation" value={qInput} onChange={(e) => setQInput(e.target.value)} />
        <SelectField label="Product" value={product} onChange={(e) => setProduct(e.target.value as ProductType | "")}>
          <option value="">All products</option>
          {PRODUCT_ORDER.map((p) => (
            <option key={p} value={p}>
              {PRODUCTS[p].label}
            </option>
          ))}
        </SelectField>
        <Button type="submit">Search</Button>
      </form>
      {product && (
        <div className="animate-fade-in rounded-xl bg-gradient-to-r from-teal-50 to-white p-4 ring-1 ring-inset ring-teal-100">
          <p className="font-semibold text-slate-900">{PRODUCT_COPY[product].headline}</p>
          <p className="text-sm text-slate-600">{PRODUCT_COPY[product].blurb}</p>
        </div>
      )}
      <div role="group" aria-label="Filter by tag" className="flex flex-wrap gap-2">
        {PLAN_TAGS.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={tag === t}
            onClick={() => setTag(tag === t ? "" : t)}
            className={`rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset ${tag === t ? "bg-teal-700 text-white ring-teal-700" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50"}`}
          >
            {tagLabel(t)}
          </button>
        ))}
      </div>
      <Async query={plans}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No plans match">Try a different word, or clear the filters.</EmptyState>
          ) : (
            <>
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                {data.items.map((p) => (
                  <PlanCard key={p.id} plan={p} compare={compareFor(p)} />
                ))}
              </div>
              <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
            </>
          )
        }
      </Async>
    </div>
  );
}

function Reasons({ rec, form, coverage }: { rec: Recommendation; form: RequirementsForm; coverage: number }) {
  const budget = form.budget.trim() === "" ? null : Number(form.budget.replace(/[₹,\s]/g, ""));
  return (
    <ul aria-label="Why this plan" className="mt-3 space-y-1 text-sm text-slate-700">
      <li>
        Covers your {formatInr(coverage)} (this plan offers {formatInr(rec.plan.min_coverage_inr)} – {formatInr(rec.plan.max_coverage_inr)}).
      </li>
      {rec.within_budget === true && budget !== null && (
        <li>
          About {formatInr(rec.indicative_annual_premium_inr)} a year, within your {formatInr(budget)} budget.
        </li>
      )}
      {rec.within_budget === false && budget !== null && (
        <li>
          About {formatInr(rec.indicative_annual_premium_inr)} a year, {rec.budget_over_pct}% over your {formatInr(budget)} budget.
        </li>
      )}
      {rec.within_budget === null && <li>About {formatInr(rec.indicative_annual_premium_inr)} a year (indicative).</li>}
      {form.priorities.length > 0 && (
        <li>
          Matches {rec.matched_tags.length} of your {form.priorities.length} priorities
          {rec.matched_tags.length > 0 && `: ${rec.matched_tags.map(tagLabel).join(", ")}`}.
        </li>
      )}
      <li>
        Includes {rec.plan.benefits.length} {rec.plan.benefits.length === 1 ? "benefit" : "benefits"}.
      </li>
    </ul>
  );
}

function Find({ compareFor }: { compareFor: (p: Plan) => CompareControl }) {
  const [form, setForm] = useState<RequirementsForm>({ product_type: "AUTO", coverage: "", budget: "", priorities: [] });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [asked, setAsked] = useState<{ form: RequirementsForm; coverage: number } | null>(null);
  const find = useMutation<RecommendationResult, Error, { req: ReturnType<typeof validateRequirements>["input"] }>({
    mutationFn: ({ req }) => api.plans.recommend(req as NonNullable<typeof req>),
  });
  const set = (patch: Partial<RequirementsForm>) => setForm((f) => ({ ...f, ...patch }));
  const togglePriority = (t: string) =>
    set({ priorities: form.priorities.includes(t) ? form.priorities.filter((x) => x !== t) : [...form.priorities, t] });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    find.reset();
    const { errors: found, input } = validateRequirements(form);
    setErrors(found);
    if (input) {
      setAsked({ form, coverage: input.desired_coverage_inr });
      find.mutate({ req: input });
    }
  }
  const result = find.data;
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <form onSubmit={onSubmit} noValidate className="space-y-4 lg:col-span-1">
        <Card title="What do you need?">
          <div className="space-y-4">
            <SelectField label="Insurance type" value={form.product_type} onChange={(e) => set({ product_type: e.target.value as ProductType })}>
              {PRODUCT_ORDER.map((p) => (
                <option key={p} value={p}>
                  {PRODUCTS[p].label}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Cover you want (₹)"
              inputMode="numeric"
              value={form.coverage}
              onChange={(e) => set({ coverage: e.target.value })}
              error={errors.coverage}
              hint={`${formatInr(PRODUCTS[form.product_type].coverageMin)} to ${formatInr(PRODUCTS[form.product_type].coverageMax)}`}
            />
            <TextField
              label="Yearly budget (₹, optional)"
              inputMode="numeric"
              value={form.budget}
              onChange={(e) => set({ budget: e.target.value })}
              error={errors.budget}
            />
            <fieldset>
              <legend className="mb-1 text-sm font-medium text-slate-800">What matters most? (up to {MAX_PRIORITIES})</legend>
              <div className="flex flex-wrap gap-2">
                {PLAN_TAGS.map((t) => (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={form.priorities.includes(t)}
                    onClick={() => togglePriority(t)}
                    className={`rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset ${form.priorities.includes(t) ? "bg-teal-700 text-white ring-teal-700" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50"}`}
                  >
                    {tagLabel(t)}
                  </button>
                ))}
              </div>
              {errors.priorities && <p className="mt-1 text-xs font-medium text-red-700">{errors.priorities}</p>}
            </fieldset>
            <Button type="submit" loading={find.isPending} className="w-full">
              Find my best plan
            </Button>
          </div>
        </Card>
        <ErrorNotice error={find.error} title="We couldn't search the plans" />
      </form>

      <div className="space-y-4 lg:col-span-2" aria-live="polite">
        {!result && !find.isPending && (
          <EmptyState title="Tell us what you need">We'll rank the plans for you, best match first, and explain why.</EmptyState>
        )}
        {result && asked && result.recommendations.length === 0 && (
          <Notice tone="warning">
            No {PRODUCTS[asked.form.product_type].label.toLowerCase()} plan covers {formatInr(asked.coverage)}. Try a different amount, or browse all plans.
          </Notice>
        )}
        {result && asked && result.recommendations.length > 0 && (
          <>
            <p className="text-sm text-slate-600">
              {result.recommendations.length} {result.recommendations.length === 1 ? "plan fits" : "plans fit"} your needs. Prices are indicative; a quote gives your real price.
            </p>
            {result.recommendations.map((rec, i) => (
              <PlanCard
                key={rec.plan.id}
                plan={rec.plan}
                coverage={asked.coverage}
                compare={compareFor(rec.plan)}
                footer={
                  <div className="mt-4 rounded-lg bg-slate-50 p-3">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-900">
                      {rec.plan.id === result.best_plan_id && <Badge tone="green">Best match for you</Badge>}
                      <span>Match score {rec.score}/100</span>
                      <span className="text-xs font-normal text-slate-500">#{i + 1}</span>
                    </p>
                    <Reasons rec={rec} form={asked.form} coverage={asked.coverage} />
                  </div>
                }
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}

const MAX_COMPARE = 3;

function CompareBar({ selected, onRemove, onClear, onOpen }: { selected: Plan[]; onRemove: (p: Plan) => void; onClear: () => void; onOpen: () => void }) {
  return (
    <div role="region" aria-label="Plans to compare" className="animate-slide-up fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 shadow-2xl backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
        <p className="text-sm font-medium text-slate-700">Compare ({selected.length}/{MAX_COMPARE})</p>
        <ul className="flex flex-1 flex-wrap gap-2">
          {selected.map((p) => (
            <li key={p.id} className="flex items-center gap-1 rounded-full bg-teal-50 px-3 py-1 text-xs font-medium text-teal-900 ring-1 ring-inset ring-teal-200">
              {p.name}
              <button type="button" aria-label={`Remove ${p.name} from comparison`} onClick={() => onRemove(p)} className="ml-1 text-teal-700 hover:text-teal-900">
                ✕
              </button>
            </li>
          ))}
        </ul>
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear
        </Button>
        <Button size="sm" disabled={selected.length < 2} onClick={onOpen}>
          Compare plans
        </Button>
      </div>
    </div>
  );
}

export function ClientPlansPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "find" ? "find" : "browse";
  const { toast } = useToast();
  const [selected, setSelected] = useState<Plan[]>([]);
  const [comparing, setComparing] = useState(false);
  const compareFor = (p: Plan): CompareControl => ({
    checked: selected.some((s) => s.id === p.id),
    onToggle: () => {
      if (selected.some((s) => s.id === p.id)) setSelected(selected.filter((s) => s.id !== p.id));
      else if (selected.length >= MAX_COMPARE) toast(`You can compare up to ${MAX_COMPARE} plans at a time.`, "warning");
      else setSelected([...selected, p]);
    },
  });
  return (
    <>
      <PageHeader title="Plans" subtitle="Compare plans side by side, or tell us what you need and we'll suggest the best fit." />
      <Tabs
        label="Plan sections"
        active={tab}
        onChange={(id) => setParams(id === "find" ? { tab: "find" } : {}, { replace: true })}
        tabs={[
          { id: "browse", label: "Browse plans" },
          { id: "find", label: "Find my best plan" },
        ]}
      />
      {tab === "browse" ? (
        <Browse compareFor={compareFor} />
      ) : (
        <div className="space-y-6">
          <PlanAdvisor />
          <Find compareFor={compareFor} />
        </div>
      )}
      {selected.length > 0 && (
        <>
          <div aria-hidden="true" className="h-20" />
          <CompareBar
            selected={selected}
            onRemove={(p) => setSelected(selected.filter((s) => s.id !== p.id))}
            onClear={() => setSelected([])}
            onOpen={() => setComparing(true)}
          />
        </>
      )}
      {comparing && selected.length >= 2 && <CompareDialog plans={selected} onClose={() => setComparing(false)} />}
    </>
  );
}
