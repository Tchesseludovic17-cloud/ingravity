import { createHash, randomBytes } from "node:crypto";
import { database, inTransaction, withBusyRetry } from "./action-repository";

export type AgentStatus = "active" | "suspended" | "revoked";
export type AgentAction = "suspend" | "resume" | "revoke";

export interface Agent {
  id: string;
  name: string;
  status: AgentStatus;
  createdAt: string;
  statusChangedAt: string;
  statusReason?: string;
}

export interface AgentEvent {
  id: number;
  agentName?: string;
  event: string;
  detail?: string;
  createdAt: string;
}

export interface KillSwitchState {
  active: boolean;
  reason?: string;
  changedAt?: string;
}

export const AGENT_TOKEN_PREFIX = "ig_agent_";
export const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,62}$/u;

export class AgentError extends Error {
  constructor(
    readonly code: "invalid_name" | "name_taken" | "not_found" | "invalid_transition",
    message: string,
  ) {
    super(message);
  }
}

database.exec(`
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'revoked')),
    status_reason TEXT,
    created_at TEXT NOT NULL,
    status_changed_at TEXT NOT NULL
  )
`);
database.exec(`
  CREATE TABLE IF NOT EXISTS agent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_name TEXT,
    event TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
  )
`);
database.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`);

const insertAgent = database.prepare(
  "INSERT INTO agents (id, name, token_hash, status, created_at, status_changed_at) VALUES (?, ?, ?, 'active', ?, ?)",
);
const selectByHash = database.prepare("SELECT * FROM agents WHERE token_hash = ?");
const selectById = database.prepare("SELECT * FROM agents WHERE id = ?");
const selectByName = database.prepare("SELECT id FROM agents WHERE name = ?");
const selectAll = database.prepare("SELECT * FROM agents ORDER BY created_at DESC, id DESC");
const updateStatus = database.prepare(
  "UPDATE agents SET status = ?, status_reason = ?, status_changed_at = ? WHERE id = ?",
);
const insertEvent = database.prepare(
  "INSERT INTO agent_events (agent_name, event, detail, created_at) VALUES (?, ?, ?, ?)",
);
const selectEvents = database.prepare("SELECT * FROM agent_events ORDER BY id DESC LIMIT ?");
const selectSetting = database.prepare("SELECT value FROM settings WHERE key = ?");
const upsertSetting = database.prepare(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
);

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function rowToAgent(row: Record<string, unknown>): Agent {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    status: row["status"] as AgentStatus,
    createdAt: String(row["created_at"]),
    statusChangedAt: String(row["status_changed_at"]),
    ...(typeof row["status_reason"] === "string" ? { statusReason: String(row["status_reason"]) } : {}),
  };
}

function logEvent(event: string, agentName?: string, detail?: string): void {
  insertEvent.run(agentName ?? null, event, detail ?? null, new Date().toISOString());
}

/** Creates an agent. The token is returned once; only its hash is stored. */
export function createAgent(name: string): { agent: Agent; token: string } {
  const trimmed = name.trim();
  if (!AGENT_NAME_PATTERN.test(trimmed)) {
    throw new AgentError(
      "invalid_name",
      "Agent name must be 1-63 characters: letters, digits, spaces, dots, dashes or underscores.",
    );
  }
  const token = `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const id = `agt_${randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();

  return withBusyRetry(() =>
    inTransaction(() => {
      if (selectByName.get(trimmed)) {
        throw new AgentError("name_taken", `An agent named "${trimmed}" already exists.`);
      }
      insertAgent.run(id, trimmed, hashToken(token), now, now);
      logEvent("created", trimmed);
      return { agent: rowToAgent(selectById.get(id) as Record<string, unknown>), token };
    }),
  );
}

export function findAgentByToken(token: string): Agent | undefined {
  if (!token.startsWith(AGENT_TOKEN_PREFIX)) return undefined;
  const row = selectByHash.get(hashToken(token)) as Record<string, unknown> | undefined;
  return row ? rowToAgent(row) : undefined;
}

export function getAgent(id: string): Agent | undefined {
  const row = selectById.get(id) as Record<string, unknown> | undefined;
  return row ? rowToAgent(row) : undefined;
}

export function listAgents(): Agent[] {
  return (selectAll.all() as Array<Record<string, unknown>>).map(rowToAgent);
}

const ALLOWED: Record<AgentAction, AgentStatus[]> = {
  suspend: ["active"],
  resume: ["suspended"],
  revoke: ["active", "suspended"],
};
const TARGET: Record<AgentAction, AgentStatus> = {
  suspend: "suspended",
  resume: "active",
  revoke: "revoked",
};
const EVENT_NAME: Record<AgentAction, string> = {
  suspend: "suspended",
  resume: "resumed",
  revoke: "revoked",
};

/** Applies a status change. A revoked agent can never be reactivated. */
export function changeAgentStatus(
  id: string,
  action: AgentAction,
  reason?: string,
  source: "admin" | "auto" = "admin",
): Agent {
  return withBusyRetry(() =>
    inTransaction(() => {
      const current = getAgent(id);
      if (!current) throw new AgentError("not_found", "Agent not found.");
      if (!ALLOWED[action].includes(current.status)) {
        throw new AgentError("invalid_transition", `Cannot ${action} an agent that is ${current.status}.`);
      }
      updateStatus.run(TARGET[action], reason?.slice(0, 200) ?? null, new Date().toISOString(), id);
      logEvent(source === "auto" ? "auto_suspended" : EVENT_NAME[action], current.name, reason);
      return getAgent(id)!;
    }),
  );
}

export function listAgentEvents(limit = 15): AgentEvent[] {
  return (selectEvents.all(limit) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row["id"]),
    ...(typeof row["agent_name"] === "string" ? { agentName: String(row["agent_name"]) } : {}),
    event: String(row["event"]),
    ...(typeof row["detail"] === "string" ? { detail: String(row["detail"]) } : {}),
    createdAt: String(row["created_at"]),
  }));
}

export function getKillSwitch(): KillSwitchState {
  const row = selectSetting.get("kill_switch") as { value: string } | undefined;
  if (!row) return { active: false };
  try {
    const parsed = JSON.parse(row.value) as KillSwitchState;
    return { active: parsed.active === true, ...(parsed.reason ? { reason: parsed.reason } : {}), ...(parsed.changedAt ? { changedAt: parsed.changedAt } : {}) };
  } catch {
    // A corrupted setting must fail closed, not open.
    return { active: true, reason: "Kill switch state could not be read." };
  }
}

export function setKillSwitch(active: boolean, reason?: string): KillSwitchState {
  const state: KillSwitchState = {
    active,
    ...(reason ? { reason: reason.slice(0, 200) } : {}),
    changedAt: new Date().toISOString(),
  };
  withBusyRetry(() =>
    inTransaction(() => {
      upsertSetting.run("kill_switch", JSON.stringify(state));
      logEvent(active ? "kill_switch_on" : "kill_switch_off", undefined, state.reason);
    }),
  );
  return state;
}
