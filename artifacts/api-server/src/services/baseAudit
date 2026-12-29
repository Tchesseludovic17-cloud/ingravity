import { logger } from "../lib/logger";
import { findRule, getRulesVersion } from "../config/rules";
import {
  evaluateAction,
  type ActionEvaluation,
  type ActionInput,
} from "../domain/check-action";
import { BlockWindow } from "../domain/circuit-breaker";
import type { Principal } from "../middlewares/api-key";
import {
  computeHash,
  createApproval,
} from "../repositories/approval-repository";
import {
  AgentError,
  changeAgentStatus,
  getAgent,
  getKillSwitch,
} from "../repositories/agent-repository";
import { scrubData, scrubString, totalRedactions } from "../domain/scrubber";
import {
  type ActionAgent,
  type ActionAudit,
  recordActionWithId,
  setActionExplanation,
} from "../repositories/action-repository";
import { explainDecision, shouldAdvise } from "./advisor";

type UnknownActionDecision = "approved" | "pending_approval" | "blocked";

// INGRAVITY_UNKNOWN_ACTION_DECISION : que faire d'un type d'action sans règle.
// Par défaut « pending_approval » (refus par défaut : un humain tranche).
// « approved » doit être demandé explicitement. Une valeur invalide empêche le
// démarrage plutôt que d'ouvrir silencieusement le contrôle.
function readUnknownActionDecision(): UnknownActionDecision {
  const raw = process.env["INGRAVITY_UNKNOWN_ACTION_DECISION"]?.trim();
  if (!raw || raw === "pending_approval") return "pending_approval";
  if (raw === "blocked") return "blocked";
  if (raw === "approved") {
    logger.warn(
      "INGRAVITY_UNKNOWN_ACTION_DECISION=approved: actions without a rule are approved automatically.",
    );
    return "approved";
  }
  throw new Error(
    `INGRAVITY_UNKNOWN_ACTION_DECISION is invalid: "${raw}" (allowed: approved, pending_approval, blocked).`,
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
      `INGRAVITY_ADVISOR_WAIT_MS is invalid: "${raw}" (a number of milliseconds, 0 or more).`,
    );
  }
  return Math.min(value, 10_000);
}

const advisorWaitMs = readAdvisorWaitMs();

