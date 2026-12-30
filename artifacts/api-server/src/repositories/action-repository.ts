import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getArtifactDirectory } from "../lib/paths";
import type {
  ActionEvaluation,
  ActionInput,
  Decision,
} from "../domain/check-action";

export interface StoredAction extends ActionInput, ActionEvaluation {
  id?: number;
  createdAt: string;
}

export interface ActionListItem {
  id: number;
  actionType: string;
  amount?: number;
  decision: Decision;
  riskScore: number;
  explanation?: string;
  createdAt: string;
  agentName?: string;
  ruleId?: string;
  rulesVersion?: string;
}

export type ManualActionDecision = Extract<Decision, "approved" | "blocked">;

const configuredDatabasePath = process.env["INGRAVITY_DATABASE_PATH"];
const databasePath = configuredDatabasePath
  ? path.resolve(process.cwd(), configuredDatabasePath)
  : path.join(getArtifactDirectory(), "data", "ingravity.sqlite");

mkdirSync(path.dirname(databasePath), { recursive: true });

export const database = new DatabaseSync(databasePath);
// Keep schema setup as separate statements: node:sqlite can report the result
// of journal_mode as a row, which made multi-statement initialization brittle
// across Node versions.
database.exec("PRAGMA busy_timeout = 5000");
database.exec("PRAGMA journal_mode = WAL");
database.exec("PRAGMA synchronous = NORMAL");
database.exec(`
  CREATE TABLE IF NOT EXISTS actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action_type TEXT NOT NULL,
    amount REAL,
    metadata_json TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    risk_score INTEGER NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
    created_at TEXT NOT NULL
  )
`);

const columns = database
  .prepare("PRAGMA table_info(actions)")
  .all()
  .map((row) => String(row["name"]));
if (!columns.includes("explanation")) {
  database.exec("ALTER TABLE actions ADD COLUMN explanation TEXT");
}
if (!columns.includes("agent_id")) {
  database.exec("ALTER TABLE actions ADD COLUMN agent_id TEXT");
}
if (!columns.includes("agent_name")) {
  database.exec("ALTER TABLE actions ADD COLUMN agent_name TEXT");
}
if (!columns.includes("rule_id")) {
  database.exec("ALTER TABLE actions ADD COLUMN rule_id TEXT");
}
if (!columns.includes("rules_version")) {
  database.exec("ALTER TABLE actions ADD COLUMN rules_version TEXT");
}
if (!columns.includes("payload_hash")) {
  database.exec("ALTER TABLE actions ADD COLUMN payload_hash TEXT");
}

