import { Router, type IRouter } from "express";
import { getRulesVersion } from "../config/rules";
import { requireApiKey } from "../middlewares/api-key";
import {
  getRulesSnapshot,
  listRulesChanges,
} from "../repositories/rule-history-repository";

const router: IRouter = Router();

// Historique des jeux de règles : qui a changé quoi, et quand (clé maître ou session).
router.get("/rules/versions", requireApiKey, (_req, res): void => {
  const current = getRulesVersion();
  res.json({
    current,
    changes: listRulesChanges(current).map((change) => ({
      version: change.version,
      source: change.source,
      ...(change.changedBy ? { changed_by: change.changedBy } : {}),
      created_at: change.createdAt,
      rule_count: change.ruleCount,
      current: change.current,
    })),
  });
});

router.get("/rules/versions/:version", requireApiKey, (req, res): void => {
  const version = String(req.params["version"]);
  const rules = /^[0-9a-f]{12}$/u.test(version) ? getRulesSnapshot(version) : undefined;
  if (!rules) {
    res.status(404).json({ error: "not_found", message: "Unknown rules version." });
    return;
  }
  res.json({ version, rules });
});

export default router;
