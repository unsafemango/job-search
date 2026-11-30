import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bestSuggestion, fillForm, isLocationField, openForm, openSession, sameValue, submitForm, type Session } from "../src/apply/browser.js";
import { checkPlan, countryFor, matchOption, startDate, toIsoDate, type Plan } from "../src/apply/map.js";
import type { FormField } from "../src/apply/form.js";
import { applyJobs, pickJobs } from "../src/apply/run.js";
import { Store } from "../src/db.js";
import { ingest } from "../src/discover.js";
import { applyUrlFor, type Job } from "../src/jobs/job.js";
import { parseProfile } from "../src/profile/schema.js";

const NOW = new Date("2026-11-09T12:00:00Z");
const MONTHS_FOR_TEST = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const dir = mkdtempSync(path.join(tmpdir(), "apply-test-"));
const resume = path.join(dir, "Test_Resume.pdf");
writeFileSync(resume, "%PDF-1.4\n%%EOF\n");

const profile = parseProfile({
  name: "Test Person",
  target: { titles: ["software engineer"], levels: ["mid", "senior"] },
  locations: { include: [{ match: "Toronto" }], remote: true },
  contact: { firstName: "Test", lastName: "Person", email: "test@example.com", phone: "+1 416 555 0100", city: "Toronto", region: "Ontario", country: "Canada" },
  resumePath: resume,
  answers: { authorizedCountries: ["Canada"], needsSponsorship: { Canada: false, "United States": true } },
  apply: { submitGapSeconds: 0 },
});

const job: Job = {
  id: "job00001",
  source: "greenhouse",
  company: "Acme",
  title: "Software Engineer",
  url: "https://example.com/1",
  locations: ["Toronto, ON"],
  remote: false,
  postedAt: "2026-11-08T00:00:00Z",
  description: "TypeScript.",
};

const field = (id: string, label: string, over: Partial<FormField> = {}): FormField => ({
  id,
  kind: "text",
  label,
  context: label,
  required: false,
  options: [],
  value: "",
  hint: "",
  ...over,
});

describe("apply links", () => {
  it("finds the form for Greenhouse, Lever and Ashby postings", () => {
    expect(applyUrlFor("https://job-boards.greenhouse.io/affirm/jobs/8197327003")).toBe("https://job-boards.greenhouse.io/embed/job_app?for=affirm&token=8197327003");
    expect(applyUrlFor("https://boards.greenhouse.io/embed/job_app?for=acme&token=123")).toBe("https://job-boards.greenhouse.io/embed/job_app?for=acme&token=123");
    expect(applyUrlFor("https://jobs.lever.co/acme/abc-123")).toBe("https://jobs.lever.co/acme/abc-123/apply");
    expect(applyUrlFor("https://jobs.ashbyhq.com/acme/abc-123")).toBe("https://jobs.ashbyhq.com/acme/abc-123/application");
    expect(applyUrlFor("https://acme.wd5.myworkdayjobs.com/Careers/job/x")).toBeNull();
    expect(applyUrlFor("not a url")).toBeNull();
  });
});

