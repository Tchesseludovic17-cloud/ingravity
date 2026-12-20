import type { ActionInput } from "../domain/check-action";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

  return {
    ok: true,
    action: {
      actionType: action_type.trim(),
      ...(typeof amount === "number" ? { amount } : {}),
      metadata,
    },
  };
}
