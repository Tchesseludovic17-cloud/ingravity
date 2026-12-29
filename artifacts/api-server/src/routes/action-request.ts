import type { ActionInput } from "../domain/check-action";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MAX_METADATA_DEPTH = 32;

// Itératif (pas de récursion) : un corps très imbriqué ne doit pas faire planter le serveur.
function isTooDeep(value: unknown, limit: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 1]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop() as [unknown, number];
    if (typeof current !== "object" || current === null) continue;
    if (depth > limit) return true;
    for (const inner of Object.values(current)) stack.push([inner, depth + 1]);
  }
  return false;
}

export type ParsedActionRequest =
  | { ok: true; action: ActionInput }
  | { ok: false; error: string };

/** Valide le corps d'une requête d'action (check-action et consume). */
export function parseActionRequest(body: unknown): ParsedActionRequest {
  if (!isRecord(body)) {
    return { ok: false, error: "The request body must be a JSON object." };
  }

  const { action_type, amount, metadata } = body;
  if (typeof action_type !== "string" || action_type.trim().length === 0) {
    return { ok: false, error: "The action_type field must be a non-empty string." };
  }
  if (
    amount !== undefined &&
    (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)
  ) {
    return { ok: false, error: "The amount field must be zero or a positive number when provided." };
  }
  if (!isRecord(metadata)) {
    return { ok: false, error: "The metadata field must be a JSON object." };
  }

  if (isTooDeep(metadata, MAX_METADATA_DEPTH)) {
    return { ok: false, error: "The metadata field is nested too deeply (maximum 32 levels)." };
  }

  return {
    ok: true,
    action: {
      actionType: action_type.trim(),
      ...(typeof amount === "number" ? { amount } : {}),
      metadata,
    },
  };
}
