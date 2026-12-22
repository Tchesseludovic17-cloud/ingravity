const assert = require("node:assert/strict");
const test = require("node:test");
const { InGravityGuard } = require("../dist/nodes/InGravity/InGravity.node.js");
const { ApprovalError, useApproval } = require("../dist/nodes/InGravity/approval.js");

const ID = "apr_0123456789abcdef";
const REQUEST = { action_type: "payment", amount: 5000, metadata: { to: "acme" } };

// ---------- Logique d'approbation seule (horloge et pause simulées) ----------
function scripted(statuses, consumeResponse) {
  const calls = [];
  let i = 0;
  const call = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET") {
      const s = statuses[Math.min(i++, statuses.length - 1)];
      if (typeof s === "object") return s;
      return { statusCode: 200, body: { approval: { id: ID, status: s, expires_at: "2026-12-21T15:00:00.000Z" } } };
    }
    return consumeResponse ?? { statusCode: 200, body: { valid: true, approval: { id: ID, status: "consumed", consumed_at: "2026-12-21T14:00:00.000Z", decided_by: "admin (dashboard)" } } };
  };
  return { call, calls };
}
function clock() {
  let t = 0;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

test("sans attente : présente la requête et renvoie l'approbation consommée", async () => {
  const { call, calls } = scripted([]);
  const out = await useApproval(call, ID, REQUEST);
  assert.equal(out.status, "consumed");
  assert.equal(out.decidedBy, "admin (dashboard)");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`POST /api/approvals/${ID}/consume`]);
  assert.deepEqual(calls[0].body, REQUEST);
});

test("avec attente : interroge jusqu'à l'accord, puis consomme", async () => {
  const { call, calls } = scripted(["pending", "pending", "approved"]);
  const c = clock();
  const out = await useApproval(call, ID, REQUEST, { maxWaitMs: 60000, pollIntervalMs: 3000, ...c });
  assert.equal(out.status, "consumed");
  assert.deepEqual(c.sleeps, [3000, 3000]);
  assert.deepEqual(calls.map((x) => x.method), ["GET", "GET", "GET", "POST"]);
});

for (const [status, code] of [["denied", "denied"], ["expired", "expired"], ["consumed", "already_consumed"], ["invalidated", "invalidated"]]) {
  test(`avec attente : statut ${status} → erreur ${code}, sans consommer`, async () => {
    const { call, calls } = scripted([status]);
    await assert.rejects(useApproval(call, ID, REQUEST, { maxWaitMs: 5000, pollIntervalMs: 1000, ...clock() }), (e) => e instanceof ApprovalError && e.code === code);
    assert.equal(calls.some((x) => x.method === "POST"), false);
  });
}

test("délai dépassé : message avec l'identifiant et l'échéance", async () => {
  const { call } = scripted(["pending"]);
  const c = clock();
  await assert.rejects(
    useApproval(call, ID, REQUEST, { maxWaitMs: 5000, pollIntervalMs: 3000, ...c }),
    (e) => e.code === "timeout" && e.message.includes(ID) && e.message.includes("2026-12-21T15:00:00.000Z") && e.message.includes("Use Approval"),
  );
  assert.deepEqual(c.sleeps, [3000, 2000]); // la dernière pause est tronquée au délai restant
});

test("requête modifiée : l'erreur du serveur est remontée telle quelle", async () => {
  const { call } = scripted([], { statusCode: 409, body: { valid: false, error: "payload_mismatch", message: "The request differs from the one that was approved." } });
  await assert.rejects(useApproval(call, ID, REQUEST), (e) => e.code === "payload_mismatch" && /differs/.test(e.message));
});

test("rejeu : usage unique", async () => {
  const { call } = scripted([], { statusCode: 409, body: { valid: false, error: "already_consumed", message: "This approval was already used. Approvals are single-use." } });
  await assert.rejects(useApproval(call, ID, REQUEST), (e) => e.code === "already_consumed");
});

test("identifiant invalide : refusé sans appel réseau", async () => {
  const { call, calls } = scripted([]);
  for (const bad of ["", "abc", "apr_xyz", `${ID}/../x`, "apr_0123456789ABCDEF"]) {
    await assert.rejects(useApproval(call, bad, REQUEST), (e) => e.code === "invalid_id");
  }
  assert.equal(calls.length, 0);
});

