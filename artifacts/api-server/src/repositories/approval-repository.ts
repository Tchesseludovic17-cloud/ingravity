import { randomBytes } from "node:crypto";
import { hashesEqual, requestHash } from "../domain/request-hash";
import { database, inTransaction, withBusyRetry } from "./action-repository";

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "consumed"
  | "invalidated";

export interface Approval {
  id: string;
  actionId: number;
  agentId?: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedBy?: string;
  decidedAt?: string;
  executionExpiresAt?: string;
  consumedAt?: string;
  closedReason?: string;
}

export interface ApprovalEvent {
  event: string;
  detail?: string;
  createdAt: string;
}

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} is invalid: "${raw}" (an integer of 1 or more).`);
  }
  return value;
}

// Délai laissé à un humain pour décider, puis délai pour exécuter après l'accord.
export const approvalTtlSeconds = readPositiveInt("INGRAVITY_APPROVAL_TTL_SECONDS", 3600);
export const executionWindowSeconds = readPositiveInt("INGRAVITY_APPROVAL_EXECUTION_WINDOW_SECONDS", 300);

database.exec(`
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    action_id INTEGER NOT NULL UNIQUE,
    agent_id TEXT,
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired','consumed','invalidated')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    decided_by TEXT,
    decided_at TEXT,
    execution_expires_at TEXT,
    consumed_at TEXT,
    closed_reason TEXT
  )
`);
database.exec(`
  CREATE TABLE IF NOT EXISTS approval_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    approval_id TEXT NOT NULL,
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

const selectKey = database.prepare("SELECT value FROM settings WHERE key = 'approval_hmac_key'");
const insertKey = database.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('approval_hmac_key', ?)");
const insertApproval = database.prepare(
  "INSERT INTO approvals (id, action_id, agent_id, payload_hash, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
);
const selectById = database.prepare("SELECT * FROM approvals WHERE id = ?");
const selectByAction = database.prepare("SELECT * FROM approvals WHERE action_id = ?");
const selectDuePending = database.prepare("SELECT id, action_id FROM approvals WHERE status = 'pending' AND expires_at <= ?");
const selectDueApproved = database.prepare("SELECT id FROM approvals WHERE status = 'approved' AND execution_expires_at <= ?");
const closeApproval = database.prepare("UPDATE approvals SET status = ?, closed_reason = ? WHERE id = ? AND status = ?");
const blockExpiredAction = database.prepare(
  "UPDATE actions SET decision = 'blocked', reason = reason || ' Approval expired without a decision.' WHERE id = ? AND decision = 'pending_approval'",
);
const decideApproval = database.prepare(
  "UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, execution_expires_at = ?, closed_reason = ? WHERE id = ? AND status = 'pending'",
);
const setActionDecision = database.prepare("UPDATE actions SET decision = ? WHERE id = ? AND decision = 'pending_approval'");
const consumeStatement = database.prepare(
  "UPDATE approvals SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved' AND execution_expires_at > ?",
);
const invalidateStatement = database.prepare(
  "UPDATE approvals SET status = 'invalidated', closed_reason = 'payload_mismatch' WHERE id = ? AND status = 'approved'",
);
const insertEvent = database.prepare("INSERT INTO approval_events (approval_id, event, detail, created_at) VALUES (?, ?, ?, ?)");
const selectEvents = database.prepare("SELECT event, detail, created_at FROM approval_events WHERE approval_id = ? ORDER BY id ASC");

let cachedKey: Buffer | undefined;
function approvalKey(): Buffer {
  if (cachedKey) return cachedKey;
  const existing = selectKey.get() as { value: string } | undefined;
  if (!existing) {
    insertKey.run(randomBytes(32).toString("hex"));
  }
  const row = selectKey.get() as { value: string };
  cachedKey = Buffer.from(row.value, "hex");
  return cachedKey;
}

function logEvent(approvalId: string, event: string, detail?: string): void {
  insertEvent.run(approvalId, event, detail ?? null, new Date().toISOString());
}

