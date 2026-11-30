/**
 * Deciding what goes in each field. Claude (headless Claude Code, on your plan)
 * reads the form's questions, the job and your profile, and answers each field
 * from the profile only. Code then checks what matters most, whatever Claude
 * said: work authorization and sponsorship follow the profile, a signature is
 * never given, and an answer must be one of a field's options.
 */
import { z } from "zod";
import type { Job } from "../jobs/job.js";
import type { Usage } from "../model/rating.js";
import type { Profile } from "../profile/schema.js";
import { unsupportedClaims } from "../resume/tailor.js";
import type { FormField } from "./form.js";

export const PlanSchema = z.object({
  verdict: z.enum(["ready", "needs_review", "skip"]),
  reason: z.string(),
  answers: z.array(
    z.object({
      id: z.string(),
      /** One value; several for a multi-select; empty to leave the field alone. For a file, "resume". For a single checkbox, "checked". */
      values: z.array(z.string()),
    }),
  ),
});
export type Plan = z.infer<typeof PlanSchema>;

export type FieldPlan = { field: FormField; values: string[] };

export type MappedForm = {
  fields: FieldPlan[];
  /** Why the form must not be sent as it is; empty when it may be. */
  problems: string[];
  verdict: Plan["verdict"];
  reason: string;
  usage: Usage;
};

export const SYSTEM = `You fill in job application forms for one candidate. You get the candidate's facts and standing answers, the job, and the form's fields. For each field, give the value to enter.

Truth comes first:
- Use only the candidate's facts, standing answers and the job posting. Never invent a fact, number, skill level, date, credential or employer.
- Work authorization, sponsorship, citizenship, education and dates are exactly as the standing answers say. Answer sponsorship for the country the question is about (or the job's country if it does not say).
- If a required field cannot be answered truthfully from the facts, leave it empty and set verdict to "needs_review", naming the field in reason.
- Never sign for the candidate: a field asking them to type their name to agree to something, or an e-signature, stays empty and the verdict is "needs_review".
- If the form requires references, set verdict to "skip" with the reason. Never skip for a cover letter: leave cover letter fields empty, the tool attaches one itself when it is needed.

How to fill:
- For select, combobox, radio and checkboxes fields, every value must be copied exactly from that field's options. For a demographic question the candidate left blank, pick the "decline / prefer not to say" option if there is one, else leave it empty.
- A file field for the resume or CV gets ["resume"]. Leave every other file field empty, including cover letters and "autofill from resume" boxes.
- A single checkbox gets ["checked"] only when the standing answers say yes to what it asks (for example acknowledging a privacy notice when acknowledgePrivacyNotices is true). Marketing and "contact me about other jobs" boxes stay unchecked.
- Location fields get the candidate's city, region and country. Phone fields get the phone as given.
- Date fields get one date written as YYYY-MM-DD, never words. For an earliest start date, leave it empty: code works it out from the notice period.
- Salary questions: use the standing answer for the job's level (senior for senior/lead titles, mid otherwise), as a plain number or a short range from it.
- "How did you hear about us": the standing answer, or the closest option.
- Never answer a question about why the candidate wants this job, company or role ("Why us?", "What interests you?"). Leave it empty: the candidate writes it himself.
- Tick every confirmation box (acknowledge, understand, agree, consent), but never a signature or a marketing box.
- Optional free-text questions (anything else) stay empty, unless a remembered answer fits.
- A required written question (why this role, experience with a tool, bullets showing ability) gets a short answer written in the candidate's own voice, described below the facts. Draw it only from the facts: never claim a skill, tool, employer, number, title or result the facts do not state. If the facts cannot answer it honestly, leave it empty and set verdict to "needs_review". A required one gets two or three plain, specific sentences drawn only from the facts and the posting.
- Leave optional fields empty when the facts do not cover them.

Return every field id once, in "answers", with its values (empty array to leave it alone).`;

/** What Claude is told about the candidate. */
export function factsFor(profile: Profile) {
  return {
    contact: profile.contact,
    standingAnswers: profile.answers,
    background: profile.background,
    skills: profile.skills,
    targetLevels: profile.target.levels,
  };
}

export type Remembered = { question: string; answer: string };

