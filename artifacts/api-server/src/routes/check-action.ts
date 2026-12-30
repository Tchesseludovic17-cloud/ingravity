import { Router, type Request, type Response } from "express";
import { requireAgentOrAdmin, type Principal } from "../middlewares/api-key";
import {
  evaluateAndRecordAction,
  type EvaluationOutcome,
} from "../services/action-evaluation";
import { parseActionRequest } from "./action-request";

export function toResponseBody(outcome: EvaluationOutcome): Record<string, unknown> {
  return {
    decision: outcome.decision,
    reason: outcome.reason,
    risk_score: outcome.riskScore,
    action_id: outcome.actionId,
    rule_id: outcome.ruleId,
    rules_version: outcome.rulesVersion,
    ...(outcome.approval
      ? {
          approval: {
            id: outcome.approval.id,
            status: outcome.approval.status,
            expires_at: outcome.approval.expiresAt,
          },
        }
      : {}),
    ...(outcome.explanation ? { explanation: outcome.explanation } : {}),
  };
}

export async function checkActionHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const parsed = parseActionRequest(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  const outcome = await evaluateAndRecordAction(
    parsed.action,
    res.locals["principal"] as Principal | undefined,
  );
  res.json(toResponseBody(outcome));
}

const router = Router();
router.post("/check-action", requireAgentOrAdmin, checkActionHandler);

export default router;
