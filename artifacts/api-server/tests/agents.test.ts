import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(tmpdir(), "ingravity-agents-"));
const KEY = "admin-key-0123456789";
const PORT = 39000 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const dbPath = path.join(tmp, "agents.sqlite");
const rulesPath = path.join(tmp, "rules.json");
writeFileSync(rulesPath, JSON.stringify({ rules: [
  { action_type: "payment", max_amount: 1000, action_if_exceeded: "pending_approval", block_at_or_above: 10000 },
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

const call = (url: string, key: string | undefined, body?: unknown, method = "POST") =>
  fetch(`${BASE}${url}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(key ? { "x-api-key": key } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const check = async (key: string, amount: number) =>
  (await call("/api/check-action", key, { action_type: "payment", amount, metadata: {} })).json();
async function newAgent(name: string): Promise<{ id: string; token: string }> {
  const r = await call("/api/agents", KEY, { name });
  assert.equal(r.status, 201);
  const j = await r.json();
  return { id: j.agent.id, token: j.token };
}
const agentAction = (id: string, action: string, reason?: string) =>
  call(`/api/agents/${id}/${action}`, KEY, reason ? { reason } : {});

test("création : le jeton n'apparaît qu'une fois et seul son hash est stocké", async () => {
  const { id, token } = await newAgent("billing-bot");
  assert.match(token, /^ig_agent_/);
  const list = JSON.stringify(await (await call("/api/agents", KEY, undefined, "GET")).json());
  assert.ok(!list.includes(token) && !list.includes("token_hash"), "la liste ne doit pas révéler le jeton");
  assert.ok(list.includes(id));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare("SELECT * FROM agents").all();
  db.close();
  assert.ok(!JSON.stringify(rows).includes(token), "le jeton ne doit pas être stocké en clair");
});

test("création : nom en double → 409, nom invalide → 400", async () => {
  assert.equal((await call("/api/agents", KEY, { name: "billing-bot" })).status, 409);
  assert.equal((await call("/api/agents", KEY, { name: "<script>" })).status, 400);
  assert.equal((await call("/api/agents", KEY, { name: "" })).status, 400);
});

test("un jeton d'agent évalue des actions et apparaît dans l'historique avec son nom", async () => {
  const { token } = await newAgent("support-bot");
  assert.equal((await check(token, 50)).decision, "approved");
  const html = await (await fetch(`${BASE}/`)).text();
  assert.ok(html.includes("support-bot"));
});

test("un jeton d'agent n'a aucun droit d'administration", async () => {
  const { token } = await newAgent("rogue-bot");
  assert.equal((await call("/api/agents", token, { name: "x" })).status, 401);
  assert.equal((await call("/api/agents", token, undefined, "GET")).status, 401);
  assert.equal((await call("/api/kill-switch", token, { active: true })).status, 401);
  assert.equal((await call("/rules", token, { rules: [] })).status, 401);
  assert.equal((await call("/actions/1/decision", token, { decision: "approved" })).status, 401);
});

test("jeton inconnu ou mal formé → 401", async () => {
  assert.equal((await call("/api/check-action", "ig_agent_inconnu", { action_type: "payment", amount: 1, metadata: {} })).status, 401);
});

test("suspendre, reprendre, révoquer : effet immédiat, et la révocation est définitive", async () => {
  const a = await newAgent("flow-bot");
  const other = await newAgent("other-bot");
  assert.equal((await check(a.token, 50)).decision, "approved");

  assert.equal((await agentAction(a.id, "suspend", "maintenance")).status, 200);
  const s = await check(a.token, 50);
  assert.equal(s.decision, "blocked");
  assert.match(s.reason, /suspended/);
  assert.equal((await check(other.token, 50)).decision, "approved"); // les autres agents ne sont pas touchés

  assert.equal((await agentAction(a.id, "resume")).status, 200);
  assert.equal((await check(a.token, 50)).decision, "approved");

  assert.equal((await agentAction(a.id, "revoke")).status, 200);
  const r = await check(a.token, 50);
  assert.equal(r.decision, "blocked");
  assert.match(r.reason, /revoked/);
  assert.equal((await agentAction(a.id, "resume")).status, 409);
  assert.equal((await agentAction(a.id, "suspend")).status, 409);
  assert.equal((await check(a.token, 50)).decision, "blocked");
});

test("agent inexistant → 404 ; action inconnue → 404", async () => {
  assert.equal((await agentAction("agt_000000000000", "suspend")).status, 404);
  const { id } = await newAgent("misc-bot");
  assert.equal((await agentAction(id, "explode")).status, 404);
});

test("kill switch global : bloque tout le monde, y compris la clé maître, et survit au redémarrage", async () => {
  const a = await newAgent("ks-bot");
  assert.equal((await check(a.token, 50)).decision, "approved");
  assert.equal((await call("/api/kill-switch", KEY, { active: true, reason: "incident test" })).status, 200);
  for (const key of [a.token, KEY]) {
    const r = await check(key, 50);
    assert.equal(r.decision, "blocked");
    assert.match(r.reason, /kill switch/i);
    assert.match(r.reason, /incident test/);
  }
  await restart();
  assert.equal((await check(a.token, 50)).decision, "blocked");
  assert.equal((await (await call("/api/kill-switch", KEY, undefined, "GET")).json()).active, true);
  assert.equal((await call("/api/kill-switch", KEY, { active: false })).status, 200);
  assert.equal((await check(a.token, 50)).decision, "approved");
  assert.equal((await call("/api/kill-switch", KEY, { active: "oui" })).status, 400);
});

test("disjoncteur : 5 blocages en moins de 60 s suspendent l'agent automatiquement", async () => {
  const a = await newAgent("noisy-bot");
  const bystander = await newAgent("calm-bot");
  let last: { decision: string; reason: string } = { decision: "", reason: "" };
  for (let i = 0; i < 5; i++) last = await check(a.token, 20000);
  assert.equal(last.decision, "blocked");
  assert.match(last.reason, /suspended automatically/);
  const next = await check(a.token, 50); // même une action anodine est maintenant refusée
  assert.equal(next.decision, "blocked");
  assert.match(next.reason, /suspended/);
  assert.equal((await check(bystander.token, 50)).decision, "approved");
  const agent = (await (await call(`/api/agents/${a.id}`, KEY, undefined, "GET")).json()).agent;
  assert.equal(agent.status, "suspended");
  assert.match(agent.statusReason, /Circuit breaker/);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const ev = db.prepare("SELECT event FROM agent_events WHERE agent_name = ?").all("noisy-bot").map((r) => r["event"]);
  db.close();
  assert.ok(ev.includes("auto_suspended"));
  // un administrateur peut le reprendre
  assert.equal((await agentAction(a.id, "resume")).status, 200);
  assert.equal((await check(a.token, 50)).decision, "approved");
});

test("disjoncteur : les validations humaines ne comptent pas, ni la clé maître", async () => {
  const a = await newAgent("careful-bot");
  for (let i = 0; i < 10; i++) assert.equal((await check(a.token, 5000)).decision, "pending_approval");
  assert.equal((await check(a.token, 50)).decision, "approved");
  for (let i = 0; i < 8; i++) assert.equal((await check(KEY, 20000)).decision, "blocked");
  assert.equal((await check(KEY, 50)).decision, "approved");
});

test("disjoncteur : INGRAVITY_BREAKER_THRESHOLD=0 le désactive", async () => {
  await restart({ INGRAVITY_BREAKER_THRESHOLD: "0" });
  const a = await newAgent("free-bot");
  for (let i = 0; i < 8; i++) await check(a.token, 20000);
  assert.equal((await check(a.token, 50)).decision, "approved");
  await restart();
});

test("réglage invalide du disjoncteur : le serveur refuse de démarrer", async () => {
  const child = spawn("node", [path.join(root, "dist/index.mjs")], {
    cwd: root, stdio: "ignore",
    env: { ...process.env, PORT: String(PORT + 1), INGRAVITY_API_KEY: KEY, INGRAVITY_DATABASE_PATH: path.join(tmp, "z.sqlite"),
      INGRAVITY_RULES_PATH: rulesPath, INGRAVITY_BREAKER_THRESHOLD: "beaucoup" },
  });
  assert.notEqual(await new Promise<number | null>((resolve) => child.once("exit", resolve)), 0);
});

// --- Dashboard ---------------------------------------------------------------
const browser = (url: string, init: RequestInit = {}) =>
  fetch(`${BASE}${url}`, { redirect: "manual", ...init, headers: { accept: "text/html", ...(init.headers ?? {}) } });
const form = (data: Record<string, string>) => new URLSearchParams(data).toString();
const formHeaders = { "content-type": "application/x-www-form-urlencoded" };
async function cookie(): Promise<string> {
  const r = await browser("/login", { method: "POST", headers: formHeaders, body: form({ api_key: KEY }) });
  return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
}

test("page Agents : sans session → /login", async () => {
  const r = await browser("/agents");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/login");
});

test("page Agents : créer, voir le jeton une seule fois, suspendre, kill switch", async () => {
  const c = await cookie();
  const created = await browser("/agents", { method: "POST", headers: { ...formHeaders, cookie: c }, body: form({ name: "ui-bot" }) });
  assert.equal(created.status, 201);
  const html = await created.text();
  const token = /ig_agent_[A-Za-z0-9_-]+/u.exec(html)?.[0];
  assert.ok(token, "le jeton doit s'afficher à la création");
  assert.equal((await check(token, 50)).decision, "approved");

  const again = await (await browser("/agents", { headers: { cookie: c } })).text();
  assert.ok(!again.includes(token), "le jeton ne doit plus jamais être réaffiché");
  assert.ok(again.includes("ui-bot"));

  const id = /\/agents\/(agt_[0-9a-f]+)\/suspend/u.exec(again.slice(again.indexOf("ui-bot") - 200))?.[1];
  assert.ok(id);
  const sus = await browser(`/agents/${id}/suspend`, { method: "POST", headers: { cookie: c } });
  assert.equal(sus.status, 303);
  assert.equal((await check(token, 50)).decision, "blocked");

  const on = await browser("/kill-switch", { method: "POST", headers: { ...formHeaders, cookie: c }, body: form({ active: "on", reason: "test" }) });
  assert.equal(on.status, 303);
  assert.match((await check(KEY, 50)).reason, /kill switch/i);
  assert.ok((await (await browser("/agents", { headers: { cookie: c } })).text()).includes("Global kill switch: ON"));
  await browser("/kill-switch", { method: "POST", headers: { ...formHeaders, cookie: c }, body: form({ active: "off" }) });
  assert.equal((await check(KEY, 50)).decision, "approved");
});

test("page Agents : un nom invalide affiche une erreur, pas un plantage", async () => {
  const c = await cookie();
  const r = await browser("/agents", { method: "POST", headers: { ...formHeaders, cookie: c }, body: form({ name: "<b>x</b>" }) });
  assert.equal(r.status, 400);
  assert.ok((await r.text()).includes("Agent name must be"));
});

// --- MCP -----------------------------------------------------------------------
async function mcpCall(key: string | undefined, args: unknown): Promise<{ status: number; text: string }> {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(key ? { "x-api-key": key } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ingravity_check_action", arguments: args } }),
  });
  return { status: r.status, text: await r.text() };
}

test("MCP : un jeton d'agent est accepté et soumis aux mêmes contrôles", async () => {
  const a = await newAgent("mcp-bot");
  const ok = await mcpCall(a.token, { action_type: "payment", amount: 50, metadata: {} });
  assert.equal(ok.status, 200);
  assert.ok(ok.text.includes("approved"), ok.text.slice(0, 300));
  await agentAction(a.id, "suspend");
  const blocked = await mcpCall(a.token, { action_type: "payment", amount: 50, metadata: {} });
  assert.ok(blocked.text.includes("blocked") && blocked.text.includes("suspended"), blocked.text.slice(0, 300));
  assert.equal((await mcpCall("ig_agent_faux", { action_type: "payment", amount: 50, metadata: {} })).status, 401);
  assert.equal((await mcpCall(undefined, { action_type: "payment", amount: 50, metadata: {} })).status, 401);
});
