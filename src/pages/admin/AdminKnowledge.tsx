import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { DocType, DocumentIn, ProductType, RagDocument, Visibility } from "../../api/types.ts";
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
  TextAreaField,
  TextField,
  tableClasses as t,
} from "../../components/ui.tsx";
import { PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import { formatDate, humanize, UUID_RE } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

const DOC_TYPES: DocType[] = ["POLICY_CLAUSE", "CLAIM_NARRATIVE", "CLAIM_SOP"];
const VISIBILITIES: Visibility[] = ["PUBLIC", "OWNER", "ADMIN"];
const CONTENT_MIN = 20;

interface FormValues {
  doc_id: string;
  title: string;
  doc_type: DocType;
  plan: ProductType | "";
  version: string;
  effective_date: string;
  visibility_role: Visibility;
  owner_user_id: string;
  blob_name: string;
  content: string;
}
const EMPTY: FormValues = {
  doc_id: "",
  title: "",
  doc_type: "POLICY_CLAUSE",
  plan: "",
  version: "1",
  effective_date: "",
  visibility_role: "PUBLIC",
  owner_user_id: "",
  blob_name: "",
  content: "",
};

/** Same rules as the service (02 section 8); the server re-validates and its field details are shown too. */
export function validateDocument(v: FormValues): { errors: Record<string, string>; input: DocumentIn | null } {
  const errors: Record<string, string> = {};
  if (v.doc_id && !UUID_RE.test(v.doc_id.trim().toLowerCase())) errors.doc_id = "Enter a full document id (UUID) or leave it empty.";
  if (v.title.trim().length < 1 || v.title.trim().length > 200) errors.title = "Give a title of 1 to 200 characters.";
  if (!/^[1-9]\d{0,5}$/.test(v.version)) errors.version = "Version must be a whole number, 1 or more.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.effective_date)) errors.effective_date = "Choose the date the document comes into force.";
  if (v.visibility_role === "OWNER") {
    if (!UUID_RE.test(v.owner_user_id.trim().toLowerCase())) errors.owner_user_id = "An owner-only document needs the owner's user id (UUID).";
  }
  const blob = v.blob_name.trim();
  if (blob) {
    if (v.content.trim()) errors.content = "Use either the text or a blob name, not both.";
    else if (!/^[A-Za-z0-9._ /-]{1,500}$/.test(blob) || blob.includes("..") || blob.startsWith("/")) {
      errors.blob_name = "Use a relative file name such as uploads/policy.pdf.";
    }
  } else if (v.content.trim().length < CONTENT_MIN) {
    errors.content = `Add at least ${CONTENT_MIN} characters of text, or name a file in storage.`;
  }
  if (Object.keys(errors).length > 0) return { errors, input: null };
  const input: DocumentIn = {
    doc_type: v.doc_type,
    title: v.title.trim(),
    policy_plan_id: v.plan || null,
    version: Number(v.version),
    effective_date: v.effective_date,
    visibility_role: v.visibility_role,
    owner_user_id: v.visibility_role === "OWNER" ? v.owner_user_id.trim().toLowerCase() : null,
    ...(blob ? { blob_name: blob } : { content: v.content }),
  };
  if (v.doc_id) input.doc_id = v.doc_id.trim().toLowerCase();
  return { errors, input };
}

function AddDocument({ prefill, onDone }: { prefill: FormValues; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<FormValues>(prefill);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const add = useMutation({
    mutationFn: api.rag.addDocument,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["rag-documents"] });
    },
  });
  const set = (patch: Partial<FormValues>) => setValues((v) => ({ ...v, ...patch }));

  const serverFields: Record<string, string> = {};
  if (isApiError(add.error) && add.error.code === "VALIDATION_ERROR") {
    for (const d of add.error.details) serverFields[d.field.split(/[./]/).pop() ?? d.field] = d.issue;
  }
  const fieldError = (name: string) => errors[name] ?? serverFields[name];

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    add.reset();
    const result = validateDocument(values);
    setErrors(result.errors);
    if (result.input) add.mutate(result.input);
  }

  if (add.isSuccess) {
    return (
      <Card title="Document added">
        <div className="space-y-3">
          <Notice tone="success">
            “{add.data.title}” v{add.data.version} was indexed as {add.data.chunk_count} {add.data.chunk_count === 1 ? "chunk" : "chunks"}.
          </Notice>
          <Button variant="secondary" onClick={onDone}>
            Done
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card title={prefill.doc_id ? "Add a new version" : "Add a document"} actions={<Button variant="ghost" size="sm" onClick={onDone}>Cancel</Button>}>
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Title" value={values.title} onChange={(e) => set({ title: e.target.value })} error={fieldError("title")} />
          <SelectField label="Type" value={values.doc_type} onChange={(e) => set({ doc_type: e.target.value as DocType })} error={fieldError("doc_type")}>
            {DOC_TYPES.map((d) => (
              <option key={d} value={d}>
                {humanize(d)}
              </option>
            ))}
          </SelectField>
          <SelectField label="Plan" value={values.plan} onChange={(e) => set({ plan: e.target.value as ProductType | "" })} error={fieldError("policy_plan_id")}>
            <option value="">All plans</option>
            {PRODUCT_ORDER.map((p) => (
              <option key={p} value={p}>
                {PRODUCTS[p].label}
              </option>
            ))}
          </SelectField>
          <SelectField label="Who can read it" value={values.visibility_role} onChange={(e) => set({ visibility_role: e.target.value as Visibility })} error={fieldError("visibility_role")}>
            {VISIBILITIES.map((x) => (
              <option key={x} value={x}>
                {x === "PUBLIC" ? "Everyone (public)" : x === "OWNER" ? "One client only (owner)" : "Admins only"}
              </option>
            ))}
          </SelectField>
          {values.visibility_role === "OWNER" && (
            <TextField label="Owner (user id)" placeholder="UUID" value={values.owner_user_id} onChange={(e) => set({ owner_user_id: e.target.value })} error={fieldError("owner_user_id")} />
          )}
          <TextField label="Version" inputMode="numeric" value={values.version} onChange={(e) => set({ version: e.target.value })} error={fieldError("version")} hint="A new version must be higher than the stored ones" />
          <TextField label="In force from" type="date" value={values.effective_date} onChange={(e) => set({ effective_date: e.target.value })} error={fieldError("effective_date")} />
          <TextField label="Document id (only for a new version)" placeholder="UUID, leave empty for a new document" value={values.doc_id} onChange={(e) => set({ doc_id: e.target.value })} error={fieldError("doc_id")} />
        </div>
        <TextField
          label="Blob name (file already in Azure Blob Storage)"
          placeholder="e.g. uploads/auto-policy.pdf"
          value={values.blob_name}
          onChange={(e) => set({ blob_name: e.target.value })}
          error={fieldError("blob_name")}
          hint="Optional. PDF, Markdown or text. Leave the text box empty when you use this."
        />
        <TextAreaField label="Content (plain text or Markdown)" rows={10} value={values.content} onChange={(e) => set({ content: e.target.value })} error={fieldError("content")} hint="Use # headings and numbered clauses: the chunker keeps each section together" />
        <ErrorNotice error={add.error} title="The document was not added" />
        <Button type="submit" loading={add.isPending}>
          Add to knowledge base
        </Button>
      </form>
    </Card>
  );
}

