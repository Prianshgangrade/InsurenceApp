// Product voice in one place. Every claim here describes something the platform really does (see context/): no
// invented guarantees, SLAs or discounts.
import type { ProductType } from "../api/types.ts";

export const BRAND = {
  name: "Insure",
  tagline: "Insurance that keeps its promises.",
  promise: "Get a quote in minutes, pay online and follow every claim step by step, with real people reviewing each decision.",
  footer: "Cover you can understand.",
  demoNote: "Demo environment: payments are simulated.",
};

export interface ProductCopy {
  headline: string;
  blurb: string;
  cta: string;
  /** an emoji-free, accessible accent shown on the product tiles */
  accent: string;
  points: string[];
}

export const PRODUCT_COPY: Record<ProductType, ProductCopy> = {
  AUTO: {
    headline: "Drive with confidence.",
    blurb: "Accidents, theft, fire and floods happen. Cover that turns a bad day on the road into a simple claim, not a bad year.",
    cta: "Explore car plans",
    accent: "from-sky-500 to-cyan-600",
    points: ["Cover for accidental damage and theft", "Choose the deductible that suits you", "Claim online, track it live"],
  },
  HEALTH: {
    headline: "Care for the people you love.",
    blurb: "Hospital stays, surgery and emergencies covered, so you can focus on getting better instead of on the bill.",
    cta: "Explore health plans",
    accent: "from-rose-500 to-pink-600",
    points: ["Hospitalisation and surgery cover", "Cover from ₹3 lakh up to ₹1 crore", "Family-friendly plans"],
  },
  HOME: {
    headline: "Protect the place you call home.",
    blurb: "From fire and floods to burglary, safeguard your walls, your belongings and your peace of mind.",
    cta: "Explore home plans",
    accent: "from-amber-500 to-orange-600",
    points: ["Fire, storm, flood and theft cover", "Cover from ₹10 lakh up to ₹5 crore", "Flood-zone plans available"],
  },
};

export const VALUE_PROPS = [
  { title: "Clear pricing", text: "You see your premium before you buy. No surprises at checkout." },
  { title: "Claims you can follow", text: "Every claim has a live status and a full history, from filing to payout." },
  { title: "Your details stay yours", text: "Personal details are encrypted and shown masked. Only you can reveal them." },
  { title: "Ask anything", text: "Our assistant answers from our own policy documents and shows its sources." },
];

export const LOGIN_POINTS = [
  "Quotes in minutes for car, health and home",
  "Pay online and get your policy activated",
  "File a claim and watch it move to payout",
];

export const DID_YOU_KNOW = [
  "A quote stays valid for 24 hours: take your time to compare.",
  "Your cover starts the day you pay and runs for 365 days.",
  "A higher deductible usually means a lower premium.",
];
