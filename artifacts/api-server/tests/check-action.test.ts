import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateAction, type ActionRule } from "../src/domain/check-action.ts";

const payment: ActionRule = {
  action_type: "payment",
  max_amount: 1000,
  action_if_exceeded: "pending_approval",
  block_at_or_above: 10000,
};

test("aucune règle : validation humaine par défaut, jamais d'approbation automatique", () => {
  const r = evaluateAction({ actionType: "inconnu", metadata: {} }, undefined);
  assert.equal(r.decision, "pending_approval");
  assert.equal(r.riskScore, 50);
});

test("paiement sous la limite : approuvé", () => {
  const r = evaluateAction({ actionType: "payment", amount: 500, metadata: {} }, payment);
  assert.equal(r.decision, "approved");
  assert.equal(r.riskScore, 0);
});

test("paiement exactement à la limite : approuvé (limite incluse)", () => {
  const r = evaluateAction({ actionType: "payment", amount: 1000, metadata: {} }, payment);
  assert.equal(r.decision, "approved");
});

test("paiement au-dessus de la limite : validation humaine", () => {
  const r = evaluateAction({ actionType: "payment", amount: 2000, metadata: {} }, payment);
  assert.equal(r.decision, "pending_approval");
  assert.ok(r.riskScore > 0 && r.riskScore <= 100);
});

test("paiement au seuil de blocage : bloqué", () => {
  const r = evaluateAction({ actionType: "payment", amount: 10000, metadata: {} }, payment);
  assert.equal(r.decision, "blocked");
});

test("montant absent alors que la règle l'exige : validation humaine (pas d'approbation)", () => {
  const r = evaluateAction({ actionType: "payment", metadata: {} }, payment);
  assert.equal(r.decision, "pending_approval");
});

test("limite d'envois dépassée", () => {
  const rule: ActionRule = {
    action_type: "email", max_sends: 10, send_count_field: "recipients",
    action_if_exceeded: "blocked",
  };
  const r = evaluateAction({ actionType: "email", metadata: { recipients: 50 } }, rule);
  assert.equal(r.decision, "blocked");
});

test("champ d'envois invalide (texte, négatif) : validation humaine", () => {
  const rule: ActionRule = { action_type: "email", max_sends: 10, send_count_field: "recipients" };
  for (const bad of ["50", -1, null, undefined]) {
    const r = evaluateAction({ actionType: "email", metadata: { recipients: bad } }, rule);
    assert.equal(r.decision, "pending_approval", `valeur ${String(bad)}`);
  }
});

test("mot-clé sensible détecté sans tenir compte de la casse", () => {
  const rule: ActionRule = {
    action_type: "file_access", sensitive_keywords: [".env", "Passwords"],
    keyword_field: "path", action_if_exceeded: "blocked",
  };
  const r = evaluateAction({ actionType: "file_access", metadata: { path: "/srv/PASSWORDS.txt" } }, rule);
  assert.equal(r.decision, "blocked");
  assert.equal(r.riskScore, 100);
});

test("aucun mot-clé sensible : approuvé", () => {
  const rule: ActionRule = {
    action_type: "file_access", sensitive_keywords: [".env"], keyword_field: "path",
  };
  const r = evaluateAction({ actionType: "file_access", metadata: { path: "/srv/readme.md" } }, rule);
  assert.equal(r.decision, "approved");
});

test("règle action_if_matched : décision imposée, risque 100", () => {
  const rule: ActionRule = { action_type: "deploy", action_if_matched: "pending_approval" };
  const r = evaluateAction({ actionType: "deploy", metadata: {} }, rule);
  assert.equal(r.decision, "pending_approval");
  assert.equal(r.riskScore, 100);
});

test("le score de risque reste entre 0 et 100", () => {
  const r = evaluateAction({ actionType: "payment", amount: 9999, metadata: {} },
    { ...payment, block_at_or_above: undefined });
  assert.ok(r.riskScore >= 0 && r.riskScore <= 100);
});

// --- Cas limite : un contrôle manquant ne doit pas ATTÉNUER un blocage déjà établi.
test("mot-clé interdit + montant absent : doit rester bloqué (pas rétrogradé en validation humaine)", () => {
  const rule: ActionRule = {
    action_type: "transfer", max_amount: 100, sensitive_keywords: ["crypto"],
    keyword_field: "memo", action_if_exceeded: "blocked",
  };
  const r = evaluateAction({ actionType: "transfer", metadata: { memo: "send crypto" } }, rule);
  assert.equal(r.decision, "blocked");
});