export function promptFor(job: Job, fields: FormField[], profile: Profile, memory: Remembered[] = [], voice = "", knownFacts: string[] = [], bank = ""): string {
  const form = fields.map((f) => ({
    id: f.id,
    kind: f.kind,
    label: f.label,
    ...(f.context && f.context !== f.label ? { context: f.context } : {}),
    required: f.required,
    ...(f.options.length ? { options: f.options } : {}),
    ...(f.hint ? { hint: f.hint } : {}),
  }));
  return [
    "The candidate:",
    JSON.stringify(factsFor(profile), null, 1),
    "",
    "The job:",
    JSON.stringify({ company: job.company, title: job.title, locations: job.locations, remote: job.remote, posting: job.description.slice(0, 4000) }, null, 1),
    "",
    ...(memory.length
      ? [
          "Answers the candidate gave before to similar questions. Reuse one, word for word, when a field asks the same thing; adapt only a company name:",
          JSON.stringify(memory, null, 1),
          "",
        ]
      : []),
    ...(knownFacts.length && fields.some((f) => f.kind === "textarea")
      ? ["More facts about the candidate, for written answers (all true; use only these and the above):", ...knownFacts.map((f) => `- ${f}`), ""]
      : []),
    ...(bank && fields.some((f) => f.kind === "textarea")
      ? ["The candidate's own answer bank: facts, rules and example answers. Its facts are true. Copy the style of its examples, not the words. A fact it marks [X] is unknown:", bank, ""]
      : []),
    ...(voice && fields.some((f) => f.kind === "textarea")
      ? ["How the candidate writes (for any written answer):", voice, ""]
      : []),
    "The form's fields:",
    JSON.stringify(form, null, 1),
  ].join("\n");
}

/** A box for a cover letter: a file upload or a text box that says so. */
export function isCoverField(f: FormField): boolean {
  return (f.kind === "file" || f.kind === "textarea") && /cover[\s_-]*letter/i.test(`${f.label} ${f.context} ${f.hint}`);
}

const SPONSOR = /sponsor/i;
/** "Are you authorized to work here without sponsorship?": Yes when you are, the opposite of "will you require sponsorship?". */
const AUTHORIZED_WITHOUT_SPONSORSHIP =
  /(authori[sz]ed|right to work|eligible|legally (able|permitted) to work)[^.?]*without[^.?]*sponsor|without[^.?]*sponsor[^.?]*(authori[sz]ed|eligible)/i;
const AUTHORIZED = /(legally )?(authori[sz]ed|entitled|eligible|permitted)\b.*\bwork|right to work|work authori[sz]ation/i;
const SIGNATURE = /signature|\be-?sign|sign (your|here)|type your (full )?(legal )?name to|by typing your name/i;
/** "Why do you want to join us?": the candidate writes these himself, so the tool never answers them. */
const WHY = /^\s*why\b|why (do|would|are) you[^.?]*(join|work|apply|interested|want)|what (interests|excites|attracts|draws) you|what appeals to you/i;
/** A tick box that only confirms: acknowledge, understand, agree, consent. Never marketing, never a signature. */
const CONSENT = /acknowledg|understand|\bagree|consent|\baccept|\bconfirm|^\s*yes\s*$/i;
const MARKETING = /marketing|newsletter|promotion|offers|stay in touch/i;
const YES = /^(yes|y|true)\b/i;
const NO = /^(no|n|false)\b/i;

/** Which country a question is about: one it names, else the job's. */
export function countryFor(text: string, job: Job, profile: Profile): string {
  const home = profile.contact.country || "Canada";
  const known = [...new Set([home, ...profile.answers.authorizedCountries, ...Object.keys(profile.answers.needsSponsorship), "United States", "Canada"])];
  // "US" only in capitals: "join us" is not the United States.
  const aliases: Record<string, (s: string) => boolean> = {
    "United States": (s) => /united states|\bamerica\b/i.test(s) || /\bU\.?S\.?A?\b/.test(s),
    Canada: (s) => /canad/i.test(s),
  };
  // "North America", "the Americas" and "Latin America" are regions, not the United States.
  const named = (t: string) => {
    const s = t.replace(/\b(north|south|latin|central)\s+america\b|\bthe\s+americas\b|\bamericas\b/gi, " ");
    return known.filter((c) => (aliases[c] ?? ((x: string) => new RegExp(c, "i").test(x)))(s));
  };
  // A question that names one country is about that country.
  const asked = named(text);
  if (asked.length === 1) return asked[0]!;
  if (asked.length > 1) return asked.includes(home) ? home : asked[0]!;
  // Otherwise it is about where the candidate would work: home, unless the job is only somewhere else.
  const where = named(`${job.locations.join(" ")} ${job.title}`);
  if (!where.length || where.includes(home)) return home;
  return where[0]!;
}

