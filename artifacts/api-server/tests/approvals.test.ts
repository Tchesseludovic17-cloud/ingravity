import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(tmpdir(), "ingravity-approvals-"));
const KEY = "admin-key-0123456789";
const PORT = 39500 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const dbPath = path.join(tmp, "approvals.sqlite");
const rulesPath = path.join(tmp, "rules.json");
writeFileSync(rulesPath, JSON.stringify({ rules: [
  { action_type: "payment", max_amount: 1000, action_if_exceeded: "pending_approval", block_at_or_above: 100000 },
] }));

let server: ChildProcess | undefined;
let extraEnv: Record<string, string> = {};

async function startServer(): Promise<void> {
  server = spawn("node", [path.join(root, "dist/index.mjs")], {
    cwd: root, stdio: "ignore",
    env: { ...process.env, PORT: String(PORT), INGRAVITY_API_KEY: KEY, INGRAVITY_DATABASE_PATH: dbPath,
      INGRAVITY_RULES_PATH: rulesPath, OLLAMA_BASE_URL: "http://127.0.0.1:1", LOG_LEVEL: "silent", ...extraEnv },
  });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/api/healthz`)).ok) return; } catch { /* pas prêt */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Le serveur n'a pas démarré");
}
async function stopServer(): Promise<void> {
  if (!server) return;
  const s = server; server = undefined;
  await new Promise<void>((resolve) => { s.once("exit", () => resolve()); s.kill(); });
}
async function restart(env: Record<string, string> = {}): Promise<void> {
  await stopServer(); extraEnv = env; await startServer();
}
before(startServer);
after(stopServer);

const api = (url: string, key: string | undefined, body?: unknown, method = "POST") =>
  fetch(`${BASE}${url}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(key ? { "x-api-key": key } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const form = (data: Record<string, string>) => new URLSearchParams(data).toString();
async function adminCookie(): Promise<string> {
  const r = await fetch(`${BASE}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" }, body: form({ api_key: KEY }) });
  return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
}
const humanDecision = async (actionId: number, decision: "approved" | "blocked") =>
  fetch(`${BASE}/actions/${actionId}/decision`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", cookie: await adminCookie() },
    body: form({ decision, approval_scope: "exceptional" }),
  });
async function newAgent(name: string): Promise<{ id: string; token: string }> {
  const j = await (await api("/api/agents", KEY, { name })).json();
  return { id: j.agent.id, token: j.token };
}
const payment = (amount = 5000, extra: Record<string, unknown> = {}) =>
  ({ action_type: "payment", amount, metadata: { to: "acme", ...extra } });
async function pending(key: string, body = payment()) {
  const j = await (await api("/api/check-action", key, body)).json();
  assert.equal(j.decision, "pending_approval", JSON.stringify(j));
  return j as { action_id: number; approval: { id: string; status: string; expires_at: string } };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("une demande en attente renvoie l'identifiant de l'action et de l'approbation", async () => {
  const j = await pending(KEY);
  assert.ok(Number.isInteger(j.action_id));
  assert.match(j.approval.id, /^apr_[0-9a-f]{16}$/u);
  assert.equal(j.approval.status, "pending");
  assert.ok(Date.parse(j.approval.expires_at) > Date.now());
  const approved = await (await api("/api/check-action", KEY, payment(50))).json();
  assert.equal(approved.decision, "approved");
  assert.ok(Number.isInteger(approved.action_id));
  assert.equal(approved.approval, undefined);
});

test("avant l'accord humain : consommer est refusé (409 not_approved)", async () => {
  const j = await pending(KEY);
  const r = await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment());
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, "not_approved");
});

test("cycle complet : accord humain, usage unique, rejeu refusé, journal complet", async () => {
  const j = await pending(KEY);
  assert.equal((await humanDecision(j.action_id, "approved")).status, 303);
  const ok = await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment());
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.valid, true);
  assert.equal(body.approval.status, "consumed");
  assert.equal(body.approval.decided_by, "admin (dashboard)");
  assert.ok(body.approval.consumed_at);
  const replay = await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment());
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error, "already_consumed");
  const status = await (await api(`/api/approvals/${j.approval.id}`, KEY, undefined, "GET")).json();
  assert.equal(status.approval.status, "consumed");
  const events = status.events.map((e: { event: string }) => e.event);
  assert.deepEqual(events, ["created", "approved", "consumed", "consume_rejected"]);
  assert.equal(JSON.stringify(status).includes("payload_hash"), false);
});

test("l'ordre des champs n'invalide pas l'accord, mais le moindre changement oui", async () => {
  const a = await pending(KEY, { action_type: "payment", amount: 5000, metadata: { to: "acme", ref: "A1" } });
  await humanDecision(a.action_id, "approved");
  const reordered = { metadata: { ref: "A1", to: "acme" }, amount: 5000, action_type: "payment" };
  assert.equal((await api(`/api/approvals/${a.approval.id}/consume`, KEY, reordered)).status, 200);

  const b = await pending(KEY, { action_type: "payment", amount: 5000, metadata: { to: "acme", ref: "B1" } });
  await humanDecision(b.action_id, "approved");
  const tampered = await api(`/api/approvals/${b.approval.id}/consume`, KEY, { action_type: "payment", amount: 5000, metadata: { to: "evil", ref: "B1" } });
  assert.equal(tampered.status, 409);
  assert.equal((await tampered.json()).error, "payload_mismatch");
  // l'accord est détruit : même la requête d'origine ne passe plus
  const original = await api(`/api/approvals/${b.approval.id}/consume`, KEY, { action_type: "payment", amount: 5000, metadata: { to: "acme", ref: "B1" } });
  assert.equal(original.status, 409);
  assert.equal((await original.json()).error, "invalidated");
});

test("un montant modifié après l'accord est refusé", async () => {
  const j = await pending(KEY, payment(5000));
  await humanDecision(j.action_id, "approved");
  const r = await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment(50000));
  assert.equal((await r.json()).error, "payload_mismatch");
});

test("refus humain : consommer renvoie 403 denied", async () => {
  const j = await pending(KEY);
  await humanDecision(j.action_id, "blocked");
  const r = await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment());
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, "denied");
});

test("on ne peut pas trancher deux fois la même demande", async () => {
  const j = await pending(KEY);
  assert.equal((await humanDecision(j.action_id, "approved")).status, 303);
  assert.equal((await humanDecision(j.action_id, "approved")).status, 409);
  assert.equal((await humanDecision(j.action_id, "blocked")).status, 409);
});

test("approbation liée à l'identité : un autre agent ne voit rien, l'admin peut consommer", async () => {
  const a = await newAgent("owner-bot");
  const b = await newAgent("other-bot");
  const j = await pending(a.token);
  await humanDecision(j.action_id, "approved");
  assert.equal((await api(`/api/approvals/${j.approval.id}`, b.token, undefined, "GET")).status, 404);
  assert.equal((await api(`/api/approvals/${j.approval.id}/consume`, b.token, payment())).status, 404);
  assert.equal((await api(`/api/approvals/${j.approval.id}`, a.token, undefined, "GET")).status, 200);
  assert.equal((await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment())).status, 200);
});

test("le propriétaire consomme avec son jeton ; un agent ne voit pas les événements", async () => {
  const a = await newAgent("self-bot");
  const j = await pending(a.token);
  const view = await (await api(`/api/approvals/${j.approval.id}`, a.token, undefined, "GET")).json();
  assert.equal(view.events, undefined);
  await humanDecision(j.action_id, "approved");
  assert.equal((await api(`/api/approvals/${j.approval.id}/consume`, a.token, payment())).status, 200);
});

test("requêtes invalides : 400 ; approbation inconnue : 404 ; sans clé : 401", async () => {
  assert.equal((await api("/api/approvals/apr_0000000000000000/consume", KEY, { amount: 5 })).status, 400);
  assert.equal((await api("/api/approvals/apr_0000000000000000/consume", KEY, payment())).status, 404);
  assert.equal((await api("/api/approvals/apr_0000000000000000", KEY, undefined, "GET")).status, 404);
  assert.equal((await api("/api/approvals/apr_0000000000000000/consume", undefined, payment())).status, 401);
});

test("la base ne contient ni la requête brute ni la clé : seulement une empreinte", async () => {
  const j = await pending(KEY, { action_type: "payment", amount: 4242, metadata: { to: "unique-recipient-xyz", api_key: "sk_live_abcdefghijklmnopqrstuv" } });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const row = db.prepare("SELECT * FROM approvals WHERE id = ?").get(j.approval.id) as Record<string, string>;
  const key = db.prepare("SELECT value FROM settings WHERE key = 'approval_hmac_key'").get() as { value: string };
  db.close();
  assert.match(row["payload_hash"]!, /^[0-9a-f]{64}$/u);
  assert.equal(JSON.stringify(row).includes("unique-recipient-xyz"), false);
  assert.equal(JSON.stringify(row).includes("sk_live"), false);
  assert.match(key.value, /^[0-9a-f]{64}$/u);
});

test("le MCP renvoie aussi l'identifiant et l'approbation", async () => {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-api-key": KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ingravity_check_action", arguments: payment() } }),
  });
  const text = await r.text();
  assert.ok(text.includes("pending_approval") && text.includes("action_id") && text.includes("apr_"), text.slice(0, 300));
});

test("expiration : sans décision dans le délai, la demande est refusée", async () => {
  await restart({ INGRAVITY_APPROVAL_TTL_SECONDS: "1" });
  const j = await pending(KEY);
  await sleep(1500);
  assert.equal((await humanDecision(j.action_id, "approved")).status, 409); // trop tard
  const r = await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment());
  assert.equal(r.status, 410);
  assert.equal((await r.json()).error, "expired");
  const status = await (await api(`/api/approvals/${j.approval.id}`, KEY, undefined, "GET")).json();
  assert.equal(status.approval.status, "expired");
  assert.equal(status.approval.closed_reason, "no_decision");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const action = db.prepare("SELECT decision, reason FROM actions WHERE id = ?").get(j.action_id) as { decision: string; reason: string };
  db.close();
  assert.equal(action.decision, "blocked");
  assert.match(action.reason, /expired/i);
  await restart();
});

test("expiration : un accord non utilisé à temps ne vaut plus rien", async () => {
  await restart({ INGRAVITY_APPROVAL_EXECUTION_WINDOW_SECONDS: "1" });
  const j = await pending(KEY);
  await humanDecision(j.action_id, "approved");
  await sleep(1500);
  const r = await api(`/api/approvals/${j.approval.id}/consume`, KEY, payment());
  assert.equal(r.status, 410);
  assert.equal((await api(`/api/approvals/${j.approval.id}`, KEY, undefined, "GET").then((x) => x.json())).approval.closed_reason, "execution_window_elapsed");
  await restart();
});

test("expiration : le balayage périodique n'est pas nécessaire, la lecture suffit (le tableau de bord aussi)", async () => {
  await restart({ INGRAVITY_APPROVAL_TTL_SECONDS: "1" });
  const j = await pending(KEY);
  await sleep(1500);
  const html = await (await fetch(`${BASE}/`)).text();
  assert.ok(!html.includes(`/actions/${j.action_id}/decision`), "une demande expirée ne doit plus proposer Approve/Block");
  await restart();
});

test("migration : une ancienne demande en attente sans empreinte est refusée au démarrage", async () => {
  await stopServer();
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO actions (action_type, amount, metadata_json, decision, reason, risk_score, created_at) VALUES ('payment', 9000, '{}', 'pending_approval', 'legacy test.', 50, ?)").run(new Date().toISOString());
  const id = Number((db.prepare("SELECT max(id) AS id FROM actions").get() as { id: number }).id);
  db.close();
  extraEnv = {};
  await startServer();
  const check = new DatabaseSync(dbPath, { readOnly: true });
  const action = check.prepare("SELECT decision, reason FROM actions WHERE id = ?").get(id) as { decision: string; reason: string };
  const approval = check.prepare("SELECT status, closed_reason FROM approvals WHERE action_id = ?").get(id) as { status: string; closed_reason: string };
  check.close();
  assert.equal(action.decision, "blocked");
  assert.match(action.reason, /before approval binding/);
  assert.deepEqual({ ...approval }, { status: "expired", closed_reason: "created_before_approval_binding" });
});

test("réglage invalide des délais : le serveur refuse de démarrer", async () => {
  for (const env of [{ INGRAVITY_APPROVAL_TTL_SECONDS: "0" }, { INGRAVITY_APPROVAL_EXECUTION_WINDOW_SECONDS: "bientôt" }]) {
    const child = spawn("node", [path.join(root, "dist/index.mjs")], {
      cwd: root, stdio: "ignore",
      env: { ...process.env, PORT: String(PORT + 1), INGRAVITY_API_KEY: KEY, INGRAVITY_DATABASE_PATH: path.join(tmp, "bad.sqlite"), INGRAVITY_RULES_PATH: rulesPath, ...env },
    });
    assert.notEqual(await new Promise<number | null>((resolve) => child.once("exit", resolve)), 0);
  }
});
