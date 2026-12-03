import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { Accordion, Eyebrow, HeroArt, ProductBadge, SectionHeading } from "../components/visual.tsx";
import { BRAND, PRODUCT_COPY, VALUE_PROPS } from "../content/copy.ts";
import { FAQ, FOOTER_NOTE, HERO_CHIPS, LANDING_NAV, MASK_EXAMPLES, PRIVACY_POINTS, STEPS } from "../content/landing.ts";
import { PRODUCT_ORDER, PRODUCTS } from "../domain/products.ts";
import { formatInr } from "../lib/format.ts";

const LINK_BASE = "inline-flex items-center justify-center gap-2 rounded-xl font-semibold shadow-sm transition active:scale-[0.98]";
function LinkButton({ to, children, variant = "primary", size = "md" }: { to: string; children: ReactNode; variant?: "primary" | "light" | "outline"; size?: "sm" | "md" | "lg" }) {
  const look = {
    primary: "bg-teal-700 text-white hover:bg-teal-800",
    light: "bg-white text-teal-800 hover:bg-teal-50",
    outline: "bg-transparent text-white ring-1 ring-inset ring-white/40 hover:bg-white/10",
  }[variant];
  const dims = { sm: "px-3.5 py-1.5 text-sm", md: "px-4 py-2 text-sm", lg: "px-6 py-3 text-base" }[size];
  return (
    <Link to={to} className={`${LINK_BASE} ${look} ${dims}`}>
      {children}
    </Link>
  );
}

const VALUE_ICONS = [
  "M20 12a8 8 0 1 1-8-8M12 8v4l3 2M20 4v4h-4",
  "M4 6h16M4 12h10M4 18h6M17 14l3 3-3 3",
  "M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z",
  "M5 5h14v10H9l-4 4z",
];

function Logo({ light = false }: { light?: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden="true" className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-teal-500 to-teal-800 text-sm font-bold text-white shadow-sm">
        I
      </span>
      <span className={`font-display text-lg font-extrabold tracking-tight ${light ? "text-white" : "text-slate-900"}`}>{BRAND.name}</span>
    </span>
  );
}

