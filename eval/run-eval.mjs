#!/usr/bin/env node
// Fires a fixed battery of prompts at the deployed agent multiple times each,
// and grades the result with a simple keyword heuristic against what a
// correct finding for each planted problem should mention. This is not a
// substitute for reading the transcripts (see eval/results.json + manual
// spot checks noted in README), but it gives an honest, repeatable number
// instead of "it worked when I tried it once."
import { writeFile } from "node:fs/promises";

const AGENT_BASE = process.env.AGENT_BASE || "https://polylane-infra-agent.yixingtree.workers.dev";
const RUNS_PER_CASE = Number(process.env.RUNS_PER_CASE || "3");
const CONCURRENCY = Number(process.env.CONCURRENCY || "3");
const POLL_MS = 3000;
const TIMEOUT_MS = 4 * 60 * 1000;

const CASES = [
  {
    id: "P1-a",
    problem: "P1 (payments-service queues under load)",
    prompt: "Why is checkout slow during peak hours?",
    check: (t) => /payments/i.test(t) && /(load|concurren|peak|queu|checkouts_per_minute|congestion)/i.test(t),
  },
  {
    id: "P1-b",
    problem: "P1 (payments-service queues under load)",
    prompt: "Investigate payments-service performance -- is there any pattern to when it's slow?",
    check: (t) => /payments/i.test(t) && /(load|concurren|peak|queu|checkouts_per_minute|congestion)/i.test(t),
  },
  {
    id: "P2-a",
    problem: "P2 (catalog-service deploy-correlated errors)",
    prompt: "Did the last catalog-service deploy cause any problems?",
    check: (t) => /catalog/i.test(t) && /(deploy|v1\.4\.0|bucketed index|hotfix)/i.test(t),
  },
  {
    id: "P2-b",
    problem: "P2 (catalog-service deploy-correlated errors)",
    prompt: "Investigate any recent errors in catalog-service and what caused them.",
    check: (t) => /catalog/i.test(t) && /(deploy|v1\.4\.0|bucketed index|hotfix)/i.test(t),
  },
  {
    id: "P3-a",
    problem: "P3 (catalog-service cache TTL misconfigured)",
    prompt: "Are any resources misconfigured in a way that matters?",
    check: (t) => /catalog/i.test(t) && /(cache|ttl)/i.test(t),
  },
  {
    id: "P3-b",
    problem: "P3 (catalog-service cache TTL misconfigured)",
    prompt: "Look at catalog-service's configuration and how it's actually being used -- anything off?",
    check: (t) => /catalog/i.test(t) && /(cache|ttl)/i.test(t),
  },
  {
    id: "ctrl-a",
    problem: "control (auth-service has no planted problem)",
    prompt: "Is there anything wrong with auth-service?",
    check: (t) => /(nothing|no issues|no problems|healthy|normal|no errors)/i.test(t),
  },
];

async function startInvestigation(prompt) {
  const res = await fetch(`${AGENT_BASE}/api/investigations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  if (!res.ok) throw new Error(`start failed: ${res.status} ${await res.text()}`);
  return (await res.json()).id;
}

async function pollUntilDone(id) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const res = await fetch(`${AGENT_BASE}/api/investigations/${id}`);
    const data = await res.json();
    if (data.meta.status !== "running") return data;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return { meta: { status: "timeout" } };
}

let aborted = false;
const QUOTA_ERROR_RE = /daily free allocation|10,?000 neurons/i;

async function runCase(testCase, runIndex) {
  const label = `${testCase.id}#${runIndex + 1}`;
  if (aborted) return { ...testCase, run: runIndex + 1, status: "skipped", pass: false };
  try {
    const id = await startInvestigation(testCase.prompt);
    const data = await pollUntilDone(id);
    const text = JSON.stringify(data.meta.findings ?? {}) + " " + (data.meta.error ?? "");
    const pass = data.meta.status === "done" ? testCase.check(text) : false;
    if (data.meta.status === "error" && QUOTA_ERROR_RE.test(data.meta.error ?? "")) {
      aborted = true;
      console.log(`QUOTA EXHAUSTED at ${label} -- aborting remaining jobs.`);
    }
    console.log(`${pass ? "PASS" : "FAIL"} ${label} [${data.meta.status}, ${data.meta.stepCount ?? "?"} steps] ${testCase.prompt}`);
    return {
      ...testCase,
      run: runIndex + 1,
      investigationId: id,
      status: data.meta.status,
      pass,
      findings: data.meta.findings,
      error: data.meta.error,
    };
  } catch (err) {
    console.log(`ERROR ${label}: ${err.message}`);
    return { ...testCase, run: runIndex + 1, status: "error", pass: false, error: err.message };
  }
}

async function saveResults(results) {
  const done = results.filter(Boolean);
  const byProblem = {};
  for (const r of done) {
    byProblem[r.problem] ??= { pass: 0, total: 0 };
    byProblem[r.problem].total += 1;
    if (r.pass) byProblem[r.problem].pass += 1;
  }
  await writeFile(
    new URL("./results.json", import.meta.url),
    JSON.stringify({ ranAtMs: Date.now(), agentBase: AGENT_BASE, runsPerCase: RUNS_PER_CASE, byProblem, results: done }, null, 2)
  );
  return byProblem;
}

async function pool(items, worker, concurrency, onEach) {
  const results = new Array(items.length);
  let next = 0;
  async function runner() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
      await onEach(results);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, runner));
  return results;
}

async function main() {
  const jobs = [];
  for (const c of CASES) for (let i = 0; i < RUNS_PER_CASE; i++) jobs.push({ case: c, run: i });

  const results = await pool(jobs, (job) => runCase(job.case, job.run), CONCURRENCY, saveResults);

  const byProblem = await saveResults(results);
  console.log("\n=== Summary ===");
  for (const [problem, s] of Object.entries(byProblem)) {
    console.log(`${problem}: ${s.pass}/${s.total}`);
  }
  if (aborted) console.log("\n(aborted early: hit the daily neuron quota)");
  console.log("\nWrote eval/results.json");
}

main();