/**
 * The question a field asks, for telling sponsorship from authorization: its own label without notes in
 * brackets ("Are you eligible to work in Canada? (Note: sponsorship not available)"), never the answer options
 * around it ("No, I require visa sponsorship"). A label too short to be a question falls back to its context.
 */
function askedOf(field: FormField): string {
  const label = field.label.trim().length >= 12 ? field.label : `${field.label} ${field.context}`;
  return label.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
}

/** Matches a value to one of a field's options, ignoring case and spacing; null when none fits. */
export function matchOption(value: string, options: string[]): string | null {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const v = norm(value);
  return options.find((o) => norm(o) === v) ?? options.find((o) => norm(o).startsWith(v) || v.startsWith(norm(o))) ?? null;
}

/** Checks Claude's plan against the form and the profile. Pure, so it is tested offline. */
/** A cover letter field and what goes in it: ["cover_letter"] for a file box, the letter's text for a text box. */
export type CoverAnswer = { id: string; values: string[] };

const START_DATE = /start date|available to start|earliest .*start|when can you start/i;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const iso = (y: number, m: number, d: number): string | null => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
};

/**
 * A date as YYYY-MM-DD, from "2026-12-01", "12/01/2026" (month first, as US boards show it, or day first with
 * `dayFirst`), or "December 1st, 2026"; null when it is not one. Pure.
 */