function rowToApproval(row: Record<string, unknown>): Approval {
  const opt = (key: string): string | undefined =>
    typeof row[key] === "string" ? String(row[key]) : undefined;
  const agentId = opt("agent_id");
  const decidedBy = opt("decided_by");
  const decidedAt = opt("decided_at");
  const executionExpiresAt = opt("execution_expires_at");
  const consumedAt = opt("consumed_at");
  const closedReason = opt("closed_reason");
  return {
    id: String(row["id"]),
    actionId: Number(row["action_id"]),
    status: row["status"] as ApprovalStatus,
    createdAt: String(row["created_at"]),
    expiresAt: String(row["expires_at"]),
    ...(agentId ? { agentId } : {}),
    ...(decidedBy ? { decidedBy } : {}),
    ...(decidedAt ? { decidedAt } : {}),
    ...(executionExpiresAt ? { executionExpiresAt } : {}),
    ...(consumedAt ? { consumedAt } : {}),
    ...(closedReason ? { closedReason } : {}),
  };
}

export function computeHash(agentId: string | null, request: { actionType: string; amount?: number; metadata: Record<string, unknown> }): string {
  return requestHash(approvalKey(), { identity: agentId, ...request });
}

export function createApproval(actionId: number, agentId: string | null, payloadHash: string, now: Date = new Date()): Approval {
  const id = `apr_${randomBytes(8).toString("hex")}`;
  const expiresAt = new Date(now.getTime() + approvalTtlSeconds * 1000).toISOString();
  return withBusyRetry(() =>
    inTransaction(() => {
      insertApproval.run(id, actionId, agentId, payloadHash, now.toISOString(), expiresAt);
      logEvent(id, "created", `expires ${expiresAt}`);
      return rowToApproval(selectById.get(id) as Record<string, unknown>);
    }),
  );
}

/** Ferme les approbations dont le délai est dépassé ; refus si personne n'a décidé. */
export function expireDueApprovals(now: Date = new Date()): void {
  const iso = now.toISOString();
  withBusyRetry(() =>
    inTransaction(() => {
      for (const row of selectDuePending.all(iso) as Array<{ id: string; action_id: number }>) {
        closeApproval.run("expired", "no_decision", row.id, "pending");
        blockExpiredAction.run(row.action_id);
        logEvent(row.id, "expired", "no decision before the deadline: denied");
      }
      for (const row of selectDueApproved.all(iso) as Array<{ id: string }>) {
        closeApproval.run("expired", "execution_window_elapsed", row.id, "approved");
        logEvent(row.id, "expired", "approved but not used in time");
      }
    }),
  );
}

export function getApproval(id: string): Approval | undefined {
  const row = selectById.get(id) as Record<string, unknown> | undefined;
  return row ? rowToApproval(row) : undefined;
}

export function getApprovalEvents(id: string): ApprovalEvent[] {
  return (selectEvents.all(id) as Array<Record<string, unknown>>).map((row) => ({
    event: String(row["event"]),
    ...(typeof row["detail"] === "string" ? { detail: String(row["detail"]) } : {}),
    createdAt: String(row["created_at"]),
  }));
}

export type DecisionResult = { ok: true; approval: Approval } | { ok: false };

class RollbackSignal extends Error {}

/** Décision manuelle d'un humain, atomique avec la mise à jour de l'action. */
export function decideManually(
  actionId: number,
  decision: "approved" | "blocked",
  decidedBy: string,
  now: Date = new Date(),
): DecisionResult {
  try {
    return withBusyRetry(() =>
      inTransaction(() => {
        expireDueApprovals(now);
        const row = selectByAction.get(actionId) as Record<string, unknown> | undefined;
        if (!row || row["status"] !== "pending") return { ok: false } as DecisionResult;

        const approved = decision === "approved";
        const executionExpiresAt = approved
          ? new Date(now.getTime() + executionWindowSeconds * 1000).toISOString()
          : null;
        const changed = decideApproval.run(
          approved ? "approved" : "denied",
          decidedBy,
          now.toISOString(),
          executionExpiresAt,
          approved ? null : "denied_by_human",
          String(row["id"]),
        );
        const actionChanged = setActionDecision.run(decision, actionId);
        if (Number(changed.changes) !== 1 || Number(actionChanged.changes) !== 1) {
          throw new RollbackSignal();
        }
        logEvent(String(row["id"]), approved ? "approved" : "denied", `by ${decidedBy}`);
        return { ok: true, approval: rowToApproval(selectById.get(String(row["id"])) as Record<string, unknown>) } as DecisionResult;
      }),
    );
  } catch (error) {
    if (error instanceof RollbackSignal) return { ok: false };
    throw error;
  }
}

