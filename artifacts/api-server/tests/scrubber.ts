import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubData, scrubString, totalRedactions } from "../src/domain/scrubber.ts";

test("clés d'API connues masquées", () => {
  const samples = [
    "sk-proj-abcdefghijklmnopqrstuvwx",
    "sk_live_abcdefghijklmnopqrstuv",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "github_pat_11ABCDEFG0123456789_abcdefghij",
    "xoxb-1234567890-abcdefghij",
    "AKIAABCDEFGHIJKLMNOP",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
  ];
  for (const secret of samples) {
    const out = scrubString(`clé: ${secret} fin`);
    assert.ok(!out.includes(secret), `non masqué : ${secret}`);
    assert.ok(out.includes("[SECRET_REDACTED]"));
  }
});

test("jeton Bearer et clé privée masqués", () => {
  assert.equal(scrubString("Authorization: Bearer abc123def456ghi789"), "Authorization: Bearer [SECRET_REDACTED]");
  const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----";
  assert.equal(scrubString(key), "[SECRET_REDACTED]");
});

test("carte bancaire : masquée seulement si le numéro est valide (Luhn)", () => {
  assert.equal(scrubString("carte 4242 4242 4242 4242 ok"), "carte [CARD_REDACTED] ok");
  assert.equal(scrubString("carte 4242-4242-4242-4242"), "carte [CARD_REDACTED]");
  assert.equal(scrubString("commande 1234567890123456"), "commande 1234567890123456");
});

test("e-mail, numéro de sécu américain et téléphone international masqués", () => {
  assert.equal(scrubString("écrire à marie@example.com"), "écrire à [PII_EMAIL]");
  assert.equal(scrubString("SSN 123-45-6789"), "SSN [PII_SSN]");
  assert.equal(scrubString("appel +225 07 12 34 56 78"), "appel [PII_PHONE]");
});

test("pas de faux positifs sur des données ordinaires", () => {
  for (const ok of ["montant 4500", "ref ORD-2026-0042", "chemin /srv/app/readme.md", "2026-12-13T14:30:00Z", "version 1.2.3", "10 000 euros"]) {
    assert.equal(scrubString(ok), ok);
  }
});

test("noms de champs sensibles : valeur masquée, même sans motif reconnaissable", () => {
  const { data, redactions } = scrubData({
    password: "hunter2", api_key: "abc", Authorization: "xyz", token: "t",
    token_count: 42, user: { client_secret: "s3cr3t", name: "Awa" },
  });
  assert.deepEqual(data, {
    password: "[SECRET_REDACTED]", api_key: "[SECRET_REDACTED]", Authorization: "[SECRET_REDACTED]",
    token: "[SECRET_REDACTED]", token_count: 42, user: { client_secret: "[SECRET_REDACTED]", name: "Awa" },
  });
  assert.equal(totalRedactions(redactions), 5);
});

test("parcourt les tableaux et les objets imbriqués, sans modifier l'original", () => {
  const original = { items: [{ note: "carte 4242 4242 4242 4242" }, "ghp_abcdefghijklmnopqrstuvwxyz0123456789"] };
  const copy = JSON.parse(JSON.stringify(original));
  const { data } = scrubData(original);
  assert.deepEqual(original, copy);
  assert.equal(JSON.stringify(data).includes("4242"), false);
  assert.equal(JSON.stringify(data).includes("ghp_"), false);
});

test("valeurs non textuelles inchangées", () => {
  const { data, redactions } = scrubData({ amount: 12.5, ok: true, none: null, list: [1, 2] });
  assert.deepEqual(data, { amount: 12.5, ok: true, none: null, list: [1, 2] });
  assert.equal(totalRedactions(redactions), 0);
});

test("longue chaîne : traitement rapide (pas d'explosion de regex)", () => {
  const long = "1".repeat(200_000) + " " + "a".repeat(200_000);
  const start = performance.now();
  scrubString(long);
  assert.ok(performance.now() - start < 2000, "trop lent");
});

test("textes pathologiques : temps de traitement borné", () => {
  const cases = [
    "-----BEGIN PRIVATE KEY-----".repeat(3000),
    "+1 ".repeat(30000),
    "a@".repeat(40000),
    "Bearer ".repeat(20000),
    "4".repeat(100000) + " " + "-".repeat(100000),
  ];
  for (const text of cases) {
    const start = performance.now();
    scrubString(text);
    assert.ok(performance.now() - start < 1500, `trop lent sur : ${text.slice(0, 20)}…`);
  }
});