test("réponses inattendues : erreurs claires", async () => {
  await assert.rejects(useApproval(scripted([{ statusCode: 404, body: { message: "Approval not found." } }]).call, ID, REQUEST, { maxWaitMs: 1000, pollIntervalMs: 1000, ...clock() }), /Approval not found/);
  await assert.rejects(useApproval(scripted([{ statusCode: 200, body: { nope: true } }]).call, ID, REQUEST, { maxWaitMs: 1000, pollIntervalMs: 1000, ...clock() }), (e) => e.code === "invalid_response");
  await assert.rejects(useApproval(scripted([], { statusCode: 500, body: "boom" }).call, ID, REQUEST), (e) => e.code === "http_500");
});

test("une erreur réseau n'est pas avalée", async () => {
  const call = async () => { throw new Error("socket hang up"); };
  await assert.rejects(useApproval(call, ID, REQUEST), /socket hang up/);
});

// ---------- Le nœud complet ----------
const nodeDetails = { name: "InGravity Guard", type: "n8n-nodes-ingravity.inGravityGuard", typeVersion: 1, position: [0, 0], parameters: {} };
function nodeContext(parameters, handler) {
  const params = { apiBaseUrl: "https://ingravity.example/", apiKey: "agent-token", action_type: "payment", include_amount: true, amount: 5000, metadata: { to: "acme" }, operation: "checkAction", pendingBehavior: "stop", maxWaitSeconds: 120, pollIntervalSeconds: 1, ...parameters };
  const inputItems = [{ json: { orderId: "order-42" } }];
  const requests = [];
  return {
    requests, inputItems,
    context: {
      getInputData: () => inputItems,
      getNodeParameter: (name, _i, fallback) => (Object.hasOwn(params, name) ? params[name] : fallback),
      getNode: () => nodeDetails,
      helpers: { httpRequest: async (options) => { requests.push(options); return handler(options, requests.length); } },
    },
  };
}
const PENDING = { decision: "pending_approval", reason: "Amount 5000 exceeds the limit of 1000; decision applied: pending_approval.", risk_score: 100, action_id: 42, approval: { id: ID, status: "pending", expires_at: "2026-12-21T15:00:00.000Z" } };
const full = (statusCode, body) => ({ statusCode, body });
const approvalStatus = (status) => full(200, { approval: { id: ID, status } });
const CONSUMED = full(200, { valid: true, approval: { id: ID, status: "consumed", consumed_at: "2026-12-21T14:00:00.000Z", decided_by: "admin (dashboard)" } });

test("par défaut : s'arrête et indique l'identifiant à utiliser ensuite", async () => {
  const { context, requests } = nodeContext({}, () => PENDING);
  await assert.rejects(InGravityGuard.prototype.execute.call(context), (e) => /human approval/.test(e.message) && e.message.includes(`Approval id: ${ID}`) && /Use Approval/.test(e.message) && e.message.includes("2026-12-21T15:00:00.000Z"));
  assert.equal(requests.length, 1);
});

test("ancien serveur sans identifiant d'approbation : s'arrête avec une explication", async () => {
  const { context } = nodeContext({ pendingBehavior: "wait" }, () => ({ decision: "pending_approval", reason: "x", risk_score: 50 }));
  await assert.rejects(InGravityGuard.prototype.execute.call(context), /did not return an approval id/);
});

test("attente : accord humain, puis la requête exacte est présentée une seule fois", async () => {
  const { context, requests, inputItems } = nodeContext({ pendingBehavior: "wait" }, (options) => {
    if (options.url.endsWith("/check-action")) return PENDING;
    if (options.method === "GET") return approvalStatus("approved");
    return CONSUMED;
  });
  const result = await InGravityGuard.prototype.execute.call(context);
  assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`), [
    "POST https://ingravity.example/check-action",
    `GET https://ingravity.example/api/approvals/${ID}`,
    `POST https://ingravity.example/api/approvals/${ID}/consume`,
  ]);
  assert.deepEqual(requests[2].body, { action_type: "payment", amount: 5000, metadata: { to: "acme" } });
  assert.equal(requests[2].headers["X-API-Key"], "agent-token");
  assert.equal(requests[1].returnFullResponse, true);
  const json = result[0][0].json;
  assert.equal(json.orderId, inputItems[0].json.orderId);
  assert.equal(json.ingravity_check.decision, "pending_approval");
  assert.equal(json.ingravity_check.action_id, 42);
  assert.equal(json.ingravity_approval.status, "consumed");
  assert.equal(json.ingravity_approval.id, ID);
});

