// Empreinte d'une requête : HMAC-SHA256 sur une forme canonique (clés triées,
// sans espaces). Deux requêtes identiques donnent la même empreinte, quel que
// soit l'ordre des champs ; toute différence de valeur la change.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface HashableRequest {
  /** Identité qui a fait la demande : identifiant d'agent, ou null pour la clé maître. */
  identity: string | null;
  actionType: string;
  amount?: number;
  metadata: Record<string, unknown>;
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError("Non-finite numbers cannot be hashed.");
      }
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const parts = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
      return `{${parts.join(",")}}`;
    }
    default:
      throw new TypeError(`Cannot hash a value of type ${typeof value}.`);
  }
}

export function requestHash(key: Buffer, request: HashableRequest): string {
  const material = canonicalJson({
    identity: request.identity,
    action_type: request.actionType,
    ...(request.amount === undefined ? {} : { amount: request.amount }),
    metadata: request.metadata,
  });
  return createHmac("sha256", key)
    .update(`ingravity-approval-v1\n${material}`)
    .digest("hex");
}

export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
