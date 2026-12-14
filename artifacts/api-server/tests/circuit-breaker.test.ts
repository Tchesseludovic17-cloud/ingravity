import { test } from "node:test";
import assert from "node:assert/strict";
import { BlockWindow } from "../src/domain/circuit-breaker.ts";

test("le seuil est atteint au 5e blocage dans la fenêtre", () => {
  const w = new BlockWindow(5, 60_000);
  const results = [0, 1, 2, 3, 4].map((i) => w.record("a", 1000 + i * 1000));
  assert.deepEqual(results, [false, false, false, false, true]);
});

test("les blocages plus anciens que la fenêtre ne comptent plus", () => {
  const w = new BlockWindow(3, 10_000);
  w.record("a", 0);
  w.record("a", 1000);
  assert.equal(w.record("a", 20_000), false); // les deux premiers ont expiré
  assert.equal(w.record("a", 21_000), false);
  assert.equal(w.record("a", 22_000), true);
});

test("chaque agent a son propre compteur", () => {
  const w = new BlockWindow(2, 60_000);
  assert.equal(w.record("a", 0), false);
  assert.equal(w.record("b", 1), false);
  assert.equal(w.record("a", 2), true);
  assert.equal(w.record("b", 3), true);
});

test("seuil 0 : désactivé", () => {
  const w = new BlockWindow(0, 60_000);
  for (let i = 0; i < 20; i++) assert.equal(w.record("a", i), false);
});

test("reset remet le compteur à zéro", () => {
  const w = new BlockWindow(2, 60_000);
  w.record("a", 0);
  w.reset("a");
  assert.equal(w.record("a", 1), false);
});