test("attente : une décision qui arrive pendant l'attente est prise en compte", async () => {
  let gets = 0;
  const { context } = nodeContext({ pendingBehavior: "wait" }, (options) => {
    if (options.url.endsWith("/check-action")) return PENDING;
    if (options.method === "GET") return approvalStatus(++gets < 2 ? "pending" : "approved");
    return CONSUMED;
  });
  const started = Date.now();
  const result = await InGravityGuard.prototype.execute.call(context);
  assert.equal(result[0][0].json.ingravity_approval.status, "consumed");
  assert.ok(Date.now() - started >= 900, "le nœud aurait dû patienter une seconde");
});

test("attente : refus humain → erreur, rien n'est exécuté", async () => {
  const { context, requests } = nodeContext({ pendingBehavior: "wait" }, (options) => (options.url.endsWith("/check-action") ? PENDING : approvalStatus("denied")));
  await assert.rejects(InGravityGuard.prototype.execute.call(context), /A human denied this request/);
  assert.equal(requests.some((r) => r.url.endsWith("/consume")), false);
});

test("attente : délai dépassé → erreur avec l'identifiant", async () => {
  const { context } = nodeContext({ pendingBehavior: "wait", maxWaitSeconds: 1 }, (options) => (options.url.endsWith("/check-action") ? PENDING : approvalStatus("pending")));
  await assert.rejects(InGravityGuard.prototype.execute.call(context), (e) => /No decision arrived in time/.test(e.message) && e.message.includes(ID));
});

test("attente : accord valable mais requête refusée à la consommation → erreur du serveur", async () => {
  const { context } = nodeContext({ pendingBehavior: "wait" }, (options) => {
    if (options.url.endsWith("/check-action")) return PENDING;
    if (options.method === "GET") return approvalStatus("approved");
    return full(410, { valid: false, error: "expired", message: "This approval has expired. Submit a new request." });
  });
  await assert.rejects(InGravityGuard.prototype.execute.call(context), /This approval has expired/);
});

test("Use Approval : consomme avec la requête exacte et passe l'élément", async () => {
  const { context, requests } = nodeContext({ operation: "useApproval", approvalId: ID }, () => CONSUMED);
  const result = await InGravityGuard.prototype.execute.call(context);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `https://ingravity.example/api/approvals/${ID}/consume`);
  assert.deepEqual(requests[0].body, { action_type: "payment", amount: 5000, metadata: { to: "acme" } });
  assert.equal(result[0][0].json.ingravity_approval.status, "consumed");
});

test("Use Approval : rejeu, requête modifiée et identifiant invalide sont refusés", async () => {
  const replay = nodeContext({ operation: "useApproval", approvalId: ID }, () => full(409, { valid: false, error: "already_consumed", message: "This approval was already used. Approvals are single-use." }));
  await assert.rejects(InGravityGuard.prototype.execute.call(replay.context), /single-use/);
  const tampered = nodeContext({ operation: "useApproval", approvalId: ID, amount: 99999 }, () => full(409, { valid: false, error: "payload_mismatch", message: "The request differs from the one that was approved. The approval is now invalidated." }));
  await assert.rejects(InGravityGuard.prototype.execute.call(tampered.context), /differs from the one that was approved/);
  const bad = nodeContext({ operation: "useApproval", approvalId: "nope" }, () => CONSUMED);
  await assert.rejects(InGravityGuard.prototype.execute.call(bad.context), /approval id is not valid/);
  assert.equal(bad.requests.length, 0);
});

test("une action approuvée automatiquement n'ouvre aucune approbation", async () => {
  const { context, requests } = nodeContext({ pendingBehavior: "wait" }, () => ({ decision: "approved", reason: "ok", risk_score: 0, action_id: 7 }));
  const result = await InGravityGuard.prototype.execute.call(context);
  assert.equal(requests.length, 1);
  assert.equal(result[0][0].json.ingravity_check.action_id, 7);
  assert.equal(result[0][0].json.ingravity_approval, undefined);
});

test("bloquée : toujours une erreur, même en mode attente", async () => {
  const { context, requests } = nodeContext({ pendingBehavior: "wait" }, () => ({ decision: "blocked", reason: "Hard block threshold reached.", risk_score: 100, action_id: 9 }));
  await assert.rejects(InGravityGuard.prototype.execute.call(context), /InGravity blocked this action/);
  assert.equal(requests.length, 1);
});