function LandingHeader() {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 sm:px-6">
        <Link to="/" aria-label={`${BRAND.name} home`}>
          <Logo />
        </Link>
        <nav aria-label="Sections" id="landing-nav" className={`${open ? "flex" : "hidden"} order-last w-full flex-col gap-1 md:order-none md:flex md:w-auto md:flex-1 md:flex-row md:justify-center`}>
          {LANDING_NAV.map((item) => (
            <a key={item.href} href={item.href} onClick={close} className="rounded-lg px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900">
              {item.label}
            </a>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            aria-expanded={open}
            aria-controls="landing-nav"
            onClick={() => setOpen((o) => !o)}
            className="rounded-xl bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 shadow-sm ring-1 ring-inset ring-slate-300 md:hidden"
          >
            Menu
          </button>
          <LinkButton to="/login" size="sm">
            Sign in
          </LinkButton>
        </div>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section aria-labelledby="hero-h" className="hero-gradient relative overflow-hidden text-white">
      <div className="mx-auto grid max-w-7xl items-center gap-8 px-4 py-14 sm:px-6 lg:grid-cols-2 lg:py-20">
        <div className="animate-slide-up">
          <Eyebrow onDark>Car · Health · Home</Eyebrow>
          <h1 id="hero-h" className="font-display mt-3 text-4xl font-extrabold leading-[1.08] tracking-tight sm:text-5xl lg:text-6xl">
            {BRAND.tagline}
          </h1>
          <p className="mt-5 max-w-xl text-lg text-teal-50">{BRAND.promise}</p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <LinkButton to="/login" variant="light" size="lg">
              Get started
            </LinkButton>
            <a href="#how" className={`${LINK_BASE} bg-transparent px-6 py-3 text-base text-white ring-1 ring-inset ring-white/40 hover:bg-white/10`}>
              See how it works
            </a>
          </div>
          <ul aria-label="At a glance" className="mt-8 flex flex-wrap gap-2">
            {HERO_CHIPS.map((c) => (
              <li key={c} className="rounded-full bg-white/10 px-3 py-1 text-xs font-medium text-teal-50 ring-1 ring-inset ring-white/25">
                {c}
              </li>
            ))}
          </ul>
        </div>
        <div className="animate-fade-in mx-auto w-full max-w-md lg:max-w-none">
          <HeroArt className="h-auto w-full" />
        </div>
      </div>
    </section>
  );
}

function Products() {
  return (
    <section id="products" aria-labelledby="products-h" className="scroll-mt-20 bg-slate-50 py-16 sm:py-20">
      <div className="mx-auto max-w-7xl px-4 sm:px-6">
        <div id="products-h">
          <SectionHeading eyebrow="Our products" title="Cover for the things that matter most" text="Three products, priced to your details, with the amount of cover and deductible you choose." />
        </div>
        <div className="mt-10 grid gap-6 md:grid-cols-3">
          {PRODUCT_ORDER.map((type) => {
            const copy = PRODUCT_COPY[type];
            const p = PRODUCTS[type];
            return (
              <article key={type} aria-label={p.label} className="group flex flex-col rounded-3xl border border-slate-200/80 bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-lg">
                <ProductBadge type={type} size="lg" />
                <h3 className="font-display mt-5 text-xl font-extrabold tracking-tight text-slate-900">{copy.headline}</h3>
                <p className="mt-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{p.label}</p>
                <p className="mt-3 text-slate-600">{copy.blurb}</p>
                <ul className="mt-4 space-y-1.5 text-sm text-slate-700">
                  {copy.points.map((pt) => (
                    <li key={pt} className="flex gap-2">
                      <span aria-hidden="true" className="text-teal-700">
                        ✓
                      </span>
                      {pt}
                    </li>
                  ))}
                </ul>
                <p className="mt-5 rounded-xl bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800">{`Cover ${formatInr(p.coverageMin)} – ${formatInr(p.coverageMax)}`}</p>
                <Link to="/login" className="mt-4 inline-flex items-center gap-1 text-sm font-semibold text-teal-700 hover:underline">
                  Sign in to get a quote <span aria-hidden="true">→</span>
                </Link>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function HowItWorks() {
  return (
    <section id="how" aria-labelledby="how-h" className="scroll-mt-20 bg-white py-16 sm:py-20">
      <div className="mx-auto max-w-7xl px-4 sm:px-6">
        <div id="how-h">
          <SectionHeading eyebrow="How it works" title="From first question to paid claim, in four steps" align="center" />
        </div>
        <ol aria-label="Steps" className="mt-12 grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((s, i) => (
            <li key={s.title} className="relative">
              <span className="font-display flex h-12 w-12 items-center justify-center rounded-2xl bg-teal-700 text-lg font-extrabold text-white shadow-md">{i + 1}</span>
              {i < STEPS.length - 1 && <span aria-hidden="true" className="absolute left-14 top-6 hidden h-px w-[calc(100%-3.5rem)] bg-gradient-to-r from-teal-300 to-transparent lg:block" />}
              <h3 className="font-display mt-4 text-lg font-extrabold text-slate-900">{s.title}</h3>
              <p className="mt-1 text-slate-600">{s.text}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function Why() {
  return (
    <section id="why" aria-labelledby="why-h" className="scroll-mt-20 bg-slate-50 py-16 sm:py-20">
      <div className="mx-auto max-w-7xl px-4 sm:px-6">
        <div id="why-h">
          <SectionHeading eyebrow="Why Insure" title="Insurance you can understand and follow" />
        </div>
        <ul className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {VALUE_PROPS.map((v, i) => (
            <li key={v.title} className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm">
              <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-teal-50 text-teal-700">
                <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d={VALUE_ICONS[i % VALUE_ICONS.length]} />
                </svg>
              </span>
              <p className="font-display mt-4 font-extrabold text-slate-900">{v.title}</p>
              <p className="mt-1 text-sm text-slate-600">{v.text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Privacy() {
  return (
    <section id="privacy" aria-labelledby="privacy-h" className="scroll-mt-20 bg-slate-900 py-16 text-white sm:py-20">
      <div className="mx-auto grid max-w-7xl items-center gap-10 px-4 sm:px-6 lg:grid-cols-2">
        <div>
          <Eyebrow onDark>Privacy and security</Eyebrow>
          <h2 id="privacy-h" className="font-display mt-1 text-2xl font-extrabold tracking-tight sm:text-3xl">
            Your details stay yours
          </h2>
          <p className="mt-2 max-w-xl text-slate-300">We treat personal information as something you lend us, not something we own.</p>
          <ul className="mt-6 space-y-3">
            {PRIVACY_POINTS.map((p) => (
              <li key={p} className="flex gap-3 text-slate-200">
                <span aria-hidden="true" className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-teal-500/20 text-xs text-teal-300">
                  ✓
                </span>
                {p}
              </li>
            ))}
          </ul>
        </div>
        <div className="rounded-3xl bg-white/5 p-6 ring-1 ring-inset ring-white/15">
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-teal-300">What staff see (example)</p>
          <dl className="mt-4 divide-y divide-white/10">
            {MASK_EXAMPLES.map((m) => (
              <div key={m.label} className="flex items-center justify-between gap-4 py-3">
                <dt className="text-sm text-slate-400">{m.label}</dt>
                <dd className="font-mono text-sm tracking-wide text-white">{m.value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-xs text-slate-400">Only you can reveal the full values, and each reveal is logged.</p>
        </div>
      </div>
    </section>
  );
}

function Faq() {
  return (
    <section id="faq" aria-labelledby="faq-h" className="scroll-mt-20 bg-white py-16 sm:py-20">
      <div className="mx-auto max-w-3xl px-4 sm:px-6">
        <div id="faq-h">
          <SectionHeading eyebrow="FAQ" title="Questions people ask before they buy" align="center" />
        </div>
        <div className="mt-10">
          <Accordion items={FAQ.map((f) => ({ q: f.q, a: <p>{f.a}</p> }))} />
        </div>
      </div>
    </section>
  );
}

function CtaBand() {
  return (
    <section aria-labelledby="cta-h" className="bg-slate-50 px-4 pb-16 sm:px-6 sm:pb-20">
      <div className="hero-gradient mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-6 rounded-3xl p-8 text-white shadow-lg sm:p-12">
        <div className="max-w-xl">
          <h2 id="cta-h" className="font-display text-2xl font-extrabold tracking-tight sm:text-3xl">
            Ready to see your price?
          </h2>
          <p className="mt-2 text-teal-50">Sign in, answer a few questions and your quote appears before you buy.</p>
        </div>
        <div className="flex flex-wrap gap-3">
          <LinkButton to="/login" variant="light" size="lg">
            Sign in
          </LinkButton>
        </div>
      </div>
    </section>
  );
}

function LandingFooter() {
  return (
    <footer className="bg-slate-950 text-slate-300">
      <div className="mx-auto grid max-w-7xl gap-8 px-4 py-12 sm:px-6 md:grid-cols-[1.5fr_1fr_1fr]">
        <div>
          <Logo light />
          <p className="mt-3 max-w-xs text-sm text-slate-400">{BRAND.tagline}</p>
          <p className="mt-1 text-sm text-slate-500">{BRAND.footer}</p>
        </div>
        <nav aria-label="Footer sections">
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">Explore</p>
          <ul className="mt-3 space-y-2 text-sm">
            {LANDING_NAV.map((item) => (
              <li key={item.href}>
                <a href={item.href} className="transition hover:text-white">
                  {item.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">Get started</p>
          <ul className="mt-3 space-y-2 text-sm">
            <li>
              <Link to="/login" className="transition hover:text-white">
                Sign in
              </Link>
            </li>
          </ul>
        </div>
      </div>
      <div className="border-t border-white/10">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-slate-500 sm:px-6">
          <p>
            © {BRAND.name} · {BRAND.footer}
          </p>
          <p>{FOOTER_NOTE}</p>
        </div>
      </div>
    </footer>
  );
}

/** Public landing page: static content only, it makes no API calls. Signed-in users never see it (App redirects). */
export function LandingPage() {
  return (
    <div className="min-h-screen bg-white text-slate-900">
      <LandingHeader />
      <main>
        <Hero />
        <Products />
        <HowItWorks />
        <Why />
        <Privacy />
        <Faq />
        <CtaBand />
      </main>
      <LandingFooter />
    </div>
  );
}
