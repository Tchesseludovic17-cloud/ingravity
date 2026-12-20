import { Router, type IRouter, type Response } from "express";
import { requireAgentOrAdmin, type Principal } from "../middlewares/api-key";
import {
  consumeApproval,
  expireDueApprovals,
  getApproval,
  getApprovalEvents,
  type Approval,
  type ConsumeCaller,
  type ConsumeFailure,
} from "../repositories/approval-repository";
import { parseActionRequest } from "./action-request";

const router: IRouter = Router();

function callerOf(res: Response): ConsumeCaller {
  const principal = res.locals["principal"] as Principal | undefined;
  return principal?.kind === "agent"
    ? { kind: "agent", agentId: principal.agent.id }
    : { kind: "admin" };
}

function view(approval: Approval): Record<string, unknown> {
  return {
    id: approval.id,
    action_id: approval.actionId,
    status: approval.status,
    created_at: approval.createdAt,
    expires_at: approval.expiresAt,
    ...(approval.decidedBy ? { decided_by: approval.decidedBy } : {}),
    ...(approval.decidedAt ? { decided_at: approval.decidedAt } : {}),
    ...(approval.executionExpiresAt ? { execution_expires_at: approval.executionExpiresAt } : {}),
    ...(approval.consumedAt ? { consumed_at: approval.consumedAt } : {}),
    ...(approval.closedReason ? { closed_reason: approval.closedReason } : {}),
  };
}

const FAILURES: Record<ConsumeFailure, { status: number; message: string }> = {
  not_found: { status: 404, message: "Approval not found." },
  not_approved: { status: 409, message: "This request has not been approved yet." },
  denied: { status: 403, message: "This request was denied." },
  expired: { status: 410, message: "This approval has expired. Submit a new request." },
  already_consumed: { status: 409, message: "This approval was already used. Approvals are single-use." },
  invalidated: { status: 409, message: "This approval was invalidated. Submit a new request." },
  payload_mismatch: {
    status: 409,
    message: "The request differs from the one that was approved. The approval is now invalidated.",
  },
};

router.get("/approvals/:id", requireAgentOrAdmin, (req, res): void => {
  expireDueApprovals();
  const approval = getApproval(String(req.params["id"]));
  const caller = callerOf(res);
  if (!approval || (caller.kind === "agent" && approval.agentId !== caller.agentId)) {
    res.status(404).json({ error: "not_found", message: FAILURES.not_found.message });
    return;
  }
  res.json({
    approval: view(approval),
    ...(caller.kind === "admin" ? { events: getApprovalEvents(approval.id) } : {}),
  });
});

// Présenter la requête exacte juste avant de l'exécuter : l'accord n'est valable
// qu'une fois, avant son expiration, et seulement si la requête est identique.
router.post("/approvals/:id/consume", requireAgentOrAdmin, (req, res): void => {
  const parsed = parseActionRequest(req.body);
  if (!parsed.ok) {
    res.status(400).json({ valid: false, error: "invalid_request", message: parsed.error });
    return;
  }

  const result = consumeApproval(String(req.params["id"]), parsed.action, callerOf(res));
  if (!result.ok) {
    const failure = FAILURES[result.code];
    res.status(failure.status).json({ valid: false, error: result.code, message: failure.message });
    return;
  }
  res.json({ valid: true, approval: view(result.approval) });
});

export default router;
