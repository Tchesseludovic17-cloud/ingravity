

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getArtifactDirectory } from "../lib/paths";
import {
  recordRulesChange,
  recordStartupRules,
} from "../repositories/rule-history-repository";
import {
  type ActionRule,
  type Decision,
} from "../domain/check-action";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDecision(value: unknown): value is Decision {
  return (
    value === "approved" ||
    value === "blocked" ||
    value === "pending_approval"
  );
}

// Un dépassement de seuil ne peut jamais produire « approved » : il faut au
// moins une validation humaine ou un blocage.
function isEnforcingDecision(value: unknown): value is Decision {
  return value === "blocked" || value === "pending_approval";
}

function parseRule(value: unknown, index: number): ActionRule {
  if (!isRecord(value)) {
    throw new Error(`Rule number ${index + 1} must be a JSON object.`);
  }

  const {
    action_type,
    max_amount,
    action_if_exceeded,
    block_at_or_above,
    max_sends,
    send_count_field,
    sensitive_keywords,
    keyword_field,
    action_if_matched,
  } = value;
  if (typeof action_type !== "string" || action_type.trim().length === 0) {
    throw new Error(
      `Rule number ${index + 1} must define a non-empty action_type.`,
    );
  }
  const hasAmountThreshold = max_amount !== undefined;
  if (hasAmountThreshold &&
    (typeof max_amount !== "number" ||
      !Number.isFinite(max_amount) ||
      max_amount < 0)
  ) {
    throw new Error(
      `Rule "${action_type}" must define a max_amount that is zero or positive.`,
    );
  }
  const hasSendThreshold = max_sends !== undefined;
  if (hasSendThreshold &&
    (typeof max_sends !== "number" ||
      !Number.isFinite(max_sends) ||
      max_sends < 0)
  ) {
    throw new Error(
      `Rule "${action_type}" must define a max_sends that is zero or positive.`,
    );
  }
  if (hasSendThreshold && (typeof send_count_field !== "string" || send_count_field.trim().length === 0)) {
    throw new Error(
      `Rule "${action_type}" must define send_count_field to count sends.`,
    );
  }
  if (sensitive_keywords !== undefined &&
    (!Array.isArray(sensitive_keywords) ||
      sensitive_keywords.length === 0 ||
      sensitive_keywords.some((keyword) => typeof keyword !== "string" || keyword.trim().length === 0))
  ) {
    throw new Error(
      `Rule "${action_type}" must define a non-empty list of sensitive_keywords.`,
    );
  }
  if (sensitive_keywords !== undefined && (typeof keyword_field !== "string" || keyword_field.trim().length === 0)) {
    throw new Error(
      `Rule "${action_type}" must define keyword_field to scan for keywords.`,
    );
  }
  if (hasAmountThreshold || hasSendThreshold || sensitive_keywords !== undefined) {
    if (!isEnforcingDecision(action_if_exceeded)) {
      throw new Error(
        `Rule "${action_type}" must set action_if_exceeded to pending_approval or blocked: a threshold cannot approve an action.`,
      );
    }
  } else if (!isDecision(action_if_matched)) {
    throw new Error(
      `Rule "${action_type}" must define at least one threshold or a valid action_if_matched.`,
    );
  }
  if (
    block_at_or_above !== undefined &&
    (typeof block_at_or_above !== "number" ||
      !Number.isFinite(block_at_or_above) ||
      !hasAmountThreshold ||
      block_at_or_above <= max_amount)
  ) {
    throw new Error(
      `Rule "${action_type}" must define block_at_or_above as a number greater than max_amount.`,
    );
  }

  return {
    action_type: action_type.trim(),
    ...(typeof max_amount === "number" ? { max_amount } : {}),
    ...(isEnforcingDecision(action_if_exceeded) ? { action_if_exceeded } : {}),
    ...(typeof block_at_or_above === "number" ? { block_at_or_above } : {}),
    ...(typeof max_sends === "number" ? { max_sends } : {}),
    ...(typeof send_count_field === "string"
      ? { send_count_field: send_count_field.trim() }
      : {}),
    ...(Array.isArray(sensitive_keywords)
      ? { sensitive_keywords: sensitive_keywords.map((keyword) => String(keyword).trim()) }
      : {}),
    ...(typeof keyword_field === "string" ? { keyword_field: keyword_field.trim() } : {}),
    ...(isDecision(action_if_matched) ? { action_if_matched } : {}),
  };
}

export function parseRules(rawRules: unknown): ActionRule[] {
  if (!Array.isArray(rawRules)) {
    throw new Error("Rules must be a JSON list.");
  }
  const rules = rawRules.map(parseRule);
  const actionTypes = new Set<string>();
  for (const rule of rules) {
    if (actionTypes.has(rule.action_type)) {
      throw new Error(
        `Several rules define the same action_type: "${rule.action_type}".`,
      );
    }
    actionTypes.add(rule.action_type);
  }
  return rules;
}

export function getRulesPath(): string {
  const configuredPath = process.env["INGRAVITY_RULES_PATH"];
  return configuredPath
    ? path.resolve(process.cwd(), configuredPath)
    : path.join(getArtifactDirectory(), "config", "rules.json");
}

function loadRules(): ActionRule[] {
  const rulesPath = getRulesPath();

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(rulesPath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Cannot read the rules file ${rulesPath}. Check that it exists and contains valid JSON.`,
      { cause: error },
    );
  }

  const rawRules = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed["rules"])
      ? parsed["rules"]
      : undefined;
  if (!rawRules) {
    throw new Error(
      "The rules file must contain a list or an object { \"rules\": [...] }.",
    );
  }

  return parseRules(rawRules);
}

let actionRules = loadRules();
let rulesVersion = recordStartupRules(actionRules);

/** Version courte du jeu de règles en vigueur (voir l'historique des règles). */
export function getRulesVersion(): string {
  return rulesVersion;
}

function normalizeActionType(value: string): string {
  return value.trim().toLocaleLowerCase();
}

// La comparaison ignore la casse et les espaces autour : « Payment » et
// « payment » doivent déclencher la même règle, sinon une simple variation
// de casse contournerait le contrôle (type inconnu = approuvé par défaut).
export function findRule(actionType: string): ActionRule | undefined {
  const wanted = normalizeActionType(actionType);
  return actionRules.find(
    (rule) => normalizeActionType(rule.action_type) === wanted,
  );
}

export function getActiveRules(): ActionRule[] {
  return actionRules.map((rule) => ({
    ...rule,
    ...(rule.sensitive_keywords
      ? { sensitive_keywords: [...rule.sensitive_keywords] }
      : {}),
  }));
}

export interface RulesChangeInfo {
  source: string;
  changedBy?: string;
}

export function saveActiveRules(
  rawRules: unknown,
  change: RulesChangeInfo = { source: "api", changedBy: "admin" },
): ActionRule[] {
  const rules = parseRules(rawRules);
  const rulesPath = getRulesPath();
  const temporaryPath = `${rulesPath}.tmp`;

  writeFileSync(
    temporaryPath,
    `${JSON.stringify({ rules }, null, 2)}\n`,
    "utf8",
  );
  renameSync(temporaryPath, rulesPath);
  actionRules = rules;
  rulesVersion = recordRulesChange(rules, change.source, change.changedBy);
  return getActiveRules();
}
