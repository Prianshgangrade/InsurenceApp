// Copy for the public landing page. Every sentence states something the platform really does (see context/ and
// content/copy.ts): no customer counts, ratings, testimonials, discounts, settlement rates, "24/7" or payout SLAs.

export const LANDING_NAV = [
  { href: "#products", label: "Products" },
  { href: "#how", label: "How it works" },
  { href: "#why", label: "Why Insure" },
  { href: "#privacy", label: "Privacy" },
  { href: "#faq", label: "FAQ" },
] as const;

export const HERO_CHIPS = ["Quote valid for 24 hours", "Cover runs for 365 days", "Your details are encrypted"];

export const STEPS = [
  {
    title: "Choose",
    text: "Browse plans for Auto, Health and Home, compare up to three side by side, or tell us what you need and we'll rank them for you.",
  },
  {
    title: "Get your quote",
    text: "Share a few details. Our underwriting engine prices your cover and shows your premium before you buy. A quote stays valid for 24 hours.",
  },
  {
    title: "Pay and you're covered",
    text: "Pay online (payments are simulated in this demo). Your cover starts the day you pay and runs for 365 days.",
  },
  {
    title: "Claim and track",
    text: "File a claim online and follow it from Submitted to Paid, with a notification and a full history at every step.",
  },
];

export const PRIVACY_POINTS = [
  "Personal details are encrypted when they are stored.",
  "They are shown masked, and only you can reveal them.",
  "Every reveal is recorded in the audit trail, without the values themselves.",
  "Our staff only ever see masked details.",
  "The assistant removes PAN, Aadhaar, phone, email and card numbers from your questions before using them.",
];

/** Illustrative masking examples (context/04 section 8). */
export const MASK_EXAMPLES = [
  { label: "PAN", value: "ABCDE****F" },
  { label: "Mobile", value: "******3210" },
  { label: "Email", value: "a***@example.com" },
  { label: "Aadhaar", value: "XXXX XXXX 1234" },
];

export const FAQ = [
  {
    q: "How long is a quote valid?",
    a: "A quote is valid for 24 hours from the moment you get it. After that, simply request a new one.",
  },
  {
    q: "When does my cover start, and how long does it last?",
    a: "Your cover starts on the day your premium is paid and runs for 365 days.",
  },
  {
    q: "What is a deductible, and how much will a claim pay?",
    a: "The deductible is the part of a claim you bear yourself. You choose it when you get a quote, up to 20% of your cover. A claim pays the lower of the amount you claimed and your cover, minus your deductible.",
  },
  {
    q: "Can a quote be declined?",
    a: "Yes. Every quote gets a risk score from the details you give. If the score is 80 or higher we cannot offer cover and the quote is declined.",
  },
  {
    q: "How do I make a claim?",
    a: "Sign in and choose File a claim. You need an active policy, an incident that happened during the policy term, and an amount that is not above your cover. A claims officer reviews it and it moves from Submitted to Under review, then Approved or Rejected, and finally Paid. You get a notification at each step and can see the full history.",
  },
  {
    q: "Can I cancel a policy?",
    a: "A policy that is waiting for payment can be cancelled at no cost. If you cancel an active policy, no premium is refunded.",
  },
  {
    q: "How are my personal details protected?",
    a: "They are encrypted when stored and shown masked. Only you can reveal them, every reveal is recorded in the audit trail without the values, and our staff only see masked details.",
  },
  {
    q: "What can the assistant help with?",
    a: "Ask it how things work, such as quotes, payments, claims or your details. It answers from our own policy documents and shows the sources it used. If it cannot find a reliable answer it says so and passes your question to a claims officer.",
  },
];

export const FOOTER_NOTE = "Demo environment: payments are simulated.";
