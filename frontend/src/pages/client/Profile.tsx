import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { Profile, ProfileField, ProfileInput } from "../../api/types.ts";
import {
  Button,
  Card,
  DescriptionList,
  EmptyState,
  ErrorNotice,
  LoadingBlock,
  Notice,
  PageHeader,
  TextField,
} from "../../components/ui.tsx";
import { EMPTY_PROFILE, formFromProfile, type ProfileForm, validateProfile } from "../../domain/profileRules.ts";
import { formatDate, formatDateTime } from "../../lib/format.ts";

const ALL_FIELDS: ProfileField[] = ["full_name", "date_of_birth", "phone", "email", "pan", "aadhaar_last4", "address"];
const REVEAL_SECONDS = 30;

function PrivacyNotice() {
  return (
    <Notice tone="info">
      <strong>Your details are protected.</strong> They are encrypted when stored and shown masked. Only you can reveal them, and each reveal is recorded in the
      audit trail (never the values). Our staff only ever see masked details. We never store your full Aadhaar number.
    </Notice>
  );
}

function ProfileFormCard({ initial, creating, onDone }: { initial: ProfileForm; creating: boolean; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<ProfileForm>(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: (input: ProfileInput) => api.profile.save(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["profile"] });
      onDone();
    },
  });
  const set = (patch: Partial<ProfileForm>) => setValues((v) => ({ ...v, ...patch }));

  const server: Record<string, string> = {};
  if (isApiError(save.error) && save.error.code === "VALIDATION_ERROR") {
    for (const d of save.error.details) server[d.field.split(/[./]/).pop() ?? d.field] = d.issue;
  }
  const fe = (name: string) => errors[name] ?? server[name];

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    save.reset();
    const result = validateProfile(values);
    setErrors(result.errors);
    if (result.input) save.mutate(result.input);
  }

  return (
    <Card title={creating ? "Add your details" : "Edit your details"} actions={!creating && <Button variant="ghost" size="sm" onClick={onDone}>Cancel</Button>}>
      <form onSubmit={onSubmit} noValidate autoComplete="off" className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Full name" value={values.full_name} onChange={(e) => set({ full_name: e.target.value })} error={fe("full_name")} />
          <TextField label="Date of birth" type="date" value={values.date_of_birth} onChange={(e) => set({ date_of_birth: e.target.value })} error={fe("date_of_birth")} />
          <TextField label="Mobile number" inputMode="numeric" value={values.phone} onChange={(e) => set({ phone: e.target.value })} error={fe("phone")} />
          <TextField label="Email" type="email" value={values.email} onChange={(e) => set({ email: e.target.value })} error={fe("email")} />
          <TextField label="PAN (optional)" value={values.pan} onChange={(e) => set({ pan: e.target.value.toUpperCase() })} error={fe("pan")} maxLength={10} />
          <TextField
            label="Aadhaar, last 4 digits (optional)"
            inputMode="numeric"
            value={values.aadhaar_last4}
            onChange={(e) => set({ aadhaar_last4: e.target.value })}
            error={fe("aadhaar_last4")}
            maxLength={12}
            hint="Only the last 4 digits. Never enter the full number."
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <TextField label="Address" value={values.line1} onChange={(e) => set({ line1: e.target.value })} error={fe("line1")} />
          </div>
          <TextField label="City" value={values.city} onChange={(e) => set({ city: e.target.value })} error={fe("city")} />
          <TextField label="State" value={values.state} onChange={(e) => set({ state: e.target.value })} error={fe("state")} />
          <TextField label="PIN code" inputMode="numeric" value={values.pincode} onChange={(e) => set({ pincode: e.target.value })} error={fe("pincode")} maxLength={6} />
        </div>
        <ErrorNotice error={save.error && !Object.keys(server).length ? save.error : null} title="Your details were not saved" />
        <Button type="submit" loading={save.isPending}>
          {creating ? "Save my details" : "Save changes"}
        </Button>
      </form>
    </Card>
  );
}

