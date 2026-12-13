import { findRule } from "../config/rules";
import {
  evaluateAction,
  type ActionEvaluation,
  type ActionInput,
} from "../domain/check-action";
import { scrubData, scrubString, totalRedactions } from "../domain/scrubber";
import {
  recordActionWithId,
  setActionExplanation,
} from "../repositories/action-repository";
import { explainDecision, shouldAdvise } from "./advisor";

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

// INGRAVITY_ADVISOR_WAIT_MS : combien de temps la réponse de l'API peut attendre
// l'explication de l'Advisor. Par défaut 0 : la décision est renvoyée tout de
// suite, et l'explication est ajoutée au tableau de bord dès qu'elle est prête.
function readAdvisorWaitMs(): number {
  const raw = process.env["INGRAVITY_ADVISOR_WAIT_MS"]?.trim();
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `INGRAVITY_ADVISOR_WAIT_MS invalide : « ${raw} » (nombre de millisecondes, 0 ou plus).`,
    );
  }
  return Math.min(value, 10_000);
}

const advisorWaitMs = readAdvisorWaitMs();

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
  // Les règles ont été évaluées sur les données brutes. Tout ce qui sort
  // d'ici (base de données, Advisor) est masqué : secrets, cartes, e-mails.
  const scrubbed = scrubData(action.metadata);
  const safeAction: ActionInput = {
    ...action,
    metadata:
      totalRedactions(scrubbed.redactions) > 0
        ? { ...scrubbed.data, _ingravity_redacted: scrubbed.redactions }
        : scrubbed.data,
  };

  // La décision est enregistrée et renvoyée sans attendre le modèle.
  const { id } = recordActionWithId(safeAction, evaluation);
  if (!shouldAdvise(evaluation.decision)) {
    return evaluation;
  }

  const explained = explainDecision(safeAction, rule, evaluation)
    .then((raw) => (raw ? scrubString(raw) : undefined))
    .then((text) => {
      if (text) setActionExplanation(id, text);
      return text;
    })
    .catch(() => undefined);

  if (advisorWaitMs <= 0) {
    return evaluation;
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), advisorWaitMs);
  });
  const text = await Promise.race([explained, timeout]);
  if (timer) clearTimeout(timer);
  return text ? { ...evaluation, explanation: text } : evaluation;
}
