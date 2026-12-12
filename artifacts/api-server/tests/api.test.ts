import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(tmpdir(), "ingravity-test-"));
const KEY = "test-key-0123456789";
const PORT = 38000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const rulesPath = path.join(tmp, "rules.json");
writeFileSync(rulesPath, JSON.stringify({ rules: [
  { action_type: "payment", max_amount: 1000, action_if_exceeded: "pending_approval", block_at_or_above: 10000 },
] }));

let server: ChildProcess | undefined;

async function startServer(): Promise<void> {
  server = spawn("node", [path.join(root, "dist/index.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      INGRAVITY_API_KEY: KEY,
      INGRAVITY_DATABASE_PATH: path.join(tmp, "test.sqlite"),
      INGRAVITY_RULES_PATH: rulesPath,
      OLLAMA_BASE_URL: "http://127.0.0.1:1", // Ollama volontairement injoignable
      INGRAVITY_ADVISOR_TIMEOUT_MS: "300",
      LOG_LEVEL: "silent",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/api/healthz`)).ok) return; } catch { /* pas encore prêt */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Le serveur n'a pas démarré");
}

async function stopServer(): Promise<void> {
  if (!server) return;
  const s = server;
  server = undefined;
  await new Promise<void>((resolve) => { s.once("exit", () => resolve()); s.kill(); });
}

const post = (url: string, body: unknown, key: string | undefined = KEY) =>
  fetch(`${BASE}${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}) },
    body: JSON.stringify(body),
  });

before(startServer);
after(stopServer);

test("authentification : sans clé et avec mauvaise clé → 401", async () => {
  assert.equal((await post("/api/check-action", { action_type: "payment", amount: 1, metadata: {} }, "")).status, 401);
  assert.equal((await post("/api/check-action", { action_type: "payment", amount: 1, metadata: {} }, "wrong")).status, 401);
});

test("authentification : les routes qui modifient exigent la clé", async () => {
  assert.equal((await post("/actions/1/decision", { decision: "approved" }, "")).status, 401);
  assert.equal((await post("/rules", { rules: [] }, "")).status, 401);
  assert.equal((await post("/mcp", {}, "")).status, 401);
});

test("validation : corps invalide → 400, jamais 500", async () => {
  for (const body of [
    { amount: 5, metadata: {} },
    { action_type: "payment", amount: -5, metadata: {} },
    { action_type: "payment", amount: "5", metadata: {} },
    { action_type: "payment", amount: 5 },
    { action_type: "payment", amount: 5, metadata: [] },
  ]) {
    assert.equal((await post("/api/check-action", body)).status, 400, JSON.stringify(body));
  }
});

test("les trois décisions, même si Ollama est injoignable", async () => {
  const ok = await (await post("/api/check-action", { action_type: "payment", amount: 50, metadata: {} })).json();
  const pend = await (await post("/api/check-action", { action_type: "payment", amount: 5000, metadata: {} })).json();
  const blk = await (await post("/api/check-action", { action_type: "payment", amount: 20000, metadata: {} })).json();
  assert.equal(ok.decision, "approved");
  assert.equal(pend.decision, "pending_approval");
  assert.equal(blk.decision, "blocked");
});

test("variantes de casse du type d'action : la règle s'applique quand même", async () => {
  for (const t of ["Payment", "PAYMENT", "  payment  "]) {
    const r = await (await post("/api/check-action", { action_type: t, amount: 20000, metadata: {} })).json();
    assert.equal(r.decision, "blocked", `type « ${t} »`);
  }
});

test("10 requêtes simultanées : aucune erreur de persistance", async () => {
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => post("/api/check-action", { action_type: "payment", amount: 100 + i, metadata: { n: i } })),
  );
  for (const r of results) assert.equal(r.status, 200);
});

test("persistance : une action enregistrée survit au redémarrage", async () => {
  const marker = 7777.77;
  assert.equal((await post("/api/check-action", { action_type: "payment", amount: marker, metadata: {} })).status, 200);
  await stopServer();
  await startServer();
  const html = (await (await fetch(`${BASE}/`)).text()).replace(/[\u202f\u00a0]/gu, " ");
  assert.ok(html.includes("7 777,77"),
    "l'action de test n'apparaît plus dans le tableau de bord après redémarrage");
});
