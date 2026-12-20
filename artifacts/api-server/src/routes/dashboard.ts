import { Router, type IRouter } from "express";
import {
  getAction,
  listActions,
  type ManualActionDecision,
} from "../repositories/action-repository";
import {
  decideManually,
  expireDueApprovals,
} from "../repositories/approval-repository";
import { getActiveRules } from "../config/rules";
import { ruleTemplates } from "../config/templates";
import {
  activateRuleTemplate,
  addOrReplaceAmountRule,
  applyDurableRuleProposal,
  proposeDurableRuleChange,
} from "../services/rule-management";
import { renderActionsPage } from "../views/actions-page";
import { renderApprovalChoicePage, renderDurableProposalPage } from "../views/approval-page";
import { renderRulesPage } from "../views/rules-page";
import { requireApiKey } from "../middlewares/api-key";
import { askAdvisor } from "../services/advisor";

const router: IRouter = Router();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

router.get("/", (_req, res): void => {
  expireDueApprovals();
  res
    .status(200)
    .set("Cache-Control", "no-store")
    .type("html")
    .send(renderActionsPage(listActions()));
});

router.post("/advisor/chat", requireApiKey, async (req, res): Promise<void> => {
  const body: unknown = req.body;
  const question =
    isRecord(body) && typeof body["question"] === "string"
      ? body["question"].trim()
      : "";

  if (question.length === 0 || question.length > 1_000) {
    res.status(400).type("text").send("The Advisor question must be between 1 and 1000 characters.");
    return;
  }

  const answer = await askAdvisor(question, listActions(), getActiveRules());
  res
    .status(200)
    .set("Cache-Control", "no-store")
    .type("html")
    .send(renderActionsPage(listActions(), { question, answer }));
});

router.get("/rules", (req, res): void => {
  const notice = req.query["notice"];
  const message =
    notice === "rule-saved"
      ? "The rule has been saved."
      : notice === "template-activated"
        ? "The template has been activated and replaces the previous rules."
        : undefined;

  res
    .status(200)
    .set("Cache-Control", "no-store")
    .type("html")
    .send(renderRulesPage(getActiveRules(), ruleTemplates, message));
});

router.post("/rules", requireApiKey, (req, res): void => {
  const body: unknown = req.body;
  const actionType =
    isRecord(body) && typeof body["action_type"] === "string"
      ? body["action_type"].trim()
      : "";
  const rawAmount = isRecord(body) ? body["max_amount"] : undefined;
  const amount =
    typeof rawAmount === "string" && rawAmount.trim().length > 0
      ? Number(rawAmount)
      : typeof rawAmount === "number"
        ? rawAmount
        : Number.NaN;
  const actionIfExceeded = isRecord(body)
    ? body["action_if_exceeded"]
    : undefined;

  if (
    actionType.length === 0 ||
    actionType.length > 100 ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    (actionIfExceeded !== "blocked" &&
      actionIfExceeded !== "pending_approval")
  ) {
    res.status(400).type("text").send("Invalid action type, threshold or decision.");
    return;
  }

  try {
    addOrReplaceAmountRule({ actionType, maxAmount: amount, actionIfExceeded });
  } catch (error) {
    res
      .status(400)
      .type("text")
      .send(error instanceof Error ? error.message : "Could not save this rule.");
    return;
  }

  res.redirect(303, "/rules?notice=rule-saved");
});

router.post("/rules/templates/:id/activate", requireApiKey, (req, res): void => {
  const templateId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  if (!templateId) {
    res.status(404).type("text").send("Rule template not found.");
    return;
  }

  try {
    const template = activateRuleTemplate(templateId);
    if (!template) {
      res.status(404).type("text").send("Rule template not found.");
      return;
    }
  } catch {
    res.status(500).type("text").send("Could not save the template rules.");
    return;
  }

  res.redirect(303, "/rules?notice=template-activated");
});

router.post("/actions/:id/decision", requireApiKey, (req, res): void => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = Number(rawId);
  if (!rawId || !Number.isSafeInteger(id) || id <= 0) {
    res.status(400).type("text").send("Invalid action id.");
    return;
  }

  const body: unknown = req.body;
  const requestedDecision = isRecord(body) ? body["decision"] : undefined;
  if (requestedDecision !== "approved" && requestedDecision !== "blocked") {
    res.status(400).type("text").send("Invalid manual decision.");
    return;
  }

  expireDueApprovals();
  const action = getAction(id);
  if (!action || action.decision !== "pending_approval") {
    res.status(409).type("text").send("This action does not exist or has already been decided.");
    return;
  }

  const approvalScope = isRecord(body) ? body["approval_scope"] : undefined;
  if (requestedDecision === "approved" && approvalScope === undefined) {
    res
      .status(200)
      .type("html")
      .send(renderApprovalChoicePage(action, proposeDurableRuleChange(action)));
    return;
  }

  if (requestedDecision === "approved" && approvalScope === "durable") {
    const proposal = proposeDurableRuleChange(action);
    if (!proposal) {
      res.status(400).type("text").send("No durable proposal is possible for this action.");
      return;
    }

    const confirmed = isRecord(body) && body["confirm_rule_change"] === "yes";
    if (!confirmed) {
      res.status(200).type("html").send(renderDurableProposalPage(action, proposal));
      return;
    }

    try {
      applyDurableRuleProposal(proposal);
    } catch (error) {
      res.status(409).type("text").send(error instanceof Error ? error.message : "The rule was not changed.");
      return;
    }
  }

  const decision: ManualActionDecision = requestedDecision;
  const updated = decideManually(id, decision, "admin (dashboard)").ok;
  if (!updated) {
    res.status(409).type("text").send("This action does not exist or has already been decided.");
    return;
  }

  res.redirect(303, approvalScope === "durable" ? "/rules?notice=rule-saved" : "/");
});

export default router;
