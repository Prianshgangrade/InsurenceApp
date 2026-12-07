import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { Plan, PlanStatus, ProductType } from "../../api/types.ts";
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
  StatusBadge,
  TextAreaField,
  TextField,
  tableClasses as t,
} from "../../components/ui.tsx";
import { emptyPlanForm, formatRate, type PlanForm, tagLabel, validatePlanForm } from "../../domain/planRules.ts";
import { PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import { formatInr } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

const formFor = (p: Plan): PlanForm => ({
  product_type: p.product_type,
  name: p.name,
  tagline: p.tagline,
  description: p.description,
  min_coverage: String(p.min_coverage_inr),
  max_coverage: String(p.max_coverage_inr),
  rate_bps: String(p.indicative_rate_bps),
  benefits: p.benefits.join("\n"),
  exclusions: p.exclusions.join("\n"),
  tags: p.tags.join(", "),
});

function PlanEditor({ plan, onDone }: { plan: Plan | null; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<PlanForm>(plan ? formFor(plan) : emptyPlanForm());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: (input: NonNullable<ReturnType<typeof validatePlanForm>["input"]>) =>
      plan ? api.plans.update(plan.id, input) : api.plans.create(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["plans"] });
      onDone();
    },
  });
  const set = (patch: Partial<PlanForm>) => setValues((v) => ({ ...v, ...patch }));

  const server: Record<string, string> = {};
  if (isApiError(save.error)) {
    if (save.error.code === "PLAN_NAME_TAKEN") server.name = save.error.message;
    for (const d of save.error.details) server[d.field.split(/[./]/).pop() ?? d.field] = d.issue;
  }
  const fe = (name: string) => errors[name] ?? server[name];

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    save.reset();
    const result = validatePlanForm(values);
    setErrors(result.errors);
    if (result.input) save.mutate(result.input);
  }

  return (
    <Card title={plan ? `Edit ${plan.name}` : "Add a plan"} actions={<Button variant="ghost" size="sm" onClick={onDone}>Cancel</Button>}>
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField
            label="Product"
            value={values.product_type}
            onChange={(e) => set({ product_type: e.target.value as ProductType })}
            error={fe("product_type")}
          >
            {PRODUCT_ORDER.map((p) => (
              <option key={p} value={p}>
                {PRODUCTS[p].label}
              </option>
            ))}
          </SelectField>
          <TextField label="Name" value={values.name} onChange={(e) => set({ name: e.target.value })} error={fe("name")} />
          <div className="sm:col-span-2">
            <TextField label="Tagline" value={values.tagline} onChange={(e) => set({ tagline: e.target.value })} error={fe("tagline")} />
          </div>
          <TextField
            label="Minimum cover (₹)"
            inputMode="numeric"
            value={values.min_coverage}
            onChange={(e) => set({ min_coverage: e.target.value })}
            error={fe("min_coverage_inr")}
            hint={`${formatInr(PRODUCTS[values.product_type].coverageMin)} to ${formatInr(PRODUCTS[values.product_type].coverageMax)} for ${PRODUCTS[values.product_type].label.toLowerCase()}`}
          />
          <TextField
            label="Maximum cover (₹)"
            inputMode="numeric"
            value={values.max_coverage}
            onChange={(e) => set({ max_coverage: e.target.value })}
            error={fe("max_coverage_inr")}
          />
          <TextField
            label="Indicative rate (basis points)"
            inputMode="numeric"
            value={values.rate_bps}
            onChange={(e) => set({ rate_bps: e.target.value })}
            error={fe("indicative_rate_bps")}
            hint="Yearly premium as basis points of cover: 120 = 1.20%"
          />
          <TextField
            label="Tags"
            placeholder="family, budget, cashless"
            value={values.tags}
            onChange={(e) => set({ tags: e.target.value })}
            error={fe("tags")}
            hint="Comma separated, lower case"
          />
        </div>
        <TextAreaField label="Description" rows={3} value={values.description} onChange={(e) => set({ description: e.target.value })} error={fe("description")} />
        <div className="grid gap-4 sm:grid-cols-2">
          <TextAreaField label="Benefits (one per line)" rows={5} value={values.benefits} onChange={(e) => set({ benefits: e.target.value })} error={fe("benefits")} />
          <TextAreaField label="Exclusions (one per line)" rows={5} value={values.exclusions} onChange={(e) => set({ exclusions: e.target.value })} error={fe("exclusions")} />
        </div>
        <ErrorNotice error={save.error && !server.name ? save.error : null} title="The plan was not saved" />
        <Button type="submit" loading={save.isPending}>
          {plan ? "Save changes" : "Create plan"}
        </Button>
      </form>
    </Card>
  );
}