function DetailsCard({ profile, revealed, onReveal, onHide, revealing, onEdit, editing }: {
  profile: Profile;
  revealed: Partial<ProfileInput> | null;
  onReveal: () => void;
  onHide: () => void;
  revealing: boolean;
  onEdit: () => void;
  editing: boolean;
}) {
  const a = revealed?.address ?? profile.address;
  const val = <K extends keyof ProfileInput>(key: K, masked: string | null) => {
    const full = revealed?.[key];
    return typeof full === "string" ? full : (masked ?? "—");
  };
  return (
    <Card
      title="My details"
      actions={
        <span className="flex gap-2">
          {revealed ? (
            <Button size="sm" variant="secondary" onClick={onHide}>
              Hide details
            </Button>
          ) : (
            <Button size="sm" variant="secondary" loading={revealing} onClick={onReveal}>
              Reveal details
            </Button>
          )}
          <Button size="sm" loading={editing} onClick={onEdit}>
            Edit details
          </Button>
        </span>
      }
    >
      <DescriptionList
        items={[
          { label: "Full name", value: val("full_name", profile.full_name) },
          { label: "Date of birth", value: revealed?.date_of_birth ? formatDate(revealed.date_of_birth) : profile.date_of_birth },
          { label: "Mobile number", value: val("phone", profile.phone) },
          { label: "Email", value: val("email", profile.email) },
          { label: "PAN", value: val("pan", profile.pan) },
          { label: "Aadhaar", value: revealed ? (revealed.aadhaar_last4 ? `XXXX XXXX ${revealed.aadhaar_last4}` : "—") : (profile.aadhaar_last4 ?? "—") },
          { label: "Address", value: `${a.line1}, ${a.city}, ${a.state} ${a.pincode}` },
          { label: "Last updated", value: formatDateTime(profile.updated_at) },
        ]}
      />
      <p className="mt-3 text-xs text-slate-500">
        {revealed ? `Showing your full details for ${REVEAL_SECONDS} seconds. This was recorded in your audit trail.` : "Values are masked. Reveal them only when you need to."}
      </p>
    </Card>
  );
}

function SearchDetails() {
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  const results = useQuery({
    queryKey: ["profile", "search", term],
    queryFn: () => api.profile.search(term),
    enabled: term.length >= 2,
    retry: false,
  });
  return (
    <Card title="Search my details">
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setTerm(text.trim());
        }}
        className="flex items-end gap-2"
      >
        <div className="flex-1">
          <TextField label="Search my details" placeholder="e.g. Bengaluru, phone, PAN" value={text} onChange={(e) => setText(e.target.value)} hint="At least 2 characters. Results are masked." />
        </div>
        <Button type="submit" variant="secondary">
          Search
        </Button>
      </form>
      {term.length >= 2 && (
        <div className="mt-4" aria-live="polite">
          {results.isPending ? (
            <LoadingBlock />
          ) : results.isError ? (
            <ErrorNotice error={results.error} />
          ) : results.data.items.length === 0 ? (
            <p className="text-sm text-slate-600">Nothing in your details matches “{term}”.</p>
          ) : (
            <ul aria-label="Matches" className="divide-y divide-slate-100">
              {results.data.items.map((m) => (
                <li key={m.field} className="flex justify-between gap-3 py-2 text-sm">
                  <span className="font-medium text-slate-900">{m.label}</span>
                  <span className="text-slate-700">{m.value}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

export function ProfilePage() {
  const profile = useQuery({ queryKey: ["profile"], queryFn: api.profile.get, retry: false });
  const [revealed, setRevealed] = useState<Partial<ProfileInput> | null>(null);
  const [form, setForm] = useState<ProfileForm | null>(null);
  const [saved, setSaved] = useState(false);

  const reveal = useMutation({ mutationFn: () => api.profile.reveal(ALL_FIELDS), onSuccess: (r) => setRevealed(r.values) });
  const edit = useMutation({
    mutationFn: () => api.profile.reveal(ALL_FIELDS),
    onSuccess: (r) => setForm(formFromProfile(r.values as ProfileInput)),
  });

  // Revealed values disappear on their own (and never go into the query cache).
  useEffect(() => {
    if (!revealed) return;
    const id = window.setTimeout(() => setRevealed(null), REVEAL_SECONDS * 1000);
    return () => window.clearTimeout(id);
  }, [revealed]);

  const noProfile = isApiError(profile.error) && profile.error.status === 404;
  return (
    <>
      <PageHeader title="My details" subtitle="Keep your details up to date so quotes and claims are quicker." />
      <div className="space-y-6">
        <PrivacyNotice />
        {saved && <Notice tone="success">Your details were saved.</Notice>}
        {profile.isPending ? (
          <LoadingBlock />
        ) : noProfile ? (
          form ? (
            <ProfileFormCard initial={form} creating onDone={() => { setForm(null); setSaved(true); }} />
          ) : (
            <>
              <EmptyState title="You haven't added your details yet">Add them once and we'll keep them safe.</EmptyState>
              <ProfileFormCard initial={EMPTY_PROFILE} creating onDone={() => setSaved(true)} />
            </>
          )
        ) : profile.isError ? (
          <ErrorNotice error={profile.error} />
        ) : form ? (
          <ProfileFormCard
            initial={form}
            creating={false}
            onDone={() => {
              setForm(null);
              setRevealed(null);
              setSaved(true);
            }}
          />
        ) : (
          <>
            <DetailsCard
              profile={profile.data}
              revealed={revealed}
              onReveal={() => reveal.mutate()}
              onHide={() => setRevealed(null)}
              revealing={reveal.isPending}
              onEdit={() => {
                setSaved(false);
                edit.mutate();
              }}
              editing={edit.isPending}
            />
            <ErrorNotice error={reveal.error ?? edit.error} />
            <SearchDetails />
          </>
        )}
      </div>
    </>
  );
}
