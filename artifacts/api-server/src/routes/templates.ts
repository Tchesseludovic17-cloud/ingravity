import { Router, type Request, type Response } from "express";
import { ruleTemplates } from "../config/templates";
import { activateRuleTemplate } from "../services/rule-management";
import { requireApiKey } from "../middlewares/api-key";

const router = Router();

router.get("/templates", (_req: Request, res: Response): void => {
  res.json({ templates: ruleTemplates });
});

router.post(
  "/templates/:id/activate",
  requireApiKey,
  (req: Request, res: Response): void => {
    const templateId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    if (!templateId) {
      res.status(404).json({ error: "Rule template not found." });
      return;
    }

    let template: ReturnType<typeof activateRuleTemplate>;
    try {
      template = activateRuleTemplate(templateId);
    } catch {
      res.status(500).json({
        error: "Could not save the template rules.",
      });
      return;
    }

    if (!template) {
      res.status(404).json({ error: "Rule template not found." });
      return;
    }

    res.json({
      message: `The template "${template.name}" is now active.`,
      template_id: template.id,
      rules: template.rules,
    });
  },
);

export default router;
