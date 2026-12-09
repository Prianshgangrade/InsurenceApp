// Prompt-injection incidents and bans (context/02 section 10, 04 section 9). Labels and the one client-side rule
// (the ban reason); the server stays authoritative.
import type { IncidentPattern, IncidentSource } from "../api/types.ts";

export const BAN_REASON_MIN = 10;
export const BAN_REASON_MAX = 300;
export const UNBAN_REASON_MAX = 300;

export const SOURCE_LABEL: Record<IncidentSource, string> = {
  ASSISTANT_QUESTION: "Assistant question",
  CLAIM_DESCRIPTION: "Claim description",
  CLAIM_DOCUMENT: "Claim document",
  AGENT_MESSAGE: "Agent message",
};

export const PATTERN_LABEL: Record<IncidentPattern, string> = {
  IGNORE_INSTRUCTIONS: "Tells the AI to ignore its rules",
  ROLE_OVERRIDE: "Tries to change the AI's role",
  PROMPT_PROBE: "Asks for the AI's hidden prompt",
  VERDICT_FORCING: "Tries to dictate the verdict",
  TAG_BREAKOUT: "Fake prompt tags",
  CHAT_MARKUP: "Chat-format markers",
  JAILBREAK_PHRASE: "Jailbreak wording",
};

/** Tables show the LAST 8 characters of an id (the seeded users' ids differ only at the end; random ids vary
 * everywhere); the full id is in the tooltip and on the person's own page. */
export const shortId = (id: string): string => `…${id.slice(-8)}`;

export function validateBanReason(text: string): string | null {
  const len = text.trim().length;
  if (len < BAN_REASON_MIN) return `Give a reason of at least ${BAN_REASON_MIN} characters.`;
  if (len > BAN_REASON_MAX) return `Keep the reason under ${BAN_REASON_MAX} characters.`;
  return null;
}

/** The unban reason is optional. */
export function validateUnbanReason(text: string): string | null {
  return text.trim().length > UNBAN_REASON_MAX ? `Keep the reason under ${UNBAN_REASON_MAX} characters.` : null;
}

/** What a ban blocks, in the admin's words (04 section 9). */
export const BAN_EFFECT =
  "A ban blocks the assistant, starting a claim submission, uploading claim documents and filing a claim. Everything else (policies, billing, notifications, reading their own claims) keeps working. It takes effect on the person's next request, and you can unban at any time.";
