#!/usr/bin/env node
// Form health check for 4aholdingscompany.com, run daily by
// .github/workflows/forms-health.yml. Never sends a real submission: nothing
// is saved and no email goes out unless something is broken.
//
//  - CraftReport (/craftreport/): live page has the form switched on, the
//    Worker answers, its secrets + database are in place, and an EMPTY test
//    submission from the site's origin passes the browser pre-check and is
//    rejected at validation (so it never reaches the database).
//  - Vending feedback (/vending/feedback/, printed QR): page loads with its
//    Worker address and email sender, the Worker answers, and an empty test
//    submission is rejected at validation.
//  - Email forms (vending, PPE, centerpieces, wildlife order + interest,
//    engraving): each page loads and includes the shared sender
//    /assets/inquiry.js, which still points at FormSubmit and the inbox, and
//    FormSubmit answers several tries in a row (it can go up and down).
//  - Forms backup (saves a copy of every email form): the Worker and its
//    database answer, an empty test submission is rejected at validation, and
//    no saved submission is missing its email.
//
// A problem found is re-checked RECHECK_MIN later in the same run; if it's
// still there the run fails and GitHub emails the failure. The same problem
// never fails another run until it has cleared, so an outage is one email and
// recovery sends none. State: .health-state/forms.json (actions/cache).
//
// Usage: node scripts/forms-health.mjs [--no-state] [--no-recheck]
//   --no-state: just print problems   --no-recheck: skip the 10-min wait (testing)
// Testing only: FORMS_HEALTH_SITE=<other base URL> points every page check elsewhere.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ORIGIN = "https://4aholdingscompany.com"; // the origin the Workers accept submissions from
const SITE = process.env.FORMS_HEALTH_SITE || ORIGIN;
const INBOX = "4aholdingscompany@gmail.com";
const RECHECK_MIN = 10;
const STATE_FILE = path.join(".health-state", "forms.json");

// Pages whose forms send email through assets/inquiry.js (FormSubmit).
const EMAIL_FORMS = {
  "vending-request": "/vending/",
  "ppe-request": "/vending/ppe/",
  "centerpieces": "/wedding-vessels/",
  "wildlife-order": "/wildlife/order.html",
  "wildlife-interest": "/wildlife/photo.html",
  "engraving": "/store/engraving.html",
};

async function get(url, opts = {}) {
  // One retry so a single dropped request isn't counted as an outage.
  let last;
  for (let i = 0; i < 2; i++) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(20000), headers: { "User-Agent": "4a-forms-health-check", ...(opts.headers || {}) } });
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  throw last;
}
const bust = (u) => `${u}${u.includes("?") ? "&" : "?"}health=${Date.now()}`;

// Loads a page; returns its HTML, or "" after recording a problem.
async function page(add, key, p) {
  try {
    const res = await get(bust(SITE + p));
    if (!res.ok) { add(key, `${p} returned HTTP ${res.status}`); return ""; }
    return await res.text();
  } catch (err) {
    add(key, `${p} could not be reached (${err.message})`);
    return "";
  }
}