export function AdminPlansPage() {
  const queryClient = useQueryClient();
  const [product, setProduct] = useState<ProductType | "">("");
  const [status, setStatus] = useState<PlanStatus | "">("");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = usePageState(`${product}|${status}|${q}`);
  const [editor, setEditor] = useState<{ plan: Plan | null } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const plans = useQuery({
    queryKey: ["plans", "admin", { product, status, q, page }],
    queryFn: () =>
      api.plans.list({ product_type: product || undefined, status: status || undefined, q: q || undefined, page, page_size: PAGE_SIZE }),
  });
  const toggle = useMutation({
    mutationFn: (p: Plan) => (p.status === "ACTIVE" ? api.plans.archive(p.id) : api.plans.restore(p.id)),
    onSuccess: async (p) => {
      setNotice(`${p.name} is now ${p.status === "ACTIVE" ? "active" : "archived"}.`);
      await queryClient.invalidateQueries({ queryKey: ["plans"] });
    },
  });

  return (
    <>
      <PageHeader
        title="Plans"
        subtitle="The plans clients can browse and be recommended. Prices are indicative; quotes give the real price."
        actions={!editor && <Button onClick={() => setEditor({ plan: null })}>Add plan</Button>}
      />
      {editor && (
        <div className="mb-6">
          <PlanEditor key={editor.plan?.id ?? "new"} plan={editor.plan} onDone={() => setEditor(null)} />
        </div>
      )}
      {notice && (
        <div className="mb-4">
          <Notice tone="success">{notice}</Notice>
        </div>
      )}
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setQ(qInput.trim());
        }}
        className="mb-4 grid gap-4 sm:grid-cols-[1fr_12rem_12rem_auto] sm:items-end"
      >
        <TextField label="Search" placeholder="name, tag or word" value={qInput} onChange={(e) => setQInput(e.target.value)} />
        <SelectField label="Product" value={product} onChange={(e) => setProduct(e.target.value as ProductType | "")}>
          <option value="">All products</option>
          {PRODUCT_ORDER.map((p) => (
            <option key={p} value={p}>
              {PRODUCTS[p].label}
            </option>
          ))}
        </SelectField>
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as PlanStatus | "")}>
          <option value="">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="ARCHIVED">Archived</option>
        </SelectField>
        <Button type="submit" variant="secondary">
          Search
        </Button>
      </form>
      <ErrorNotice error={toggle.error} />
      <Async query={plans}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No plans found">Add a plan so clients have something to compare.</EmptyState>
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Plan", "Product", "Cover", "Rate", "Tags", "Status", ""].map((h, i) => (
                        <th key={`${h}-${i}`} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((p) => (
                      <tr key={p.id} className={t.row}>
                        <td className={t.td}>
                          <span className="font-medium">{p.name}</span>
                          {p.tagline && <span className="block text-xs text-slate-500">{p.tagline}</span>}
                        </td>
                        <td className={t.td}>{PRODUCTS[p.product_type].label}</td>
                        <td className={t.td}>
                          {formatInr(p.min_coverage_inr)} – {formatInr(p.max_coverage_inr)}
                        </td>
                        <td className={t.td}>{formatRate(p.indicative_rate_bps)}</td>
                        <td className={t.td}>
                          <span className="flex flex-wrap gap-1">
                            {p.tags.map((tag) => (
                              <Badge key={tag}>{tagLabel(tag)}</Badge>
                            ))}
                          </span>
                        </td>
                        <td className={t.td}>
                          <StatusBadge value={p.status} />
                        </td>
                        <td className={`${t.td} whitespace-nowrap text-right`}>
                          <Button size="sm" variant="secondary" onClick={() => setEditor({ plan: p })} aria-label={`Edit ${p.name}`}>
                            Edit
                          </Button>{" "}
                          <Button
                            size="sm"
                            variant={p.status === "ACTIVE" ? "danger" : "secondary"}
                            loading={toggle.isPending && toggle.variables?.id === p.id}
                            onClick={() => toggle.mutate(p)}
                            aria-label={`${p.status === "ACTIVE" ? "Archive" : "Restore"} ${p.name}`}
                          >
                            {p.status === "ACTIVE" ? "Archive" : "Restore"}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
            </>
          )
        }
      </Async>
    </>
  );
}
