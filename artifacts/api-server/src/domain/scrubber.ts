// Toutes les expressions ont des bornes explicites : un texte volontairement
// très long ne doit pas pouvoir ralentir le serveur (déni de service).
//
// Masquage déterministe des secrets et données personnelles.
//
// Les règles sont évaluées sur les données brutes ; le masquage s'applique
// ensuite, juste avant l'écriture en base et l'envoi à l'Advisor. Les données
// brutes ne sont donc ni stockées ni transmises à un modèle.

export type RedactionKind = "secret" | "card" | "email" | "ssn" | "phone";
export type RedactionCounts = Partial<Record<RedactionKind, number>>;

const PLACEHOLDER: Record<RedactionKind, string> = {
  secret: "[SECRET_REDACTED]",
  card: "[CARD_REDACTED]",
  email: "[PII_EMAIL]",
  ssn: "[PII_SSN]",
  phone: "[PII_PHONE]",
};

// Noms de champs dont la valeur est toujours masquée (comparaison sur le nom
// normalisé : minuscules, sans séparateurs).
const SECRET_KEY_PARTS = [
  "password", "passwd", "secret", "apikey", "authorization", "privatekey",
  "cvv", "cvc", "accesstoken", "refreshtoken", "authtoken", "credential",
];
const SECRET_KEY_EXACT = new Set(["token", "pin", "bearer"]);

function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return (
    SECRET_KEY_EXACT.has(normalized) ||
    SECRET_KEY_PARTS.some((part) => normalized.includes(part))
  );
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]{0,8000}?-----END [A-Z ]{0,30}PRIVATE KEY-----/gu,
  /\bsk-[A-Za-z0-9_-]{16,}/gu,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/gu,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bAIza[0-9A-Za-z_-]{30,}/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
];

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function bump(counts: RedactionCounts, kind: RedactionKind, by = 1): void {
  counts[kind] = (counts[kind] ?? 0) + by;
}

export function scrubString(input: string, counts: RedactionCounts = {}): string {
  let text = input;

  text = text.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]{8,}=*/gu, () => {
    bump(counts, "secret");
    return `Bearer ${PLACEHOLDER.secret}`;
  });
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, () => {
      bump(counts, "secret");
      return PLACEHOLDER.secret;
    });
  }
  text = text.replace(/\b\d(?:[ -]?\d){12,18}\b/gu, (match) => {
    if (!luhnValid(match.replace(/[ -]/gu, ""))) return match;
    bump(counts, "card");
    return PLACEHOLDER.card;
  });
  text = text.replace(/\b\d{3}-\d{2}-\d{4}\b/gu, () => {
    bump(counts, "ssn");
    return PLACEHOLDER.ssn;
  });
  text = text.replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/gu, () => {
    bump(counts, "email");
    return PLACEHOLDER.email;
  });
  text = text.replace(/\+\d[\d\s().-]{7,20}\d/gu, () => {
    bump(counts, "phone");
    return PLACEHOLDER.phone;
  });
  return text;
}

const MAX_DEPTH = 8;

function scrubInner(value: unknown, counts: RedactionCounts, depth: number): unknown {
  if (typeof value === "string") return scrubString(value, counts);
  if (depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => scrubInner(item, counts, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (isSecretKey(key) && inner !== null && inner !== undefined && inner !== "") {
        bump(counts, "secret");
        out[key] = PLACEHOLDER.secret;
      } else {
        out[key] = scrubInner(inner, counts, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export interface ScrubResult<T> {
  data: T;
  redactions: RedactionCounts;
}

/** Retourne une copie masquée ; l'objet d'origine n'est jamais modifié. */
export function scrubData<T>(value: T): ScrubResult<T> {
  const redactions: RedactionCounts = {};
  return { data: scrubInner(value, redactions, 0) as T, redactions };
}

export function totalRedactions(counts: RedactionCounts): number {
  return Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
}