// Browser pre-check + empty submission from the site's origin: expect 204, then 400.
async function submitPath(add, key, submitUrl, label) {
  try {
    const pre = await get(submitUrl, { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST" } });
    if (pre.status !== 204) add(`${key}-cors`, `${label}: the browser pre-check for ${submitUrl} got HTTP ${pre.status} (expected 204), so browsers would block every submission`);
    const res = await get(submitUrl, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: "{}" });
    if (res.status !== 400) {
      const body = await res.json().catch(() => ({}));
      add(`${key}-submit`, `${label}: an empty test submission got HTTP ${res.status}${body.error ? ` ("${body.error}")` : ""}; expected 400 (rejected at validation)`);
    }
  } catch (err) {
    add(`${key}-submit`, `${label}: ${submitUrl} could not be reached (${err.message})`);
  }
}

async function checkCraftReport(add) {
  const html = await page(add, "craftreport-page", "/craftreport/");
  if (!html) return;
  const apiUrl = (html.match(/const API_URL = "([^"]*)"/) || [])[1] || "";
  const siteKey = (html.match(/const TURNSTILE_SITEKEY = "([^"]*)"/) || [])[1] || "";
  if (!apiUrl) add("craftreport-form-off", "CraftReport: the form page's API_URL is blank, so the form says it isn't switched on and nothing can be sent");
  if (!siteKey) add("craftreport-spam-check-off", "CraftReport: the form page's TURNSTILE_SITEKEY is blank, so the spam check can't load");
  if (!apiUrl) return;

  try {
    const res = await get(`${apiUrl}/health`);
    const body = await res.json().catch(() => ({}));
    if (res.status === 404 && !body.checks) { add("craftreport-worker", `CraftReport: the Worker at ${apiUrl} is gone (HTTP 404). Was it deleted?`); return; }
    if (!body.checks) add("craftreport-worker", `CraftReport: the Worker's /health answered HTTP ${res.status} without its checks`);
    else for (const [name, ok] of Object.entries(body.checks)) if (!ok) add(`craftreport-worker-${name}`, `CraftReport: the Worker's ${name.replace(/_/g, " ")} is missing or failing`);
  } catch (err) {
    add("craftreport-worker", `CraftReport: the Worker at ${apiUrl} could not be reached (${err.message})`);
    return;
  }
  try {
    const res = await get(`${apiUrl}/stats`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.total !== "number") add("craftreport-stats", `CraftReport: /stats answered HTTP ${res.status} without a total`);
  } catch (err) {
    add("craftreport-stats", `CraftReport: /stats could not be reached (${err.message})`);
  }
  await submitPath(add, "craftreport", `${apiUrl}/submit`, "CraftReport");
}

async function checkVendingFeedback(add) {
  const html = await page(add, "vending-feedback-page", "/vending/feedback/");
  if (!html) return;
  if (!html.includes("inquiry.js")) add("vending-feedback-sender", "Vending feedback: the page no longer loads /assets/inquiry.js, so no feedback email or problem report can be sent");
  const api = (html.match(/FEEDBACK_API = "([^"]*)"/) || [])[1] || "";
  if (!api) { add("vending-feedback-api", "Vending feedback: the page's FEEDBACK_API is blank or missing, so feedback isn't saved to the database"); return; }
  const base = api.replace(/\/submit$/, "");
  try {
    const res = await get(`${base}/health`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok !== true) add("vending-feedback-worker", `Vending feedback: the Worker at ${base} answered /health with HTTP ${res.status}${res.status === 404 ? " (was it deleted?)" : ""}`);
  } catch (err) {
    add("vending-feedback-worker", `Vending feedback: the Worker at ${base} could not be reached (${err.message})`);
    return;
  }
  await submitPath(add, "vending-feedback", api, "Vending feedback");
}

async function checkEmailForms(add) {
  for (const [key, p] of Object.entries(EMAIL_FORMS)) {
    const html = await page(add, `email-${key}-page`, p);
    if (html && !html.includes("inquiry.js")) add(`email-${key}-sender`, `${p}: the page no longer loads /assets/inquiry.js, so its form can't send`);
  }
  // The shared sender every email form (and vending feedback) uses.
  try {
    const res = await get(bust(`${SITE}/assets/inquiry.js`));
    const js = res.ok ? await res.text() : "";
    if (!res.ok) add("email-sender", `/assets/inquiry.js returned HTTP ${res.status}, so none of the email forms can send`);
    else {
      if (!js.includes("formsubmit.co/ajax/")) add("email-sender-service", "/assets/inquiry.js no longer posts to FormSubmit, so the email forms won't arrive");
      if (!js.includes(`INQUIRY_TO = "${INBOX}"`)) add("email-sender-inbox", `/assets/inquiry.js no longer sends to ${INBOX}`);
    }
  } catch (err) {
    add("email-sender", `/assets/inquiry.js could not be reached (${err.message})`);
  }
  // FormSubmit itself (the service that turns form posts into emails). Several
  // tries, because on 2026-12-28 it failed most requests but passed a single check.
  const TRIES = 6;
  const failed = (await Promise.all(Array.from({ length: TRIES }, async (_, i) => {
    await new Promise((r) => setTimeout(r, i * 5000));
    try {
      const res = await fetch("https://formsubmit.co/", { signal: AbortSignal.timeout(15000), headers: { "User-Agent": "4a-forms-health-check" } });
      return res.status >= 500 ? `HTTP ${res.status}` : "";
    } catch (err) { return err.message; }
  }))).filter(Boolean);
  if (failed.length > 1) add("email-formsubmit", `FormSubmit (formsubmit.co) failed ${failed.length} of ${TRIES} tries (${failed[0]}), so form emails may not arrive. Submissions are still saved in the backup database`);
}

// The private database that keeps a copy of every email form submission.
async function checkBackup(add) {
  try {
    const js = await (await get(bust(`${SITE}/assets/inquiry.js`))).text();
    const api = (js.match(/BACKUP_API = "([^"]*)"/) || [])[1] || "";
    if (!api) { add("backup-api", "/assets/inquiry.js has no BACKUP_API, so form submissions aren't being backed up"); return; }
    const res = await get(`${api}/health`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok !== true) { add("backup-worker", `Forms backup: ${api}/health answered HTTP ${res.status}, so form submissions may not be backed up`); return; }
    // Keyed by the newest one, so each new missed email alerts once.
    if (body.unsent) add(`backup-unsent-${body.last_unsent}`, `Forms backup: ${body.unsent} saved form submission(s) have no confirmed email, so you may not have seen them. Read them with: python D:\\GitHub\\forms-backup\\pull_forms.py`);
    await submitPath(add, "backup", `${api}/save`, "Forms backup");
  } catch (err) {
    add("backup-worker", `Forms backup could not be reached (${err.message})`);
  }
}

async function check() {
  const problems = []; // each starts with a stable "key:" so the alert state survives changing details
  const add = (key, text) => problems.push(`${key}: ${text}`);
  await checkCraftReport(add);
  await checkVendingFeedback(add);
  await checkEmailForms(add);
  await checkBackup(add);
  return problems;
}

let problems = await check();
if (problems.length && !process.argv.includes("--no-recheck")) {
  for (const p of problems) console.log(`(found, re-checking in ${RECHECK_MIN} min) ${p}`);
  await new Promise((r) => setTimeout(r, RECHECK_MIN * 60000));
  problems = await check();
}
if (!problems.length) console.log("All forms: checks passed (CraftReport, vending feedback, 6 email forms, forms backup).");

if (process.argv.includes("--no-state")) {
  for (const p of problems) console.log(`PROBLEM ${p}`);
  process.exit(problems.length ? 1 : 0);
}

let state = {};
try { state = JSON.parse(await readFile(STATE_FILE, "utf8")); } catch { /* first run or cache evicted */ }
const now = Date.now(), next = {}, fire = [];
const keyOf = (p) => p.split(":")[0];
for (const p of problems) next[keyOf(p)] = next[keyOf(p)] || state[keyOf(p)] || { first: now, reported: false };
for (const p of problems) {
  if (next[keyOf(p)].reported) console.log(`(already emailed) ${p}`);
  else fire.push(p);
}
for (const p of fire) next[keyOf(p)].reported = true;
await mkdir(path.dirname(STATE_FILE), { recursive: true });
await writeFile(STATE_FILE, JSON.stringify(next, null, 2));

if (fire.length) {
  for (const p of fire) console.log(`::error title=A website form is broken::${p}`);
  console.log("\nFix notes: CraftReport -> D:\\GitHub\\craftreport\\worker\\README.md; vending feedback -> D:\\GitHub\\vending-feedback\\README.md; email forms -> assets/inquiry.js; forms backup -> D:\\GitHub\\forms-backup\\README.md");
  process.exit(1);
}
