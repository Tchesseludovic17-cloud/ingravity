import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, hashesEqual, requestHash } from "../src/domain/request-hash.ts";

const key = Buffer.from("k".repeat(32));
const base = { identity: "agt_1", actionType: "payment", amount: 5000, metadata: { to: "acme", note: "x" } };

test("l'ordre des champs ne change pas l'empreinte", () => {
  const a = requestHash(key, base);
  const b = requestHash(key, { ...base, metadata: { note: "x", to: "acme" } });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/u);
});

test("toute différence de valeur change l'empreinte", () => {
  const ref = requestHash(key, base);
  assert.notEqual(ref, requestHash(key, { ...base, amount: 5001 }));
  assert.notEqual(ref, requestHash(key, { ...base, actionType: "Payment" }));
  assert.notEqual(ref, requestHash(key, { ...base, metadata: { to: "acme", note: "x", extra: 1 } }));
  assert.notEqual(ref, requestHash(key, { ...base, metadata: { to: "acme2", note: "x" } }));
  assert.notEqual(ref, requestHash(key, { ...base, identity: "agt_2" }));
  assert.notEqual(ref, requestHash(key, { ...base, identity: null }));
  const { amount: _omit, ...withoutAmount } = base;
  assert.notEqual(ref, requestHash(key, withoutAmount));
});

test("types distincts : 5 et \"5\", true et \"true\" ne se confondent pas", () => {
  const h = (value: unknown) => requestHash(key, { ...base, metadata: { v: value } });
  assert.notEqual(h(5), h("5"));
  assert.notEqual(h(true), h("true"));
  assert.notEqual(h(null), h("null"));
});

test("l'ordre d'un tableau compte, pas celui des clés d'objets imbriqués", () => {
  const h = (value: unknown) => requestHash(key, { ...base, metadata: { v: value } });
  assert.notEqual(h([1, 2]), h([2, 1]));
  assert.equal(h({ a: 1, b: { c: 2, d: 3 } }), h({ b: { d: 3, c: 2 }, a: 1 }));
});

test("une autre clé secrète donne une autre empreinte", () => {
  assert.notEqual(requestHash(key, base), requestHash(Buffer.from("z".repeat(32)), base));
});

test("valeurs non sérialisables refusées", () => {
  assert.throws(() => canonicalJson({ v: Number.NaN }));
  assert.throws(() => canonicalJson({ v: () => 1 }));
  assert.throws(() => canonicalJson({ v: 10n }));
});

test("unicode et caractères spéciaux stables", () => {
  const a = requestHash(key, { ...base, metadata: { to: "Café ☕ \"q\" \\ \n" } });
  const b = requestHash(key, { ...base, metadata: { to: "Café ☕ \"q\" \\ \n" } });
  assert.equal(a, b);
});

test("hashesEqual : comparaison exacte", () => {
  assert.equal(hashesEqual("abc", "abc"), true);
  assert.equal(hashesEqual("abc", "abd"), false);
  assert.equal(hashesEqual("abc", "abcd"), false);
});
