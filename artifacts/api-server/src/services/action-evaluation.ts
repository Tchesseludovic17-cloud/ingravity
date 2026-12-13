import { findRule } from "../config/rules";
import {
  evaluateAction,
  type ActionEvaluation,
  type ActionInput,
} from "../domain/check-action";
import { recordAction } from "../repositories/action-repository";
import { explainDecision } from "./advisor";

type UnknownActionDecision = "approved" | "pending_approval" | "blocked";

// INGRAVITY_UNKNOWN_ACTION_DECISION : que faire d'un type d'action sans règle.
// Par défaut « approved » (comportement historique). Une valeur invalide
// empêche le démarrage plutôt que d'ouvrir silencieusement le contrôle.
function readUnknownActionDecision(): UnknownActionDecision {
  const raw = process.env["INGRAVITY_UNKNOWN_ACTION_DECISION"]?.trim();
  if (!raw || raw === "approved") return "approved";
  if (raw === "pending_approval" || raw === "blocked") return raw;
  throw new Error(
    `INGRAVITY_UNKNOWN_ACTION_DECISION invalide : « ${raw} » (valeurs : approved, pending_approval, blocked).`,
  );
}

const unknownActionDecision = readUnknownActionDecision();

/**
 * Runs the deterministic engine first, then the best-effort Advisor, and
 * persists the final response. The Advisor cannot alter the decision.
 */
export async function evaluateAndRecordAction(
  action: ActionInput,
): Promise<ActionEvaluation> {
  const rule = findRule(action.actionType);
  const evaluation: ActionEvaluation =
    !rule && unknownActionDecision !== "approved"
      ? {
          decision: unknownActionDecision,
          reason: `Aucune règle pour le type d’action « ${action.actionType} » ; décision appliquée : ${unknownActionDecision}.`,
          riskScore: unknownActionDecision === "blocked" ? 100 : 50,
        }
      : evaluateAction(action, rule);
  const explanation = await explainDecision(action, rule, evaluation);
  const finalEvaluation = explanation
    ? { ...evaluation, explanation }
    : evaluation;

  recordAction(action, finalEvaluation);
  return finalEvaluation;
}
