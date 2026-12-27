import { createHash } from "node:crypto";
import { canonicalJson } from "../domain/request-hash";
import { database, inTransaction, withBusyRetry } from "./action-repository";

export interface RulesChange {
  version: string;
  source: string;
  changedBy?: string;
  createdAt: string;
  ruleCount: number;
  current: boolean;
}

database.exec(`
  CREATE TABLE IF NOT EXISTS rule_versions (
    version TEXT PRIMARY KEY,
    rules_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);
database.exec(`
  CREATE TABLE IF NOT EXISTS rule_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version TEXT NOT NULL,
    source TEXT NOT NULL,
    changed_by TEXT,
    created_at TEXT NOT NULL
  )
`);

const insertSnapshot = database.prepare(
  "INSERT OR IGNORE INTO rule_versions (version, rules_json, created_at) VALUES (?, ?, ?)",
);
const insertChange = database.prepare(
  "INSERT INTO rule_changes (version, source, changed_by, created_at) VALUES (?, ?, ?, ?)",
);
const selectLatest = database.prepare(
  "SELECT version FROM rule_changes ORDER BY id DESC LIMIT 1",
);
const selectChanges = database.prepare(
  "SELECT c.version, c.source, c.changed_by, c.created_at, s.rules_json FROM rule_changes c JOIN rule_versions s ON s.version = c.version ORDER BY c.id DESC LIMIT ?",
);
const selectSnapshot = database.prepare(
  "SELECT rules_json FROM rule_versions WHERE version = ?",
);

type RuleLike = { action_type: string };

/**
 * Empreinte courte et stable d'un jeu de règles : indépendante de l'ordre des
 * règles et de l'ordre des champs, elle change dès qu'une valeur change.
 */
export function computeRulesVersion(rules: readonly RuleLike[]): string {
  const sorted = [...rules].sort((a, b) =>
    a.action_type.toLowerCase().localeCompare(b.action_type.toLowerCase()),
  );
  return createHash("sha256").update(canonicalJson(sorted)).digest("hex").slice(0, 12);
}

/**
 * Enregistre le jeu de règles courant dans l'historique, seulement s'il diffère
 * du dernier enregistré. Renvoie toujours la version courante.
 */
export function recordRulesChange(
  rules: readonly RuleLike[],
  source: string,
  changedBy?: string,
): string {
  const version = computeRulesVersion(rules);
  withBusyRetry(() =>
    inTransaction(() => {
      const latest = selectLatest.get() as { version: string } | undefined;
      if (latest?.version === version) return;
      const now = new Date().toISOString();
      insertSnapshot.run(version, JSON.stringify(rules), now);
      insertChange.run(version, source, changedBy ?? null, now);
    }),
  );
  return version;
}

/** Au démarrage : « initial » la première fois, sinon une modification faite hors de l'application. */
export function recordStartupRules(rules: readonly RuleLike[]): string {
  const hasHistory = selectLatest.get() !== undefined;
  return recordRulesChange(
    rules,
    hasHistory ? "startup (rules file changed outside the app)" : "initial",
  );
}

export function listRulesChanges(currentVersion: string, limit = 50): RulesChange[] {
  return (selectChanges.all(limit) as Array<Record<string, unknown>>).map((row) => {
    let ruleCount = 0;
    try {
      ruleCount = (JSON.parse(String(row["rules_json"])) as unknown[]).length;
    } catch {
      // Un instantané illisible ne doit pas empêcher d'afficher l'historique.
    }
    return {
      version: String(row["version"]),
      source: String(row["source"]),
      ...(typeof row["changed_by"] === "string" ? { changedBy: String(row["changed_by"]) } : {}),
      createdAt: String(row["created_at"]),
      ruleCount,
      current: String(row["version"]) === currentVersion,
    };
  });
}

export function getRulesSnapshot(version: string): unknown[] | undefined {
  const row = selectSnapshot.get(version) as { rules_json: string } | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(row.rules_json) as unknown[];
  } catch {
    return undefined;
  }
}
