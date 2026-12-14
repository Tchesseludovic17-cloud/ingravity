import { Router, type IRouter, type Response } from "express";
import { requireApiKey } from "../middlewares/api-key";
import {
  AgentError,
  changeAgentStatus,
  createAgent,
  getAgent,
  getKillSwitch,
  listAgentEvents,
  listAgents,
  setKillSwitch,
  type AgentAction,
} from "../repositories/agent-repository";
import { renderAgentsPage } from "../views/agents-page";

const ACTIONS: AgentAction[] = ["suspend", "resume", "revoke"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(body: unknown, key: string): string | undefined {
  return isRecord(body) && typeof body[key] === "string" ? (body[key] as string) : undefined;
}

function statusFor(error: AgentError): number {
  if (error.code === "not_found") return 404;
  if (error.code === "name_taken" || error.code === "invalid_transition") return 409;
  return 400;
}

function sendPage(
  res: Response,
  status: number,
  extra: { notice?: string; newToken?: { name: string; token: string } } = {},
): void {
  res
    .status(status)
    .set("Cache-Control", "no-store")
    .type("html")
    .send(
      renderAgentsPage({
        agents: listAgents(),
        events: listAgentEvents(15),
        killSwitch: getKillSwitch(),
        ...extra,
      }),
    );
}

// ---- Pages du dashboard (session ou clé maître) -----------------------------
export const agentsPageRouter: IRouter = Router();

agentsPageRouter.get("/agents", requireApiKey, (_req, res): void => sendPage(res, 200));

agentsPageRouter.post("/agents", requireApiKey, (req, res): void => {
  try {
    const { agent, token } = createAgent(str(req.body, "name") ?? "");
    sendPage(res, 201, { newToken: { name: agent.name, token } });
  } catch (error) {
    if (error instanceof AgentError) return sendPage(res, statusFor(error), { notice: error.message });
    throw error;
  }
});

agentsPageRouter.post("/agents/:id/:action", requireApiKey, (req, res): void => {
  const action = req.params["action"] as AgentAction;
  if (!ACTIONS.includes(action)) return sendPage(res, 404, { notice: "Unknown action." });
  try {
    changeAgentStatus(String(req.params["id"]), action, `${action} from the dashboard`);
    res.redirect(303, "/agents");
  } catch (error) {
    if (error instanceof AgentError) return sendPage(res, statusFor(error), { notice: error.message });
    throw error;
  }
});

agentsPageRouter.post("/kill-switch", requireApiKey, (req, res): void => {
  setKillSwitch(str(req.body, "active") === "on", str(req.body, "reason")?.trim() || undefined);
  res.redirect(303, "/agents");
});

// ---- API JSON (clé maître uniquement) ---------------------------------------
export const agentsApiRouter: IRouter = Router();

agentsApiRouter.get("/agents", requireApiKey, (_req, res): void => {
  res.json({ agents: listAgents() });
});

agentsApiRouter.post("/agents", requireApiKey, (req, res): void => {
  try {
    const { agent, token } = createAgent(str(req.body, "name") ?? "");
    res.status(201).set("Cache-Control", "no-store").json({
      agent,
      token,
      note: "Store this token now: it is shown only once.",
    });
  } catch (error) {
    if (error instanceof AgentError) {
      res.status(statusFor(error)).json({ error: error.code, message: error.message });
      return;
    }
    throw error;
  }
});

agentsApiRouter.post("/agents/:id/:action", requireApiKey, (req, res): void => {
  const action = req.params["action"] as AgentAction;
  if (!ACTIONS.includes(action)) {
    res.status(404).json({ error: "unknown_action", message: "Use suspend, resume or revoke." });
    return;
  }
  try {
    const agent = changeAgentStatus(String(req.params["id"]), action, str(req.body, "reason"));
    res.json({ agent });
  } catch (error) {
    if (error instanceof AgentError) {
      res.status(statusFor(error)).json({ error: error.code, message: error.message });
      return;
    }
    throw error;
  }
});

agentsApiRouter.get("/agents/:id", requireApiKey, (req, res): void => {
  const agent = getAgent(String(req.params["id"]));
  if (!agent) {
    res.status(404).json({ error: "not_found", message: "Agent not found." });
    return;
  }
  res.json({ agent });
});

agentsApiRouter.get("/kill-switch", requireApiKey, (_req, res): void => {
  res.json(getKillSwitch());
});

agentsApiRouter.post("/kill-switch", requireApiKey, (req, res): void => {
  const body: unknown = req.body;
  if (!isRecord(body) || typeof body["active"] !== "boolean") {
    res.status(400).json({ error: "invalid_body", message: "Send {\"active\": true|false, \"reason\": \"...\"}." });
    return;
  }
  res.json(setKillSwitch(body["active"], str(body, "reason")));
});