describe("checkPlan", () => {
  const plan = (answers: Plan["answers"], verdict: Plan["verdict"] = "ready"): Plan => ({ verdict, reason: "", answers });

  it("keeps sponsorship and authorization answers to the profile, per country", () => {
    const fields = [
      field("f0", "Will you require sponsorship to work in Canada?", { kind: "radio", options: ["Yes", "No"], required: true }),
      field("f1", "Will you require sponsorship to work in the United States?", { kind: "radio", options: ["Yes", "No"] }),
      field("f2", "Are you legally authorized to work in Canada?", { kind: "radio", options: ["Yes", "No"] }),
    ];
    const good = checkPlan(plan([{ id: "f0", values: ["No"] }, { id: "f1", values: ["Yes"] }, { id: "f2", values: ["Yes"] }]), fields, job, profile);
    expect(good.problems).toEqual([]);

    const bad = checkPlan(plan([{ id: "f0", values: ["Yes"] }, { id: "f1", values: ["No"] }, { id: "f2", values: ["No"] }]), fields, job, profile);
    expect(bad.problems).toEqual([
      expect.stringContaining("sponsorship in Canada is not needed"),
      expect.stringContaining('"Will you require sponsorship to work in Canada?" is required'),
      expect.stringContaining("sponsorship in United States is needed"),
      expect.stringContaining("authorized to work in Canada"),
    ]);
    expect(bad.fields.every((f) => f.values.length === 0)).toBe(true);
  });

  it("never signs, matches options exactly, and attaches only the resume", () => {
    const fields = [
      field("f0", "Type your full legal name to sign this agreement", { required: true }),
      field("f1", "Pronouns", { kind: "combobox", options: ["He/him", "She/her", "I prefer not to say"] }),
      field("f2", "Gender", { kind: "select", options: ["Male", "Female"] }),
      field("f3", "Resume", { kind: "file", hint: "resume" }),
      field("f4", "Autofill from resume", { kind: "file" }),
      field("f5", "Cover letter", { kind: "file" }),
    ];
    const r = checkPlan(
      plan([
        { id: "f0", values: ["Test Person"] },
        { id: "f1", values: ["i prefer not to say"] },
        { id: "f2", values: ["Robot"] },
        { id: "f3", values: ["resume"] },
        { id: "f4", values: ["resume"] },
        { id: "f5", values: [] },
      ]),
      fields,
      job,
      profile,
    );
    expect(r.fields.map((f) => f.values)).toEqual([[], ["I prefer not to say"], [], ["resume"], [], []]);
    expect(r.problems).toEqual([
      expect.stringContaining("signature"),
      expect.stringContaining("is required and has no answer"),
      expect.stringContaining('"Robot" is not one of its options'),
    ]);
  });

  it("does not mistake the word design for an e-signature", () => {
    const q = "Have you built software where you had to design and implement concurrent operations?";
    const r = checkPlan(plan([{ id: "f0", values: ["Yes"] }]), [field("f0", q, { kind: "select", options: ["Yes", "No"] })], job, profile);
    expect(r.fields[0]!.values).toEqual(["Yes"]);
    expect(r.problems).toEqual([]);
  });

  it("passes on Claude's own doubts", () => {
    const r = checkPlan(plan([], "needs_review"), [], job, profile);
    expect(r.problems).toEqual(["Claude: needs review: "]);
  });

  it("finds the country a question is about, else the job's", () => {
    expect(countryFor("Do you require U.S. sponsorship?", job, profile)).toBe("United States");
    expect(countryFor("Do you require sponsorship?", job, profile)).toBe("Canada");
    expect(countryFor("Do you require sponsorship?", { ...job, locations: ["New York, United States"] }, profile)).toBe("United States");
  });

  it("reads North America and the Americas as regions, and a job that includes Canada as Canada", () => {
    const at = (...locations: string[]) => ({ ...job, locations });
    const q = "Will you now or in the future require employment visa sponsorship?";
    expect(countryFor(q, at("Remote (North America)"), profile)).toBe("Canada");
    expect(countryFor(q, at("Remote, the Americas"), profile)).toBe("Canada");
    expect(countryFor(q, at("Remote, US and select Canadian provinces"), profile)).toBe("Canada");
    expect(countryFor(q, at("Remote - USA"), profile)).toBe("United States");
    expect(countryFor("Will you need sponsorship to join us?", at("Toronto, ON"), profile)).toBe("Canada");
    expect(countryFor("Are you authorized to work in the US?", at("Remote (US or Canada)"), profile)).toBe("United States");
  });

  it("keeps right answers that the old check cleared (Cardata, Reacher, Zed, Bloomerang, Hightouch)", () => {
    const yesNo = { kind: "radio" as const, options: ["Yes", "No"], required: true };
    // Cardata: an eligibility question with a note about sponsorship.
    const cardata = field("f0", "Are you legally eligible to work in Canada? (Note: sponsorship by Cardata not available)", yesNo);
    // Reacher: the US question, with an answer option that mentions sponsorship.
    const reacher = field("f1", "Are you authorized to work in the US?", { ...yesNo, options: ["Yes", "No, I require visa sponsorship"], context: "Are you authorized to work in the US? Yes No, I require visa sponsorship" });
    // Zed, Bloomerang: no country named, on a job that covers Canada.
    const noCountry = field("f2", "Will you now or will you in the future require employment visa sponsorship?", yesNo);
    // Hightouch: "the country where this role is located", on a North America job.
    const located = field("f3", "Are you currently authorized to work in the country where this role is located, for any employer?", yesNo);
    const answers = plan([{ id: "f0", values: ["Yes"] }, { id: "f1", values: ["No, I require visa sponsorship"] }, { id: "f2", values: ["No"] }, { id: "f3", values: ["Yes"] }]);
    for (const locations of [["Remote, the Americas"], ["Remote (North America)"], ["Remote, US and select Canadian provinces"]]) {
      const r = checkPlan(answers, [cardata, reacher, noCountry, located], { ...job, locations }, profile);
      expect(r.problems).toEqual([]);
      expect(r.fields.map((f) => f.values.length)).toEqual([1, 1, 1, 1]);
    }
    // Jane: "the legal right to work here without employer sponsorship" is a Yes for Canada.
    const jane = field("f4", "Work Eligibility in Canada. This role requires candidates to be currently living in Canada, with the legal right to work here without employer sponsorship. Jane is unable to support visa sponsorship.", yesNo);
    const janeOk = checkPlan(plan([{ id: "f4", values: ["Yes"] }]), [jane], { ...job, locations: ["Remote (Canada)"] }, profile);
    expect([janeOk.problems, janeOk.fields[0]!.values]).toEqual([[], ["Yes"]]);
    // A US-only job still gets the US answers: sponsorship needed, not authorized.
    const us = checkPlan(answers, [noCountry, located], { ...job, locations: ["Remote - USA"] }, profile);
    expect(us.problems).toEqual([expect.stringContaining("sponsorship in United States is needed"), expect.stringContaining("is required"), expect.stringContaining("not authorized to work in United States"), expect.stringContaining("is required")]);
  });

  it("keeps a date field to a real date, and works out a start date from the notice period", () => {
    expect(toIsoDate("2026-12-01")).toBe("2026-12-01");
    expect(toIsoDate("12/01/2026")).toBe("2026-12-01");
    expect(toIsoDate("01/12/2026", true)).toBe("2026-12-01");
    expect(toIsoDate("December 1st, 2026")).toBe("2026-12-01");
    expect(toIsoDate("Tuesday, Dec 1, 2026")).toBe("2026-12-01");
    expect(toIsoDate("2 weeks after offer")).toBeNull();
    expect(toIsoDate("02/30/2026")).toBeNull();

    const notice = parseProfile({ ...profile, answers: { ...profile.answers, noticePeriod: "2 weeks" } });
    const now = new Date(2026, 10, 15, 12);
    expect(startDate(notice, now)).toBe("2026-11-29");
    expect(startDate(parseProfile({ ...profile, answers: { ...profile.answers, noticePeriod: "Immediately" } }), now)).toBe("2026-11-15");
    expect(startDate(profile, now)).toBeNull();

    const fields = [
      field("f0", "Start date?", { kind: "date", context: "Start date? What is your earliest available start date?", required: true }),
      field("f1", "Date of graduation", { kind: "date" }),
    ];
    const r = checkPlan(plan([{ id: "f0", values: ["2 weeks after offer (2 weeks' notice)"] }, { id: "f1", values: ["April 2023"] }]), fields, job, notice, undefined, undefined, now);
    expect(r.fields.map((f) => f.values)).toEqual([["2026-11-29"], []]);
    expect(r.problems).toEqual(['"Date of graduation": "April 2023" is not a date']);
    // With no notice period in the profile, a start date in words is not a date: the form is left for you.
    const none = checkPlan(plan([{ id: "f0", values: ["2 weeks after offer"] }]), [fields[0]!], job, profile, undefined, undefined, now);
    expect(none.fields[0]!.values).toEqual([]);
    expect(none.problems).toContain('"Start date?" is required and has no answer');
  });

  it("matches options ignoring case and spacing", () => {
    expect(matchOption(" no ", ["Yes", "No"])).toBe("No");
    expect(matchOption("Maybe", ["Yes", "No"])).toBeNull();
  });
});

