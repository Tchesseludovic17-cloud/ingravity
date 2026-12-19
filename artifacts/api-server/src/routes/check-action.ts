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
    respondWithValidationError(res, "The request body must be a JSON object.");
    return;
  }

  const { action_type, amount, metadata } = req.body;
  if (typeof action_type !== "string" || action_type.trim().length === 0) {
    respondWithValidationError(
      res,
      "The action_type field must be a non-empty string.",
    );
    return;
  }

  if (
    amount !== undefined &&
    (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)
  ) {
    respondWithValidationError(
      res,
      "The amount field must be zero or a positive number when provided.",
    );
    return;
  }

  if (!isRecord(metadata)) {
    respondWithValidationError(
      res,
      "The metadata field must be a JSON object.",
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