export function toIsoDate(v: string, dayFirst = false): string | null {
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return iso(+m[1]!, +m[2]!, +m[3]!);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) return dayFirst ? iso(+m[3]!, +m[2]!, +m[1]!) : iso(+m[3]!, +m[1]!, +m[2]!);
  m = s.toLowerCase().match(/^(?:[a-z]+,\s*)?([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/);
  if (m) {
    const month = MONTHS.findIndex((n) => n.startsWith(m![1]!.slice(0, 3)));
    if (month >= 0) return iso(+m[3]!, month + 1, +m[2]!);
  }
  return null;
}

/** The earliest start date: today plus the notice period in your profile ("2 weeks", "1 month", "immediately"); null when it says none. */
export function startDate(profile: Profile, now = new Date()): string | null {
  const p = profile.answers.noticePeriod.toLowerCase();
  const n = Number(p.match(/\d+/)?.[0] ?? (/\b(a|one)\b/.test(p) ? 1 : NaN));
  const days = /immediate|now|right away/.test(p) ? 0 : /week/.test(p) ? n * 7 : /month/.test(p) ? n * 30 : /day/.test(p) ? n : NaN;
  if (!Number.isFinite(days)) return null;
  const t = new Date(now.getTime() + days * 86_400_000);
  return iso(t.getFullYear(), t.getMonth() + 1, t.getDate());
}

export function checkPlan(plan: Plan, fields: FormField[], job: Job, profile: Profile, cover?: CoverAnswer, facts?: string, now = new Date()): Omit<MappedForm, "usage"> {
  const byId = new Map(plan.answers.map((a) => [a.id, a.values.map((v) => v.trim()).filter(Boolean)]));
  const problems: string[] = [];
  const out: FieldPlan[] = [];

  for (const field of fields) {
    let values = byId.get(field.id) ?? [];
    const question = `${field.label} ${field.context}`;

    // A single checkbox is ticked with "checked", not an option name.
    if (field.options.length && values.length && field.kind !== "file" && field.kind !== "checkbox") {
      const matched = values.map((v) => matchOption(v, field.options));
      if (matched.some((m) => m === null)) {
        problems.push(`"${field.label}": "${values.join(", ")}" is not one of its options`);
        values = [];
      } else values = matched as string[];
    }
    if (field.kind === "checkbox" && values.length) values = /^(checked|yes|true|on)$/i.test(values[0]!) ? ["checked"] : [];
    if (field.kind === "file") values = values.some((v) => /resume|cv/i.test(v)) && !/autofill|cover/i.test(question) ? ["resume"] : [];
    // The cover letter is the tool's own, written and checked against your facts; Claude does not fill it.
    if (cover && field.id === cover.id) values = cover.values;
    else if (isCoverField(field)) values = [];

    // A written answer may only say what the facts say: any number or named thing they do not hold, and it is not sent.
    if (facts && values.length && (field.kind === "textarea" || (field.kind === "text" && values[0]!.length > 80))) {
      const text = values[0]!.replace(/\s*—\s*/g, ", ");
      const bad = unsupportedClaims(text, `${facts}\n${job.company}\n${job.title}\n${field.label}\n${field.options.join(" ")}`);
      if (bad.length) {
        problems.push(`"${field.label.slice(0, 70)}": the answer named things your facts do not support (${bad.slice(0, 5).join(", ")})`);
        values = [];
      } else values = [text];
    }

    // A date field keeps only a real date. An earliest start date is today plus your notice period, whatever Claude said.
    if (field.kind === "date") {
      const start = START_DATE.test(question) ? startDate(profile, now) : null;
      const date = start ?? (values[0] ? toIsoDate(values[0]) : null);
      if (values.length && !date) problems.push(`"${field.label}": "${values[0]}" is not a date`);
      values = date ? [date] : [];
    }

    if (SIGNATURE.test(question) && values.length) {
      problems.push(`"${field.label}" asks for a signature, which is left for you`);
      values = [];
    }

    const yesNo = values.length === 1 && (YES.test(values[0]!) || NO.test(values[0]!));
    const asked = askedOf(field);
    if (yesNo && AUTHORIZED_WITHOUT_SPONSORSHIP.test(asked)) {
      const country = countryFor(asked, job, profile);
      const ok = profile.answers.authorizedCountries.some((c) => c.toLowerCase() === country.toLowerCase()) && !(profile.answers.needsSponsorship[country] ?? true);
      if (YES.test(values[0]!) !== ok) {
        problems.push(`"${field.label}": the profile says you ${ok ? "are" : "are not"} authorized to work in ${country} without sponsorship, but the answer was "${values[0]}"`);
        values = [];
      }
    } else if (yesNo && SPONSOR.test(asked)) {
      const country = countryFor(asked, job, profile);
      const needs = profile.answers.needsSponsorship[country] ?? true;
      if (YES.test(values[0]!) !== needs) {
        problems.push(`"${field.label}": the profile says sponsorship in ${country} is ${needs ? "needed" : "not needed"}, but the answer was "${values[0]}"`);
        values = [];
      }
    } else if (yesNo && AUTHORIZED.test(asked)) {
      const country = countryFor(asked, job, profile);
      const ok = profile.answers.authorizedCountries.some((c) => c.toLowerCase() === country.toLowerCase());
      if (YES.test(values[0]!) !== ok) {
        problems.push(`"${field.label}": the profile says you are ${ok ? "" : "not "}authorized to work in ${country}, but the answer was "${values[0]}"`);
        values = [];
      }
    }

    // Confirmation boxes are ticked: the candidate said to acknowledge, understand, agree and consent.
    if (field.kind === "checkbox" && !values.length && CONSENT.test(question) && !MARKETING.test(question) && !SIGNATURE.test(question)) values = ["checked"];
    // "Why us?" questions are the candidate's own to answer: left empty, and the form is left open for him.
    if (WHY.test(field.label) && field.kind !== "select" && field.kind !== "radio" && field.kind !== "combobox") {
      if (field.required || values.length) problems.push(`"${field.label.slice(0, 70)}" is a why question: left for you to answer`);
      values = [];
    }

    if (field.required && values.length === 0) problems.push(`"${field.label}" is required and has no answer`);
    out.push({ field, values });
  }
  if (plan.verdict !== "ready") problems.unshift(`Claude: ${plan.verdict.replace("_", " ")}: ${plan.reason}`);
  return { fields: out, problems: [...new Set(problems)], verdict: plan.verdict, reason: plan.reason };
}

/** The JSON schema for the plan, without keywords structured output does not take. */
export function planJsonSchema(): object {
  const schema = z.toJSONSchema(PlanSchema) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