describe("reading values back", () => {
  it("picks the place in the right province and country", () => {
    const texts = ["London, ENG, GBR", "London, ON, CAN", "London, KY, USA"];
    expect(bestSuggestion("London, Ontario, Canada", texts)).toBe("London, ON, CAN");
    expect(bestSuggestion("Toronto, Ontario, Canada", ["Toronto, OH, USA", "Toronto, ON, CAN"])).toBe("Toronto, ON, CAN");
    // Never Guelph, Nova Scotia for Guelph, Ontario.
    expect(bestSuggestion("Guelph, Ontario, Canada", ["Guelph, Nova Scotia, Canada"])).toBeNull();
    expect(bestSuggestion("Guelph, Ontario, Canada", ["Guelph, Nova Scotia, Canada", "Guelph, Ontario, Canada"])).toBe("Guelph, Ontario, Canada");
    expect(bestSuggestion("Ottawa", ["Toronto, ON, CAN"])).toBeNull();
    // A city with the right name in the wrong country is not the place.
    expect(bestSuggestion("Guelph, Ontario, Canada", ["Guelph, CA, USA", "Guelph, NC, USA", "Guelph, NH, USA"])).toBeNull();
    expect(bestSuggestion("Kitchener, Ontario, Canada", ["Kitchener, ON, CAN", "Kitchener, MS, USA"])).toBe("Kitchener, ON, CAN");
  });

  it("takes a province with no city only as the province itself, never another city in it", () => {
    expect(bestSuggestion("Ontario, Canada", ["Ottawa, Ontario, Canada", "Ontario, CA, USA"])).toBeNull();
    expect(bestSuggestion("Ontario, Canada", ["Ottawa, Ontario, Canada", "Ontario, Canada"])).toBe("Ontario, Canada");
    const where = field("f0", "Location", { kind: "combobox" });
    const plan = { field: where, values: ["Vaughan, Ontario, Canada", "Concord, Ontario, Canada", "Toronto, Ontario, Canada", "Ontario, Canada"] };
    expect(isLocationField(where)).toBe(true);
    expect(sameValue(plan, "Ontario, Canada")).toBe(true);
    expect(sameValue(plan, "Toronto, ON, Canada")).toBe(true);
    expect(sameValue(plan, "Ottawa, Ontario, Canada")).toBe(false);
    expect(sameValue(plan, "Mississauga, Ontario, Canada")).toBe(false);
  });

  it("knows a location box, and accepts a nearby place from the list of candidates", () => {
    const where = field("f0", "Current location", { kind: "text", hint: "location-input" });
    expect(isLocationField(where)).toBe(true);
    expect(isLocationField(field("f1", "Preferred work location", { kind: "text" }))).toBe(false);
    expect(isLocationField(field("f2", "Full name", { kind: "text" }))).toBe(false);
    // "ethnicity" holds "city": a race question is never a place box.
    expect(isLocationField(field("f3", "How do you identify? (race/ethnicity)", { kind: "combobox" }))).toBe(false);
    expect(isLocationField(field("f4", "Ethnicity", { kind: "text" }))).toBe(false);
    expect(isLocationField(field("f5", "City", { kind: "text" }))).toBe(true);
    const plan = { field: where, values: ["Guelph, Ontario, Canada", "Kitchener, Ontario, Canada"] };
    expect(sameValue(plan, "Kitchener, ON, CAN")).toBe(true);
    expect(sameValue(plan, "Guelph, CA, USA")).toBe(false);
    expect(sameValue(plan, "")).toBe(false);
  });

  it("trusts a partly shown choice only when it is the exact option clicked", () => {
    const country = { field: field("f0", "Country", { kind: "combobox", options: ["Canada +1", "United States +1"] }), values: ["Canada +1"] };
    expect(sameValue(country, "+1", "Canada +1")).toBe(true);
    expect(sameValue(country, "+1", null)).toBe(false);
    expect(sameValue(country, "+1", "United States +1")).toBe(false);
    const phone = { field: field("f1", "Phone", { kind: "tel" }), values: ["+1 416 555 0100"] };
    expect(sameValue(phone, "(416) 555-0100")).toBe(true);
    expect(sameValue(phone, "416 555 0199")).toBe(false);
  });
});

