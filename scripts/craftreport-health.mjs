#!/usr/bin/env node
// CraftReport health check, run every 30 min by .github/workflows/craftreport-health.yml.
//
// Checks the whole path a vendor's report takes: the live page has the form
// switched on, the Worker answers, its secrets and database are in place, and
// it accepts (and validates) a submission from the page's origin. Nothing is
// ever written: the test submission is empty, so the Worker rejects it at
// validation and never reaches the database.
//
// Runs every 3 days, so a problem isn't left for the next run to confirm: it is
// re-checked RECHECK_MIN later in the same run, and if it's still there that
// run fails and GitHub emails the failure. The same problem never fails another run until it has cleared,
// so an outage is one email and recovery sends none. State carries from run to
// run in .health-state/craftreport.json (actions/cache in the workflow).
//
// Usage: node scripts/craftreport-health.mjs [--no-state] [--no-recheck]
//   --no-state: just print problems   --no-recheck: skip the 10-min wait (testing)

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const SITE = "https://4aholdingscompany.com";
const PAGE = process.env.CRAFTREPORT_PAGE || `${SITE}/craftreport/`; // override only for testing the alert
const RECHECK_MIN = 10; // a problem must still be there this long later to alert
const STATE_FILE = path.join(".health-state", "craftreport.json");

async function get(url, opts = {}) {
  // One retry so a single dropped request isn't counted as an outage.
  let last;
  for (let i = 0; i < 2; i++) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(20000), headers: { "User-Agent": "craftreport-health-check", ...(opts.headers || {}) } });
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  throw last;
}

async function check() {
  const problems = []; // each starts with a stable "key:" so the alert state survives changing details
  const add = (key, text) => problems.push(`${key}: ${text}`);

  // 1. The live page has the form switched on.
  let apiUrl = "";
  try {
    const res = await get(`${PAGE}?health=${Date.now()}`);
    if (!res.ok) add("page", `${PAGE} returned HTTP ${res.status}`);
    else {
      const html = await res.text();
      apiUrl = (html.match(/const API_URL = "([^"]*)"/) || [])[1] || "";
      const siteKey = (html.match(/const TURNSTILE_SITEKEY = "([^"]*)"/) || [])[1] || "";
      if (!apiUrl) add("page-form-off", "the form page's API_URL is blank, so the form says it isn't switched on and nothing can be sent");
      if (!siteKey) add("page-spam-check-off", "the form page's TURNSTILE_SITEKEY is blank, so the spam check can't load");
    }
  } catch (err) {
    add("page", `${PAGE} could not be reached (${err.message})`);
  }
  if (!apiUrl) return problems; // nothing more to test without the Worker's address

  // 2. The Worker is up and its parts are in place.
  try {
    const res = await get(`${apiUrl}/health`);
    let body = {};
    try { body = await res.json(); } catch { /* not JSON */ }
    if (res.status === 404 && !body.checks) add("worker", `the Worker at ${apiUrl} is gone (HTTP 404). Was it deleted?`);
    else if (!body.checks) add("worker", `the Worker's /health answered HTTP ${res.status} without its checks`);
    else for (const [name, ok] of Object.entries(body.checks)) if (!ok) add(`worker-${name}`, `the Worker's ${name.replace(/_/g, " ")} is missing or failing`);
  } catch (err) {
    add("worker", `the Worker at ${apiUrl} could not be reached (${err.message})`);
    return problems;
  }

  // 3. The page's counter source answers.
  try {
    const res = await get(`${apiUrl}/stats`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.total !== "number") add("worker-stats", `/stats answered HTTP ${res.status} without a total`);
  } catch (err) {
    add("worker-stats", `/stats could not be reached (${err.message})`);
  }

  // 4. A submission from the page's origin gets through CORS and is validated.
  try {
    const pre = await get(`${apiUrl}/submit`, { method: "OPTIONS", headers: { Origin: SITE, "Access-Control-Request-Method": "POST" } });
    if (pre.status !== 204) add("worker-cors", `the browser pre-check for /submit from ${SITE} got HTTP ${pre.status} (expected 204), so browsers would block every report`);
    const res = await get(`${apiUrl}/submit`, { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json" }, body: "{}" });
    if (res.status !== 400) {
      const body = await res.json().catch(() => ({}));
      add("worker-submit", `an empty test submission got HTTP ${res.status}${body.error ? ` ("${body.error}")` : ""}; expected 400 (rejected at validation)`);
    }
  } catch (err) {
    add("worker-submit", `/submit could not be reached (${err.message})`);
  }

  return problems;
}

let problems = await check();
if (problems.length && !process.argv.includes("--no-recheck")) {
  for (const p of problems) console.log(`(found, re-checking in ${RECHECK_MIN} min) ${p}`);
  await new Promise((r) => setTimeout(r, RECHECK_MIN * 60000));
  problems = await check();
}
if (!problems.length) console.log("CraftReport: all checks passed.");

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
  for (const p of fire) console.log(`::error title=CraftReport is down::${p}`);
  console.log(`\nCraftReport can't take vendor reports right now. Fix steps: D:\\GitHub\\craftreport\\worker\\README.md`);
  process.exit(1);
}