export type ConsumeCaller = { kind: "admin" } | { kind: "agent"; agentId: string };
export type ConsumeFailure =
  | "not_found"
  | "not_approved"
  | "denied"
  | "expired"
  | "already_consumed"
  | "invalidated"
  | "payload_mismatch";
export type ConsumeResult = { ok: true; approval: Approval } | { ok: false; code: ConsumeFailure };

/** Usage unique : l'approbation n'est valable que pour la requête exacte, une seule fois. */
export function consumeApproval(
  id: string,
  request: { actionType: string; amount?: number; metadata: Record<string, unknown> },
  caller: ConsumeCaller,
  now: Date = new Date(),
): ConsumeResult {
  return withBusyRetry(() =>
    inTransaction((): ConsumeResult => {
      expireDueApprovals(now);
      const row = selectById.get(id) as Record<string, unknown> | undefined;
      if (!row || (caller.kind === "agent" && row["agent_id"] !== caller.agentId)) {
        return { ok: false, code: "not_found" };
      }
      const reject = (code: ConsumeFailure): ConsumeResult => {
        logEvent(id, "consume_rejected", code);
        return { ok: false, code };
      };
      switch (row["status"]) {
        case "pending": return reject("not_approved");
        case "denied": return reject("denied");
        case "expired": return reject("expired");
        case "consumed": return reject("already_consumed");
        case "invalidated": return reject("invalidated");
        default: break;
      }

      const agentId = typeof row["agent_id"] === "string" ? String(row["agent_id"]) : null;
      const presented = computeHash(agentId, request);
      if (!hashesEqual(presented, String(row["payload_hash"]))) {
        invalidateStatement.run(id);
        logEvent(id, "invalidated", "the presented request differs from the approved one");
        return { ok: false, code: "payload_mismatch" };
      }

      const changed = consumeStatement.run(now.toISOString(), id, now.toISOString());
      if (Number(changed.changes) !== 1) return reject("expired");
      logEvent(id, "consumed", caller.kind === "agent" ? "by agent" : "by admin");
      return { ok: true, approval: rowToApproval(selectById.get(id) as Record<string, unknown>) };
    }),
  );
}

// Migration : les demandes en attente créées avant ce mécanisme n'ont aucune
// empreinte et ne peuvent pas être liées à une requête exacte. Elles sont refusées.
withBusyRetry(() =>
  inTransaction(() => {
    const legacy = database
      .prepare("SELECT id FROM actions WHERE decision = 'pending_approval' AND id NOT IN (SELECT action_id FROM approvals)")
      .all() as Array<{ id: number }>;
    for (const { id: actionId } of legacy) {
      const id = `apr_${randomBytes(8).toString("hex")}`;
      const now = new Date().toISOString();
      database
        .prepare("INSERT INTO approvals (id, action_id, payload_hash, status, created_at, expires_at, closed_reason) VALUES (?, ?, 'legacy', 'expired', ?, ?, 'created_before_approval_binding')")
        .run(id, actionId, now, now);
      database
        .prepare("UPDATE actions SET decision = 'blocked', reason = reason || ' Pending request created before approval binding existed: denied.' WHERE id = ?")
        .run(actionId);
      logEvent(id, "expired", "legacy pending request denied at upgrade");
    }
  }),
);

const sweeper = setInterval(() => {
  try {
    expireDueApprovals();
  } catch {
    // La prochaine requête ou le prochain passage réessaiera.
  }
}, 30_000);
sweeper.unref();