describe("pickJobs", () => {
  it("never picks a job already sent, and prefers shortlisted jobs", () => {
    const store = new Store(":memory:");
    const jobs = [1, 2, 3].map((n) => ({ ...job, id: `job0000${n}`, title: `Software Engineer ${n}`, url: `https://jobs.lever.co/acme/${n}`, applyUrl: `https://jobs.lever.co/acme/${n}/apply` }));
    ingest([...jobs, { ...job, id: "noform01", title: "Software Engineer 4", applyUrl: null }], profile, store, NOW);
    store.setStatus("job00003", "shortlisted", "", NOW);
    expect(pickJobs(store, { count: 2 }).jobs.map((j) => j.id)).toEqual(["job00003", expect.any(String)]);

    store.addApplication({ jobId: "job00001", mode: "submit", state: "unconfirmed", detail: "", fields: [] }, NOW);
    expect(store.wasSent("job00001")).toBe(true);
    const named = pickJobs(store, { ids: ["job00001", "nope"] });
    expect(named.jobs).toEqual([]);
    expect(named.notes).toEqual([expect.stringContaining("already sent"), "nope: no such job"]);
    // Untried jobs with a form only.
    expect(pickJobs(store, { count: 10 }).jobs.map((j) => j.id).sort()).toEqual(["job00002", "job00003"]);
    store.close();
  });
});

/** No tailored documents: the tests never call the real resume writer. */
const noDocs = async () => ({ resume, coverLetter: null, coverText: null });

/** A local form shaped like the boards' own, served from a file: no network, no employer. */
const FORM = `<!doctype html><html><body>
<form id="app" onsubmit="event.preventDefault(); document.body.innerHTML = '<h1>Thank you for applying!</h1>';">
  <label for="first">First Name*</label><input id="first" required>
  <label for="email">Email*</label><input id="email" type="email" required>
  <label for="phone">Phone*</label><input id="phone" type="tel" required>
  <div><label for="resume">Resume/CV*</label><input id="resume" type="file"></div>
  <div><label for="how">How did you hear about us?</label>
    <select id="how"><option>Select...</option><option>LinkedIn</option><option>Company careers page</option></select></div>
  <fieldset><legend>Do you now or in the future require sponsorship to work in Canada?*</legend>
    <label><input type="radio" name="sponsor" value="y" required>Yes</label>
    <label><input type="radio" name="sponsor" value="n">No</label></fieldset>
  <div class="q"><p>Which of these do you identify as?</p>
    <label><input type="checkbox" name="race" value="a">Asian</label>
    <label><input type="checkbox" name="race" value="b">Black or African American</label>
    <label><input type="checkbox" name="race" value="c">Prefer not to say</label></div>
  <label for="why">Why do you want to work here?</label><textarea id="why"></textarea>
  <button type="submit">Submit application</button>
</form></body></html>`;