export function AdminKnowledgePage() {
  const [docType, setDocType] = useState<DocType | "">("");
  const [plan, setPlan] = useState<ProductType | "">("");
  const [page, setPage] = usePageState(`${docType}|${plan}`);
  const [form, setForm] = useState<FormValues | null>(null);

  const docs = useQuery({
    queryKey: ["rag-documents", { docType, plan, page }],
    queryFn: () => api.rag.documents({ doc_type: docType || undefined, policy_plan_id: plan || undefined, page, page_size: PAGE_SIZE }),
  });

  const newVersionOf = (d: RagDocument): FormValues => ({
    doc_id: d.doc_id,
    title: d.title,
    doc_type: d.doc_type,
    plan: d.policy_plan_id ?? "",
    version: String(d.version + 1),
    effective_date: "",
    visibility_role: d.visibility_role,
    owner_user_id: d.owner_user_id ?? "",
    blob_name: "",
    content: "",
  });

  return (
    <>
      <PageHeader
        title="Knowledge base"
        subtitle="Documents the assistant answers from. New versions replace older ones once they are in force."
        actions={!form && <Button onClick={() => setForm(EMPTY)}>Add document</Button>}
      />
      {form && (
        <div className="mb-6">
          <AddDocument key={form.doc_id + form.version} prefill={form} onDone={() => setForm(null)} />
        </div>
      )}
      <div className="mb-4 grid gap-4 sm:grid-cols-3">
        <SelectField label="Type" value={docType} onChange={(e) => setDocType(e.target.value as DocType | "")}>
          <option value="">All types</option>
          {DOC_TYPES.map((d) => (
            <option key={d} value={d}>
              {humanize(d)}
            </option>
          ))}
        </SelectField>
        <SelectField label="Plan" value={plan} onChange={(e) => setPlan(e.target.value as ProductType | "")}>
          <option value="">All plans</option>
          {PRODUCT_ORDER.map((p) => (
            <option key={p} value={p}>
              {PRODUCTS[p].label}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={docs}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No documents yet">Add a policy wording or an SOP so the assistant has something to answer from.</EmptyState>
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Title", "Type", "Plan", "Version", "In force from", "Readable by", "Source", "Chunks", ""].map((h, i) => (
                        <th key={`${h}-${i}`} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((d) => (
                      <tr key={d.id} className={t.row}>
                        <td className={`${t.td} font-medium`}>{d.title}</td>
                        <td className={t.td}>{humanize(d.doc_type)}</td>
                        <td className={t.td}>{d.policy_plan_id ? PRODUCTS[d.policy_plan_id].label : "All plans"}</td>
                        <td className={t.td}>v{d.version}</td>
                        <td className={t.td}>{formatDate(d.effective_date)}</td>
                        <td className={t.td}>
                          <Badge tone={d.visibility_role === "PUBLIC" ? "green" : d.visibility_role === "OWNER" ? "blue" : "orange"}>{humanize(d.visibility_role)}</Badge>
                        </td>
                        <td className={`${t.td} max-w-56 truncate font-mono text-xs`} title={d.blob_name}>
                          {d.blob_name}
                        </td>
                        <td className={t.td}>{d.chunk_count}</td>
                        <td className={`${t.td} text-right`}>
                          <Button size="sm" variant="secondary" onClick={() => setForm(newVersionOf(d))} aria-label={`New version of ${d.title}`}>
                            New version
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
