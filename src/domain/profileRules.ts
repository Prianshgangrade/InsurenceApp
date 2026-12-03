// Client-details rules (context/02 section 9). UX only: the service validates again and never echoes PII back.
import type { ProfileInput } from "../api/types.ts";
import { todayUtc } from "../lib/format.ts";

export interface ProfileForm {
  full_name: string;
  date_of_birth: string;
  phone: string;
  email: string;
  pan: string;
  aadhaar_last4: string;
  line1: string;
  city: string;
  state: string;
  pincode: string;
}
export const EMPTY_PROFILE: ProfileForm = {
  full_name: "",
  date_of_birth: "",
  phone: "",
  email: "",
  pan: "",
  aadhaar_last4: "",
  line1: "",
  city: "",
  state: "",
  pincode: "",
};

export const PHONE_RE = /^[6-9]\d{9}$/;
export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Whole years between a YYYY-MM-DD birth date and today's UTC date. */
export function ageOn(dob: string, today: string): number {
  const [y, m, d] = dob.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

export function validateProfile(v: ProfileForm, today: string = todayUtc()): { errors: Record<string, string>; input: ProfileInput | null } {
  const errors: Record<string, string> = {};
  const name = v.full_name.trim();
  if (name.length < 2 || name.length > 100) errors.full_name = "Enter your full name (2 to 100 characters).";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date_of_birth) || Number.isNaN(Date.parse(v.date_of_birth))) {
    errors.date_of_birth = "Enter your date of birth.";
  } else if (ageOn(v.date_of_birth, today) < 18 || ageOn(v.date_of_birth, today) > 99) {
    errors.date_of_birth = "You must be between 18 and 99 years old.";
  }
  const phone = v.phone.replace(/[\s-]/g, "");
  if (!PHONE_RE.test(phone)) errors.phone = "Enter a 10-digit mobile number starting with 6, 7, 8 or 9.";
  const email = v.email.trim();
  if (!EMAIL_RE.test(email) || email.length > 120) errors.email = "Enter a valid email address.";
  const pan = v.pan.trim().toUpperCase();
  if (pan && !PAN_RE.test(pan)) errors.pan = "A PAN looks like ABCDE1234F.";
  const aadhaar = v.aadhaar_last4.trim();
  if (aadhaar && !/^\d{4}$/.test(aadhaar)) errors.aadhaar_last4 = "Enter only the last 4 digits of your Aadhaar. We never store the full number.";
  if (v.line1.trim().length < 3 || v.line1.trim().length > 120) errors.line1 = "Enter your address (3 to 120 characters).";
  if (v.city.trim().length < 2 || v.city.trim().length > 60) errors.city = "Enter your city.";
  if (v.state.trim().length < 2 || v.state.trim().length > 60) errors.state = "Enter your state.";
  if (!/^[1-9]\d{5}$/.test(v.pincode.trim())) errors.pincode = "Enter a 6-digit PIN code.";
  if (Object.keys(errors).length > 0) return { errors, input: null };
  return {
    errors,
    input: {
      full_name: name,
      date_of_birth: v.date_of_birth,
      phone,
      email,
      pan: pan || null,
      aadhaar_last4: aadhaar || null,
      address: { line1: v.line1.trim(), city: v.city.trim(), state: v.state.trim(), pincode: v.pincode.trim() },
    },
  };
}

export function formFromProfile(p: ProfileInput): ProfileForm {
  return {
    full_name: p.full_name,
    date_of_birth: p.date_of_birth,
    phone: p.phone,
    email: p.email,
    pan: p.pan ?? "",
    aadhaar_last4: p.aadhaar_last4 ?? "",
    line1: p.address.line1,
    city: p.address.city,
    state: p.address.state,
    pincode: p.address.pincode,
  };
}