const insertAction = database.prepare(`
  INSERT INTO actions (
    action_type,
    amount,
    metadata_json,
    decision,
    reason,
    risk_score,
    explanation,
    created_at,
    agent_id,
    agent_name,
    rule_id,
    rules_version,
    payload_hash
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const listActionsStatement = database.prepare(`
  SELECT id, action_type, amount, decision, risk_score, explanation, created_at, agent_name, rule_id, rules_version
  FROM actions
  ORDER BY created_at DESC, id DESC
`);

const updatePendingActionStatement = database.prepare(`
  UPDATE actions
  SET decision = ?
  WHERE id = ? AND decision = 'pending_approval'
`);

const updateExplanationStatement = database.prepare(`
  UPDATE actions
  SET explanation = ?
  WHERE id = ? AND explanation IS NULL
`);

const getActionStatement = database.prepare(`
  SELECT id, action_type, amount, metadata_json, decision, reason, risk_score, explanation, created_at
  FROM actions
  WHERE id = ?
`);

function isBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = "code" in error ? String(error.code) : "";
  return (
    code === "ERR_SQLITE_BUSY" ||
    code === "ERR_SQLITE_LOCKED" ||
    /database is locked|database table is locked/iu.test(error.message)
  );
}

export function withBusyRetry<T>(operation: () => T): T {
  let delayMs = 25;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (!isBusyError(error) || attempt === 4) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      delayMs *= 2;
    }
  }
  throw new Error("SQLite operation failed after retries.");
}

let transactionDepth = 0;

// Réentrant : un appel imbriqué rejoint la transaction en cours, et c'est la
// transaction extérieure qui valide ou annule l'ensemble.
export function inTransaction<T>(operation: () => T): T {
  if (transactionDepth > 0) {
    return operation();
  }
  database.exec("BEGIN IMMEDIATE");
  transactionDepth += 1;
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original SQLite error.
    }
    throw error;
  } finally {
    transactionDepth -= 1;
  }
}

/** Éléments d'audit conservés pour chaque action évaluée. */
export interface ActionAudit {
  /** Type d'action de la règle appliquée ; null si aucune règle ne correspondait. */
  ruleId: string | null;
  /** Version courte du jeu de règles en vigueur au moment de la décision. */
  rulesVersion: string;
  /** Empreinte (HMAC) de la requête brute ; la requête elle-même n'est pas conservée. */
  payloadHash: string;
}

export interface ActionAgent {
  id: string;
  name: string;
}

export function recordActionWithId(
  action: ActionInput,
  evaluation: ActionEvaluation,
  agent?: ActionAgent,
  audit?: ActionAudit,
): { id: number; stored: StoredAction } {
  const createdAt = new Date().toISOString();
  const id = withBusyRetry(() =>
    inTransaction(() => {
      const result = insertAction.run(
        action.actionType,
        action.amount ?? null,
        JSON.stringify(action.metadata),
        evaluation.decision,
        evaluation.reason,
        evaluation.riskScore,
        evaluation.explanation ?? null,
        createdAt,
        agent?.id ?? null,
        agent?.name ?? null,
        audit?.ruleId ?? null,
        audit?.rulesVersion ?? null,
        audit?.payloadHash ?? null,
      );
      return Number(result.lastInsertRowid);
    }),
  );

  return { id, stored: { ...action, ...evaluation, createdAt } };
}

export function recordAction(
  action: ActionInput,
  evaluation: ActionEvaluation,
): StoredAction {
  return recordActionWithId(action, evaluation).stored;
}

/** Ajoute l'explication de l'Advisor après coup, sans jamais écraser un texte existant. */
export function setActionExplanation(id: number, explanation: string): void {
  withBusyRetry(() =>
    inTransaction(() => {
      updateExplanationStatement.run(explanation, id);
    }),
  );
}

export function listActions(): ActionListItem[] {
  return listActionsStatement.all().map((row) => {
    const amount = row["amount"];

    return {
      id: Number(row["id"]),
      actionType: String(row["action_type"]),
      ...(amount === null ? {} : { amount: Number(amount) }),
      decision: row["decision"] as Decision,
      riskScore: Number(row["risk_score"]),
      ...(typeof row["explanation"] === "string"
        ? { explanation: String(row["explanation"]) }
        : {}),
      createdAt: String(row["created_at"]),
      ...(typeof row["agent_name"] === "string"
        ? { agentName: String(row["agent_name"]) }
        : {}),
      ...(typeof row["rule_id"] === "string"
        ? { ruleId: String(row["rule_id"]) }
        : {}),
      ...(typeof row["rules_version"] === "string"
        ? { rulesVersion: String(row["rules_version"]) }
        : {}),
    };
  });
}

export function getAction(id: number): (StoredAction & { id: number }) | undefined {
  const row = getActionStatement.get(id) as Record<string, unknown> | undefined;
  if (!row) {
    return undefined;
  }

  const amount = row["amount"];
  return {
    id,
    actionType: String(row["action_type"]),
    ...(amount === null ? {} : { amount: Number(amount) }),
    metadata: JSON.parse(String(row["metadata_json"])) as Record<string, unknown>,
    decision: row["decision"] as Decision,
    reason: String(row["reason"]),
    riskScore: Number(row["risk_score"]),
    ...(typeof row["explanation"] === "string"
      ? { explanation: String(row["explanation"]) }
      : {}),
    createdAt: String(row["created_at"]),
  };
}

export function updatePendingActionDecision(
  id: number,
  decision: ManualActionDecision,
): boolean {
  return withBusyRetry(() =>
    inTransaction(() => {
      const result = updatePendingActionStatement.run(decision, id);
      return Number(result.changes) > 0;
    }),
  );
}