describe("the browser runner, on a local form", () => {
  let session: Session;
  let url: string;
  beforeAll(async () => {
    const file = path.join(dir, "form.html");
    writeFileSync(file, FORM);
    url = `file://${file}`;
    session = await openSession(path.join(dir, "browser"), { headless: true });
  }, 60_000);
  afterAll(async () => session?.close());

  it("reads the questions, fills them, reads them back and submits", async () => {
    const { page, dump } = await openForm(session, url);
    expect(dump.fields.map((f) => [f.kind, f.label, f.required])).toEqual([
      ["text", "First Name", true],
      ["email", "Email", true],
      ["tel", "Phone", true],
      ["file", "Resume/CV", true],
      ["select", "How did you hear about us?", false],
      ["radio", "Do you now or in the future require sponsorship to work in Canada?", true],
      ["checkboxes", "Which of these do you identify as?", false],
      ["textarea", "Why do you want to work here?", false],
    ]);
    expect(dump.fields[4]!.options).toEqual(["LinkedIn", "Company careers page"]);
    expect(dump.fields[5]!.options).toEqual(["Yes", "No"]);

    const values = [["Test"], ["test@example.com"], ["+1 416 555 0100"], ["resume"], ["Company careers page"], ["No"], ["Black or African American"], []];
    const results = await fillForm(page, dump.fields.map((f, i) => ({ field: f, values: values[i]! })), { resume: { path: resume, name: "Test_Person_Resume.pdf" } });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.shows)).toEqual(["Test", "test@example.com", "+1 416 555 0100", "Test_Person_Resume.pdf", "Company careers page", "No", "Black or African American", ""]);

    expect(await submitForm(page, dump.submit!)).toMatchObject({ state: "submitted" });
    await page.close();
  }, 60_000);

  it("runs the whole loop: dry by default, sends only with submit, never twice", async () => {
    const store = new Store(":memory:");
    ingest([{ ...job, applyUrl: url }], profile, store, NOW);
    const map = async (_j: unknown, fields: FormField[]) => ({
      fields: fields.map((f) => ({ field: f, values: f.required ? (f.kind === "radio" ? ["No"] : f.kind === "email" ? ["test@example.com"] : f.kind === "tel" ? ["+1 416 555 0100"] : ["Test"]) : [] })),
      problems: [],
      verdict: "ready" as const,
      reason: "",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const opts = { session: async () => session, map, prepare: noDocs, sleep: async () => {} };

    const dry = await applyJobs(store, profile, { ...opts, ids: ["job00001"], submit: false });
    expect(dry.outcomes.map((o) => o.state)).toEqual(["ready"]);
    expect(store.get("job00001")?.status).toBe("new");

    const sent = await applyJobs(store, profile, { ...opts, ids: ["job00001"], submit: true });
    expect(sent.outcomes.map((o) => [o.state, o.detail])).toEqual([["submitted", expect.stringMatching(/thank you for applying/i)]]);
    expect(store.get("job00001")?.status).toBe("applied");

    const again = await applyJobs(store, profile, { ...opts, ids: ["job00001"], submit: true });
    expect(again.outcomes).toEqual([]);
    expect(again.notes).toEqual([expect.stringContaining("already sent")]);
    store.close();
  }, 90_000);

  it("leaves a form for you when a required answer is missing", async () => {
    const store = new Store(":memory:");
    ingest([{ ...job, applyUrl: url }], profile, store, NOW);
    const map = async (_j: unknown, fields: FormField[]) => ({
      fields: fields.map((f) => ({ field: f, values: [] as string[] })),
      problems: ['"Phone" is required and has no answer'],
      verdict: "ready" as const,
      reason: "",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const r = await applyJobs(store, profile, { ids: ["job00001"], submit: true, session: async () => session, map, prepare: noDocs, sleep: async () => {} });
    expect(r.outcomes.map((o) => o.state)).toEqual(["left_for_you"]);
    expect(store.wasSent("job00001")).toBe(false);
    expect(store.get("job00001")?.status).toBe("new");
    store.close();
  }, 60_000);

  it("writes a cover letter when the form requires one, attaches it under its own name, and leaves the form for you without one", async () => {
    const coverForm = path.join(dir, "cover.html");
    writeFileSync(
      coverForm,
      FORM.replace(
        '<label for="why">',
        '<div><label for="cover_letter">Cover Letter*</label><input id="cover_letter" type="file" required></div><label for="why">',
      ),
    );
    const letter = path.join(dir, "letter-on-disk.pdf");
    writeFileSync(letter, "%PDF-1.4\n%%EOF\n");
    const map = async (_j: unknown, fields: FormField[], _p: unknown, _m: unknown, cover?: { id: string; values: string[] }) => ({
      fields: fields.map((f) => ({
        field: f,
        values: cover && f.id === cover.id ? cover.values : f.required && f.kind !== "file" ? (f.kind === "radio" ? ["No"] : f.kind === "email" ? ["test@example.com"] : f.kind === "tel" ? ["+1 416 555 0100"] : ["Test"]) : f.kind === "file" && /resume/i.test(f.label) ? ["resume"] : [],
      })),
      problems: [] as string[],
      verdict: "ready" as const,
      reason: "",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const asked: boolean[] = [];

    const store = new Store(":memory:");
    ingest([{ ...job, applyUrl: `file://${coverForm}` }], profile, store, NOW);
    const withLetter = async (_j: unknown, cover: boolean) => (asked.push(cover), { resume, coverLetter: letter, coverText: "Text." });
    const r = await applyJobs(store, profile, { ids: ["job00001"], submit: false, session: async () => session, map, prepare: withLetter, sleep: async () => {} });
    expect(asked).toEqual([true]);
    expect(r.outcomes.map((o) => o.state)).toEqual(["ready"]);
    const coverResult = r.outcomes[0]!.fields.find((f) => f.label === "Cover Letter");
    expect(coverResult).toMatchObject({ ok: true, shows: "Test_Person_Acme_Software_Engineer_Cover_Letter.pdf" });

    const store2 = new Store(":memory:");
    ingest([{ ...job, applyUrl: `file://${coverForm}` }], profile, store2, NOW);
    const r2 = await applyJobs(store2, profile, { ids: ["job00001"], submit: true, session: async () => session, map, prepare: noDocs, sleep: async () => {} });
    expect(r2.outcomes.map((o) => o.state)).toEqual(["left_for_you"]);
    expect(r2.outcomes[0]!.detail).toContain("needs a cover letter");
    expect(store2.wasSent("job00001")).toBe(false);
    store.close();
    store2.close();
  }, 90_000);
});

describe("sponsorship asked the other way round", () => {
  const authorized = field("f0", "Are you authorized to work in the country where you would perform this role without employer sponsorship?", { kind: "radio", options: ["Yes", "No"], required: true });
  const plan = (value: string): Plan => ({ verdict: "ready", reason: "", answers: [{ id: "f0", values: [value] }] });
  it("expects Yes when you are authorized and need no sponsorship, and No is refused", () => {
    expect(checkPlan(plan("Yes"), [authorized], job, profile).problems).toEqual([]);
    expect(checkPlan(plan("No"), [authorized], job, profile).problems).toEqual([expect.stringContaining("are authorized to work in Canada without sponsorship"), expect.stringContaining("is required")]);
  });
});

describe("written answers", () => {
  const why = field("f0", "In 3-5 sentences, please explain why you are interested in this role?", { kind: "textarea", required: true });
  const plan = (text: string): Plan => ({ verdict: "ready", reason: "", answers: [{ id: "f0", values: [text] }] });
  const facts = "Built a multi-tenant dashboard with React and PostgreSQL. 5+ years of experience.";
  it("keeps an answer that only says what the facts say, and drops an em dash", () => {
    const r = checkPlan(plan("I've built dashboards with React and PostgreSQL for 5 years — mostly for Acme."), [why], job, profile, undefined, facts);
    expect(r.problems).toEqual([]);
    expect(r.fields[0]!.values).toEqual(["I've built dashboards with React and PostgreSQL for 5 years, mostly for Acme."]);
  });
  it("refuses an answer that names things the facts do not hold, so the form is left for you", () => {
    const r = checkPlan(plan("I led a Rust team at Google for 12 years."), [why], job, profile, undefined, facts);
    expect(r.problems).toEqual([expect.stringContaining("named things your facts do not support"), expect.stringContaining("is required")]);
    expect(r.fields[0]!.values).toEqual([]);
  });
});

/** Questions built the way Ashby builds them: wrapped in data-field-path, required marked on the label's class,
 * Yes/No as buttons, a checklist of separately named boxes, and one widget the reader cannot read. */
const ASHBY = `<!doctype html><html><body>
<form onsubmit="event.preventDefault(); document.body.innerHTML = '<h1>Thank you for applying!</h1>';">
  <div data-field-path="a"><label class="_heading _required">Your name</label><input id="n" type="text" required></div>
  <div data-field-path="b"><label class="_heading _required">Do you live and work in the Americas?</label>
    <div><button type="button" data-option="yes" aria-pressed="false" onclick="[...this.parentElement.querySelectorAll('button')].forEach(b=>b.setAttribute('aria-pressed', String(b===this)))">Yes</button>
    <button type="button" data-option="no" aria-pressed="false" onclick="[...this.parentElement.querySelectorAll('button')].forEach(b=>b.setAttribute('aria-pressed', String(b===this)))">No</button>
    <input type="checkbox" tabindex="-1" name="b" style="display:none"></div></div>
  <div data-field-path="c"><fieldset><label class="_heading _required">Which technologies are you proficient in?</label>
    <div><input type="checkbox" id="c0" name="JavaScript"><label for="c0">JavaScript</label></div>
    <div><input type="checkbox" id="c1" name="Go"><label for="c1">Go</label></div>
    <div><input type="checkbox" id="c2" name="Rust"><label for="c2">Rust</label></div></fieldset></div>
  <div data-field-path="d"><label class="_heading _required">Pick a start date</label><div class="widget">a custom calendar</div></div>
  <button type="button">Apply with LinkedIn</button>
  <button type="submit">Submit application</button>
</form></body></html>`;

describe("a form built the way Ashby builds them", () => {
  let session: Session;
  let url: string;
  beforeAll(async () => {
    const file = path.join(dir, "ashby.html");
    writeFileSync(file, ASHBY);
    url = `file://${file}`;
    session = await openSession(path.join(dir, "browser-ashby"), { headless: true });
  }, 60_000);
  afterAll(async () => session?.close());

  it("reads the question of a dropdown whose own label is only its choices", async () => {
    const file = path.join(dir, "lever-select.html");
    writeFileSync(file, `<!doctype html><html><body><form><ul><li class="application-question"><div><div class="application-label">Are you based in Canada?<span>✱</span></div><div class="application-field required-field"><div class="application-dropdown"><select required><option value="">Select...</option><option>Yes</option><option>No</option></select></div></div></div></li></ul><button type="submit">Submit application</button></form></body></html>`);
    const { page, dump } = await openForm(session, `file://${file}`);
    expect(dump.fields.map((f) => [f.kind, f.label, f.required, f.options])).toEqual([["select", "Are you based in Canada?", true, ["Yes", "No"]]]);
    await page.close();
  }, 60_000);

  it("reads Yes/No buttons and checklists as questions, marks required ones, and finds the real submit button", async () => {
    const { page, dump } = await openForm(session, url);
    expect(dump.fields.map((f) => [f.kind, f.label, f.required, f.options])).toEqual([
      ["text", "Your name", true, []],
      ["buttons", "Do you live and work in the Americas?", true, ["Yes", "No"]],
      ["checkboxes", "Which technologies are you proficient in?", true, ["JavaScript", "Go", "Rust"]],
    ]);
    // A required question with no readable control is reported, so the form is not sent.
    expect(dump.unread).toEqual(["Pick a start date"]);
    expect(await page.locator(dump.submit!).innerText()).toBe("Submit application");

    const values = [["Test"], ["Yes"], ["JavaScript", "Go"]];
    const results = await fillForm(page, dump.fields.map((f, i) => ({ field: f, values: values[i]! })), { resume: { path: resume, name: "R.pdf" } });
    expect(results.map((r) => [r.ok, r.shows])).toEqual([[true, "Test"], [true, "Yes"], [true, "JavaScript || Go"]]);
    await page.close();
  }, 60_000);

  // Ashby's Location box: a combobox whose places arrive a while after typing, and which keeps a place only
  // when one is clicked. Typed text stays in the box either way, so reading the box back proves nothing.
  const placeBox = (places: string[]) => `<!doctype html><html><body><form>
<label for="loc">Location*</label><input id="loc" role="combobox" aria-autocomplete="list" required>
<div id="list"></div>
<script>
const loc = document.getElementById("loc"), list = document.getElementById("list");
loc.addEventListener("input", () => {
  list.innerHTML = "";
  setTimeout(() => {
    for (const p of ${JSON.stringify(places)}) {
      if (!p.toLowerCase().startsWith(loc.value.toLowerCase())) continue;
      const o = document.createElement("div"); o.setAttribute("role", "option"); o.textContent = p;
      o.onclick = () => { loc.value = p; loc.dataset.kept = p; list.innerHTML = ""; };
      list.appendChild(o);
    }
  }, 1500);
});
</script><button type="submit">Submit application</button></form></body></html>`;

  it("picks a place from a late list in a location dropdown, and never counts typed text as a place", async () => {
    const run = async (places: string[]) => {
      const file = path.join(dir, `place-${places.length}.html`);
      writeFileSync(file, placeBox(places));
      const { page, dump } = await openForm(session, `file://${file}`);
      const loc = dump.fields.find((f) => f.label === "Location")!;
      expect(loc.kind).toBe("combobox");
      expect(isLocationField(loc)).toBe(true);
      const [r] = await fillForm(page, [{ field: loc, values: ["Concord, Ontario, Canada"] }], { resume: { path: resume, name: "R.pdf" } });
      const kept = await page.locator("#loc").getAttribute("data-kept");
      await page.close();
      return { ok: r!.ok, kept };
    };
    expect(await run(["Concord, ON, Canada", "Concord, CA, USA"])).toEqual({ ok: true, kept: "Concord, ON, Canada" });
    // No matching place in the list: the box is not filled, and the form is not counted as filled.
    expect(await run(["Kitchener, ON, Canada"])).toEqual({ ok: false, kept: null });
  }, 120_000);

  // Ashby's date box: react-datepicker. Typed text is thrown away when the box loses focus; only a day clicked
  // in the calendar is kept, and the box then shows it as MM/DD/YYYY.
  const DATE_BOX = `<!doctype html><html><body><form>
<div data-field-path="start"><label class="ashby-application-form-question-title">Start date?</label>
<p>What is your earliest available start date?</p>
<div class="react-datepicker-wrapper"><div class="react-datepicker__input-container"><input type="text" placeholder="Pick date..." required></div></div></div>
<div id="pop"></div>
<script>
const box = document.querySelector("input"), pop = document.getElementById("pop");
const M = ${JSON.stringify(MONTHS_FOR_TEST)};
const ord = (d) => d + (d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th");
let shown = new Date(2026, 10, 1), kept = "";
function draw() {
  pop.innerHTML = '<div class="react-datepicker"><h4 class="ashby-application-form-input-date-popup-title"><span>' + M[shown.getMonth()] + " " + shown.getFullYear() +
    '</span></h4><button type="button" data-direction="previous">&lt;</button><button type="button" data-direction="next">&gt;</button><div id="days"></div></div>';
  const days = pop.querySelector("#days");
  const n = new Date(shown.getFullYear(), shown.getMonth() + 1, 0).getDate();
  for (let d = 1; d <= n; d++) {
    const t = new Date(shown.getFullYear(), shown.getMonth(), d);
    const el = document.createElement("div");
    el.className = "react-datepicker__day";
    el.setAttribute("aria-label", "Choose " + t.toLocaleDateString("en-US", { weekday: "long" }) + ", " + M[t.getMonth()] + " " + ord(d) + ", " + t.getFullYear());
    el.textContent = d;
    el.onmousedown = (e) => e.preventDefault();
    el.onclick = () => { kept = String(t.getMonth() + 1).padStart(2, "0") + "/" + String(d).padStart(2, "0") + "/" + t.getFullYear(); box.value = kept; pop.innerHTML = ""; };
    days.appendChild(el);
  }
  for (const b of pop.querySelectorAll("button")) {
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => { shown = new Date(shown.getFullYear(), shown.getMonth() + (b.dataset.direction === "next" ? 1 : -1), 1); draw(); };
  }
}
box.addEventListener("click", draw);
box.addEventListener("blur", () => { box.value = kept; });
</script><button type="submit">Submit application</button></form></body></html>`;

  it("picks a day in a calendar date box, and reads the start date question from around it", async () => {
    const file = path.join(dir, "date.html");
    writeFileSync(file, DATE_BOX);
    const { page, dump } = await openForm(session, `file://${file}`);
    const start = dump.fields.find((f) => f.kind === "date")!;
    expect(start.label).toMatch(/^Start date\?/);
    expect(start.required).toBe(true);
    const [r] = await fillForm(page, [{ field: start, values: ["2027-01-04"] }], { resume: { path: resume, name: "R.pdf" } });
    expect([r!.ok, r!.shows]).toEqual([true, "01/04/2027"]);
    await page.close();
  }, 60_000);
});

const SIMPLE = `<!doctype html><html><body>
<form onsubmit="event.preventDefault(); document.body.innerHTML = '<h1>Thank you for applying!</h1>';">
  <label for="first_name">First Name*</label><input id="first_name" required>
  <label for="email">Email*</label><input id="email" type="email" required>
  <button type="submit">Submit application</button>
</form></body></html>`;
const NEEDS_CODE = SIMPLE.replace("<h1>Thank you for applying!</h1>", "<p>We sent a verification code to your email. Enter the code to finish.</p>");

describe("never sending twice, and an emailed code is not a sent application", () => {
  let session: Session;
  let formUrl: string;
  let codeUrl: string;
  beforeAll(async () => {
    writeFileSync(path.join(dir, "simple.html"), SIMPLE);
    writeFileSync(path.join(dir, "code.html"), NEEDS_CODE);
    formUrl = `file://${path.join(dir, "simple.html")}`;
    codeUrl = `file://${path.join(dir, "code.html")}`;
    session = await openSession(path.join(dir, "browser-twice"), { headless: true });
  }, 60_000);
  afterAll(async () => session?.close());

  const map = async (_j: unknown, fields: FormField[]) => ({
    fields: fields.map((f) => ({ field: f, values: f.kind === "email" ? ["test@example.com"] : /first/i.test(f.label) ? ["Test"] : [] })),
    problems: [] as string[],
    verdict: "ready" as const,
    reason: "",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  const noDocs = async () => ({ resume: null, coverLetter: null, coverText: null });
  const row = (id: string, url: string): Job => ({ ...job, id, title: `Engineer ${id}`, url: `https://x/${id}`, applyUrl: url });
  const run = (store: Store, ids: string[]) => applyJobs(store, profile, { ids, submit: true, headless: true, session: async () => session, map, prepare: noDocs, sleep: async () => {} });

  it("sends the same form once, whichever id it comes in under, in one run or the next", async () => {
    const store = new Store(":memory:");
    ingest([row("copy0001", formUrl), row("copy0002", formUrl)], profile, store, NOW);
    const first = await run(store, ["copy0001", "copy0002"]);
    expect(first.outcomes.map((o) => [o.job.id, o.state])).toEqual([["copy0001", "submitted"]]);
    expect(first.notes).toEqual([expect.stringContaining("the same job was")]);
    // Another run, by id: the same form under a third id is refused at the door.
    ingest([row("copy0003", formUrl)], profile, store, NOW);
    expect(pickJobs(store, { ids: ["copy0003"] }).jobs).toEqual([]);
    expect(pickJobs(store, { ids: ["copy0003"] }).notes).toEqual([expect.stringContaining("not sent again")]);
    store.close();
  }, 90_000);

  it("records a form that emailed a code as not finished: not sent, not counted, not tried again", async () => {
    const store = new Store(":memory:");
    ingest([row("code0001", codeUrl)], profile, store, NOW);
    const r = await run(store, ["code0001"]);
    expect(r.outcomes.map((o) => o.state)).toEqual(["needs_code"]);
    expect(r.outcomes[0]!.detail).toContain("not finished");
    expect(store.wasSent("code0001")).toBe(false);
    expect(store.sentToday()).toBe(0);
    expect(store.get("code0001")?.status).toBe("new");
    expect(store.awaitingCode("code0001")).toBe(true);
    // A second run does not open the form again, so no second code is emailed.
    const again = await run(store, ["code0001"]);
    expect(again.outcomes).toEqual([]);
    expect(again.notes).toEqual([expect.stringContaining("security code")]);
    store.close();
  }, 90_000);

  it("turns older needs_you rows that were an emailed code into needs_code when the store opens", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "old-db-")), "jobs.db");
    const store = new Store(file);
    ingest([row("old00001", formUrl)], profile, store, NOW);
    store.addApplication({ jobId: "old00001", mode: "submit", state: "needs_you", detail: "the site emailed you a code; type it in the window", fields: [] });
    store.addApplication({ jobId: "old00001", mode: "submit", state: "needs_you", detail: "the site asked for a robot check", fields: [] });
    expect(store.wasSent("old00001")).toBe(true);
    store.close();
    const reopened = new Store(file);
    expect(reopened.applications("old00001").map((a) => a.state).sort()).toEqual(["needs_code", "needs_you"]);
    reopened.close();
  });
});