// Disjoncteur : INGRAVITY_BREAKER_THRESHOLD blocages décidés par les règles en
// INGRAVITY_BREAKER_WINDOW_SECONDS secondes suspendent l'agent (0 = désactivé).
function readNonNegativeInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} is invalid: "${raw}" (an integer, 0 or more).`);
  }
  return value;
}

const breakerThreshold = readNonNegativeInt("INGRAVITY_BREAKER_THRESHOLD", 5);
const breakerWindowSeconds = Math.max(1, readNonNegativeInt("INGRAVITY_BREAKER_WINDOW_SECONDS", 60));
const blockWindow = new BlockWindow(breakerThreshold, breakerWindowSeconds * 1000);

export interface EvaluationOutcome extends ActionEvaluation {
  /** Identifiant de l'action enregistrée (lien avec le journal). */
  actionId: number;
  /** Présent seulement quand une validation humaine est requise. */
  approval?: { id: string; status: "pending"; expiresAt: string };
  /** Règle appliquée (son type d'action) ; null si aucune règle ne correspondait. */
  ruleId: string | null;
  /** Version du jeu de règles en vigueur au moment de la décision. */
  rulesVersion: string;
}

function recordControlBlock(
  action: ActionInput,
  reason: string,
  agent: ActionAgent | undefined,
  audit: ActionAudit,
): EvaluationOutcome {
  const evaluation: ActionEvaluation = { decision: "blocked", reason, riskScore: 100 };
  const { id } = recordActionWithId(maskAction(action), evaluation, agent, audit);
  return {
    ...evaluation,
    actionId: id,
    ruleId: audit.ruleId,
    rulesVersion: audit.rulesVersion,
  };
}

function maskAction(action: ActionInput): ActionInput {
  const scrubbed = scrubData(action.metadata);
  return {
    ...action,
    metadata:
      totalRedactions(scrubbed.redactions) > 0
        ? { ...scrubbed.data, _ingravity_redacted: scrubbed.redactions }
        : scrubbed.data,
  };
}

/**
 * Runs the deterministic engine first, then the best-effort Advisor, and
 * persists the final response. The Advisor cannot alter the decision.
 */
export async function evaluateAndRecordAction(
  action: ActionInput,
  principal?: Principal,
): Promise<EvaluationOutcome> {
  const agent: ActionAgent | undefined =
    principal?.kind === "agent"
      ? { id: principal.agent.id, name: principal.agent.name }
      : undefined;

  // Éléments d'audit : version des règles et empreinte de la requête brute.
  const baseAudit: ActionAudit = {
    ruleId: null,
    rulesVersion: getRulesVersion(),
    payloadHash: computeHash(agent?.id ?? null, action),
  };

  // 1) Interrupteur global, 2) statut de l'agent : avant toute règle, en base
  //    à chaque appel (pas de cache), pour qu'un blocage soit immédiat.
  const killSwitch = getKillSwitch();
  if (killSwitch.active) {
    return recordControlBlock(
      action,
      `Global kill switch is active: all actions are blocked.${killSwitch.reason ? ` Reason: ${killSwitch.reason}` : ""}`,
      agent,
      baseAudit,
    );
  }
  if (agent) {
    const current = getAgent(agent.id);
    if (!current || current.status === "revoked") {
      return recordControlBlock(
        action,
        `Agent "${agent.name}" has been revoked: its credentials are no longer valid.`,
        agent,
        baseAudit,
      );
    }
    if (current.status === "suspended") {
      return recordControlBlock(
        action,
        `Agent "${agent.name}" is suspended: its actions are blocked until an administrator resumes it.${current.statusReason ? ` Reason: ${current.statusReason}` : ""}`,
        agent,
        baseAudit,
      );
    }
  }

  const rule = findRule(action.actionType);
  const evaluation: ActionEvaluation = rule
    ? evaluateAction(action, rule)
    : {
        decision: unknownActionDecision,
        reason: `No rule for the action type "${action.actionType}"; decision applied: ${unknownActionDecision}.`,
        riskScore:
          unknownActionDecision === "blocked"
            ? 100
            : unknownActionDecision === "approved"
              ? 0
              : 50,
      };
  // Les règles ont été évaluées sur les données brutes. Tout ce qui sort
  // d'ici (base de données, Advisor) est masqué : secrets, cartes, e-mails.
  const safeAction = maskAction(action);

  // Disjoncteur : trop de blocages décidés par les règles en peu de temps.
  let finalEvaluation = evaluation;
  if (agent && evaluation.decision === "blocked" && blockWindow.record(agent.id)) {
    try {
      changeAgentStatus(
        agent.id,
        "suspend",
        `Circuit breaker: ${breakerThreshold} blocked actions in ${breakerWindowSeconds}s`,
        "auto",
      );
      blockWindow.reset(agent.id);
      finalEvaluation = {
        ...evaluation,
        reason: `${evaluation.reason} Agent "${agent.name}" was suspended automatically after ${breakerThreshold} blocked actions in ${breakerWindowSeconds} seconds.`,
      };
    } catch (error) {
      // Déjà suspendu ou révoqué entre-temps : rien d'autre à faire.
      if (!(error instanceof AgentError)) throw error;
    }
  }

  // La décision est enregistrée et renvoyée sans attendre le modèle.
  const audit: ActionAudit = { ...baseAudit, ruleId: rule?.action_type ?? null };
  const { id } = recordActionWithId(safeAction, finalEvaluation, agent, audit);

  // Validation humaine : l'accord sera lié à l'empreinte de la requête exacte
  // (données brutes, identité de l'appelant) et expirera.
  let outcome: EvaluationOutcome = {
    ...finalEvaluation,
    actionId: id,
    ruleId: audit.ruleId,
    rulesVersion: audit.rulesVersion,
  };
  if (finalEvaluation.decision === "pending_approval") {
    const approval = createApproval(
      id,
      agent?.id ?? null,
      audit.payloadHash,
    );
    outcome = {
      ...outcome,
      approval: { id: approval.id, status: "pending", expiresAt: approval.expiresAt },
    };
  }

  if (!shouldAdvise(finalEvaluation.decision)) {
    return outcome;
  }

  const explained = explainDecision(safeAction, rule, finalEvaluation)
    .then((raw) => (raw ? scrubString(raw) : undefined))
    .then((text) => {
      if (text) setActionExplanation(id, text);
      return text;
    })
    .catch(() => undefined);

  if (advisorWaitMs <= 0) {
    return outcome;
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), advisorWaitMs);
  });
  const text = await Promise.race([explained, timeout]);
  if (timer) clearTimeout(timer);
  return text ? { ...outcome, explanation: text } : outcome;
}

