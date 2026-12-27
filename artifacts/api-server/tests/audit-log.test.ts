import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(tmpdir(), "ingravity-audit-"));
const KEY = "admin-key-0123456789";
const PORT = 39700 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const dbPath = path.join(tmp, "audit.sqlite");
const rulesPath = path.join(tmp, "rules.json");
const RULES = [
  { action_type: "payment", max_amount: 1000, action_if_exceeded: "pending_approval", block_at_or_above: 100000 },
  { action_type: "email", max_sends: 10, send_count_field: "recipients", action_if_exceeded: "blocked" },
];
const writeRules = (rules: unknown) => writeFileSync(rulesPath, JSON.stringify({ rules }));
writeRules(RULES);

let server: ChildProcess | undefined;
async function startServer(): Promise<void> {
  server = spawn("node", [path.join(root, "dist/index.mjs")], {
    cwd: root, stdio: "ignore",
    env: { ...process.env, PORT: String(PORT), INGRAVITY_API_KEY: KEY, INGRAVITY_DATABASE_PATH: dbPath,
      INGRAVITY_RULES_PATH: rulesPath, OLLAMA_BASE_URL: "http://127.0.0.1:1", LOG_LEVEL: "silent" },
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
before(startServer);
after(stopServer);

const api = (url: string, key: string | undefined, body?: unknown, method = "POST") =>
  fetch(`${BASE}${url}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(key ? { "x-api-key": key } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const check = async (body: unknown, key = KEY) => (await api("/api/check-action", key, body)).json();
const payment = (amount: number, extra: Record<string, unknown> = {}) => ({ action_type: "payment", amount, metadata: { to: "acme", ...extra } });
const form = (data: Record<string, string>) => new URLSearchParams(data).toString();
async function adminCookie(): Promise<string> {
  const r = await fetch(`${BASE}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" }, body: form({ api_key: KEY }) });
  return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
}
const dashboardPost = async (url: string, data: Record<string, string>) =>
  fetch(`${BASE}${url}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", cookie: await adminCookie() }, body: form(data) });
const rows = (sql: string, ...args: unknown[]) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const out = db.prepare(sql).all(...(args as never[])) as Array<Record<string, unknown>>;
  db.close();
  return out;
};
const versions = async () => (await (await api("/api/rules/versions", KEY, undefined, "GET")).json()) as { current: string; changes: Array<{ version: string; source: string; changed_by?: string; rule_count: number; current: boolean }> };

test("la réponse indique la règle appliquée et la version des règles", async () => {
  const a = await check(payment(5000));
  assert.equal(a.rule_id, "payment");
  assert.match(a.rules_version, /^[0-9a-f]{12}$/u);
  const b = await check({ action_type: "wire_transfer", amount: 10, metadata: {} });
  assert.equal(b.rule_id, null); // aucune règle : défaut « validation humaine »
  assert.equal(b.rules_version, a.rules_version);
});

test("chaque action enregistrée garde la règle, la version et l'empreinte de la requête brute", async () => {
  const r = await check(payment(4321, { secret_note: "unique-marker-xyz" }));
  const [row] = rows("SELECT rule_id, rules_version, payload_hash, metadata_json FROM actions WHERE id = ?", r.action_id);
  assert.equal(row!["rule_id"], "payment");
  assert.equal(row!["rules_version"], r.rules_version);
  assert.match(String(row!["payload_hash"]), /^[0-9a-f]{64}$/u);
  assert.ok(!String(row!["payload_hash"]).includes("unique-marker"));
});

test("même requête, même agent : même empreinte ; requête différente : empreinte différente", async () => {
  const one = await check(payment(111));
  const two = await check(payment(111));
  const three = await check(payment(112));
  const h = (id: number) => String(rows("SELECT payload_hash FROM actions WHERE id = ?", id)[0]!["payload_hash"]);
  assert.equal(h(one.action_id), h(two.action_id));
  assert.notEqual(h(one.action_id), h(three.action_id));
});

test("les blocages de contrôle (kill switch) sont aussi audités, sans règle", async () => {
  await api("/api/kill-switch", KEY, { active: true, reason: "audit test" });
  const r = await check(payment(50));
  await api("/api/kill-switch", KEY, { active: false });
  assert.equal(r.decision, "blocked");
  assert.equal(r.rule_id, null);
  const [row] = rows("SELECT rule_id, rules_version, payload_hash FROM actions WHERE id = ?", r.action_id);
  assert.equal(row!["rule_id"], null);
  assert.match(String(row!["rules_version"]), /^[0-9a-f]{12}$/u);
  assert.match(String(row!["payload_hash"]), /^[0-9a-f]{64}$/u);
});

test("historique : le jeu de règles initial est enregistré", async () => {
  const v = await versions();
  assert.equal(v.changes.at(-1)!.source, "initial");
  assert.equal(v.changes.at(-1)!.rule_count, 2);
  assert.equal(v.changes.filter((c) => c.current).length, 1);
});

test("modifier une règle depuis le tableau de bord crée une nouvelle version et conserve l'ancienne", async () => {
  const before = await check(payment(5000));
  const edit = await dashboardPost("/rules", { action_type: "payment", max_amount: "3000", action_if_exceeded: "pending_approval" });
  assert.equal(edit.status, 303);
  const after = await check(payment(5000));
  assert.notEqual(after.rules_version, before.rules_version);
  assert.equal((await check(payment(2500))).decision, "approved"); // la nouvelle limite s'applique

  const old = rows("SELECT rules_version FROM actions WHERE id = ?", before.action_id)[0]!;
  assert.equal(old["rules_version"], before.rules_version);

  const v = await versions();
  assert.equal(v.current, after.rules_version);
  assert.equal(v.changes[0]!.version, after.rules_version);
  assert.equal(v.changes[0]!.source, "rule form");
  assert.equal(v.changes[0]!.changed_by, "admin (dashboard)");

  const snapshot = await (await api(`/api/rules/versions/${before.rules_version}`, KEY, undefined, "GET")).json();
  assert.equal(snapshot.rules.find((r: { action_type: string }) => r.action_type === "payment").max_amount, 1000);
  const now = await (await api(`/api/rules/versions/${after.rules_version}`, KEY, undefined, "GET")).json();
  assert.equal(now.rules.find((r: { action_type: string }) => r.action_type === "payment").max_amount, 3000);
});

test("activer un modèle est journalisé avec son nom", async () => {
  const r = await dashboardPost("/rules/templates/emails/activate", {});
  assert.equal(r.status, 303);
  const v = await versions();
  assert.match(v.changes[0]!.source, /^template: emails$/u);
});

test("la page des actions affiche la règle appliquée", async () => {
  const html = await (await fetch(`${BASE}/`)).text();
  assert.ok(html.includes('<th scope="col">Rule</th>'));
  assert.ok(html.includes("rules version "));
});

test("une modification du fichier faite hors de l'application est détectée au redémarrage", async () => {
  const before = (await versions()).current;
  await stopServer();
  writeRules([{ action_type: "payment", max_amount: 50, action_if_exceeded: "blocked" }]);
  await startServer();
  const v = await versions();
  assert.notEqual(v.current, before);
  assert.match(v.changes[0]!.source, /^startup \(rules file changed outside the app\)$/u);
  const count = v.changes.length;
  await stopServer(); await startServer();
  assert.equal((await versions()).changes.length, count);
});

test("la version ne dépend ni de l'ordre des règles ni de l'ordre des champs", async () => {
  const ref = (await versions()).current;
  await stopServer();
  writeRules([{ action_if_exceeded: "blocked", max_amount: 50, action_type: "payment" }]);
  await startServer();
  assert.equal((await versions()).current, ref);
  await stopServer();
  const rules = [...RULES].reverse().map((r) => Object.fromEntries(Object.entries(r).reverse()));
  writeRules(rules);
  await startServer();
  const a = (await versions()).current;
  await stopServer();
  writeRules(RULES);
  await startServer();
  assert.equal((await versions()).current, a);
});

test("l'historique est réservé à l'administrateur", async () => {
  const agent = await (await api("/api/agents", KEY, { name: "audit-bot" })).json();
  assert.equal((await api("/api/rules/versions", agent.token, undefined, "GET")).status, 401);
  assert.equal((await api("/api/rules/versions", undefined, undefined, "GET")).status, 401);
  const version = (await versions()).current;
  assert.equal((await api(`/api/rules/versions/${version}`, agent.token, undefined, "GET")).status, 401);
});

test("version inconnue ou mal formée : 404", async () => {
  for (const v of ["000000000000", "zzz", "../etc/passwd", "ABCDEF123456"]) {
    assert.equal((await api(`/api/rules/versions/${encodeURIComponent(v)}`, KEY, undefined, "GET")).status, 404, v);
  }
});

test("métadonnées trop imbriquées : 400 ; imbrication raisonnable : acceptée", async () => {
  const nest = (n: number) => { let o: unknown = "x"; for (let i = 0; i < n; i++) o = { a: o }; return o; };
  assert.equal((await api("/api/check-action", KEY, { action_type: "payment", amount: 10, metadata: { deep: nest(40) } })).status, 400);
  assert.equal((await api("/api/check-action", KEY, { action_type: "payment", amount: 10, metadata: { deep: nest(20) } })).status, 200);
});
