// Benchmark reproductible d'InGravity.
// Usage : pnpm --filter @workspace/api-server run build && node bench/benchmark.mjs
// Mesure (A) le moteur de règles seul, (B) l'API complète sur localhost
// (HTTP + authentification + écriture SQLite), avec Ollama volontairement absent.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateAction } from "../src/domain/check-action.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "bench-key";
const PORT = 39500 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const fmtUs = (ns) => `${(ns / 1000).toFixed(1)} µs`;
const fmtMs = (ms) => `${ms.toFixed(2)} ms`;

// ---------- A. Moteur seul ----------
const rule = { action_type: "payment", max_amount: 1000, action_if_exceeded: "pending_approval", block_at_or_above: 10000 };
const input = (amount) => ({ actionType: "payment", amount, metadata: {} });
for (let i = 0; i < 50_000; i++) evaluateAction(input(i % 20000), rule); // échauffement

const N = 1_000_000;
let t0 = process.hrtime.bigint();
for (let i = 0; i < N; i++) evaluateAction(input(i % 20000), rule);
const meanNs = Number(process.hrtime.bigint() - t0) / N;

const samples = [];
for (let i = 0; i < 200_000; i++) {
  const a = process.hrtime.bigint();
  evaluateAction(input(i % 20000), rule);
  samples.push(Number(process.hrtime.bigint() - a));
}
samples.sort((x, y) => x - y);

// ---------- B. API complète ----------
const tmp = mkdtempSync(path.join(tmpdir(), "ingravity-bench-"));
writeFileSync(path.join(tmp, "rules.json"), JSON.stringify({ rules: [rule] }));
const server = spawn("node", [path.join(root, "dist/index.mjs")], {
  cwd: root, stdio: "ignore",
  env: { ...process.env, PORT: String(PORT), INGRAVITY_API_KEY: KEY,
    INGRAVITY_DATABASE_PATH: path.join(tmp, "bench.sqlite"),
    INGRAVITY_RULES_PATH: path.join(tmp, "rules.json"),
    OLLAMA_BASE_URL: "http://127.0.0.1:1", LOG_LEVEL: "silent" },
});
for (let i = 0; ; i++) {
  try { if ((await fetch(`${BASE}/api/healthz`)).ok) break; } catch {}
  if (i > 100) throw new Error("serveur non démarré");
  await new Promise((r) => setTimeout(r, 100));
}
const call = async (amount) => {
  const r = await fetch(`${BASE}/api/check-action`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEY },
    body: JSON.stringify({ action_type: "payment", amount, metadata: { bench: true } }),
  });
  await r.json();
  if (r.status !== 200) throw new Error(`statut ${r.status}`);
};
async function latency(label, amount, n) {
  for (let i = 0; i < 200; i++) await call(amount); // échauffement
  const ms = [];
  for (let i = 0; i < n; i++) {
    const a = performance.now();
    await call(amount);
    ms.push(performance.now() - a);
  }
  ms.sort((x, y) => x - y);
  return { label, n, p50: pct(ms, 50), p95: pct(ms, 95), p99: pct(ms, 99), max: ms.at(-1) };
}
const approved = await latency("approuvée (50)", 50, 2000);
const blocked = await latency("bloquée (20 000), Ollama absent", 20000, 1000);

const WORKERS = 8, TOTAL = 5000;
let sent = 0;
t0 = process.hrtime.bigint();
await Promise.all(Array.from({ length: WORKERS }, async () => {
  while (sent < TOTAL) { sent++; await call(50); }
}));
const seconds = Number(process.hrtime.bigint() - t0) / 1e9;
server.kill();

// ---------- Rapport ----------
const cpu = cpus();
console.log(`Machine : ${cpu.length} cœur(s) ${cpu[0].model.trim()}, ${(totalmem() / 2 ** 30).toFixed(1)} Go RAM, Node ${process.version}`);
console.log(`\nA. Moteur de règles seul (fonction pure, sans réseau ni base)`);
console.log(`   moyenne : ${fmtUs(meanNs)}   p50 : ${fmtUs(pct(samples, 50))}   p99 : ${fmtUs(pct(samples, 99))}  (n = 200 000 appels mesurés un à un)`);
console.log(`\nB. API complète sur localhost (HTTP + clé API + écriture SQLite), requêtes séquentielles`);
for (const r of [approved, blocked]) {
  console.log(`   ${r.label.padEnd(34)} p50 ${fmtMs(r.p50)}   p95 ${fmtMs(r.p95)}   p99 ${fmtMs(r.p99)}   max ${fmtMs(r.max)}   (n = ${r.n})`);
}
console.log(`\nC. Débit : ${WORKERS} requêtes simultanées, ${TOTAL} actions approuvées → ${(TOTAL / seconds).toFixed(0)} requêtes/s`);
