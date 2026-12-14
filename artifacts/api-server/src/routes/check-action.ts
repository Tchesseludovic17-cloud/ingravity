import { Router, type Request, type Response } from "express";
import type { ActionInput } from "../domain/check-action";
import { requireAgentOrAdmin, type Principal } from "../middlewares/api-key";
import { evaluateAndRecordAction } from "../services/action-evaluation";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function respondWithValidationError(res: Response, reason: string): void {
  res.status(400).json({ error: reason });
}

export async function checkActionHandler(
  req: Request,
  res: Response,
): Promise<void> {
  if (!isRecord(req.body)) {
    respondWithValidationError(res, "Le corps de la requête doit être un objet JSON.");
    return;
  }

  const { action_type, amount, metadata } = req.body;
  if (typeof action_type !== "string" || action_type.trim().length === 0) {
    respondWithValidationError(
      res,
      "Le champ action_type doit être une chaîne de caractères non vide.",
    );
    return;
  }

  if (
    amount !== undefined &&
    (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)
  ) {
    respondWithValidationError(
      res,
      "Le champ amount doit être un nombre positif ou nul lorsqu’il est fourni.",
    );
    return;
  }

  if (!isRecord(metadata)) {
    respondWithValidationError(
      res,
      "Le champ metadata doit être un objet JSON.",
    );
    return;
  }

  const action: ActionInput = {
    actionType: action_type.trim(),
    ...(typeof amount === "number" ? { amount } : {}),
    metadata,
  };
  const finalEvaluation = await evaluateAndRecordAction(
    action,
    res.locals["principal"] as Principal | undefined,
  );

  res.json({
    decision: finalEvaluation.decision,
    reason: finalEvaluation.reason,
    risk_score: finalEvaluation.riskScore,
    ...(finalEvaluation.explanation
      ? { explanation: finalEvaluation.explanation }
      : {}),
  });
}

const router = Router();
router.post("/check-action", requireAgentOrAdmin, checkActionHandler);

export default router;
