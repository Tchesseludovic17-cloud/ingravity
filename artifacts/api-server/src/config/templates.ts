
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ActionRule } from "../domain/check-action";
import { getArtifactDirectory } from "../lib/paths";
import { parseRules } from "./rules";

export interface RuleTemplate {
  id: string;
  name: string;
  description: string;
  rules: ActionRule[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadTemplates(): RuleTemplate[] {
  const templatesPath = path.join(
    getArtifactDirectory(),
    "config",
    "templates.json",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(templatesPath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Cannot read the templates file ${templatesPath}. Check that it exists and contains valid JSON.`,
      { cause: error },
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error("The templates file must contain a JSON list.");
  }

  const ids = new Set<string>();
  return parsed.map((value, index) => {
    if (!isRecord(value)) {
      throw new Error(`Template number ${index + 1} must be a JSON object.`);
    }

    const { id, name, description, rules } = value;
    if (
      typeof id !== "string" ||
      id.trim().length === 0 ||
      typeof name !== "string" ||
      name.trim().length === 0 ||
      typeof description !== "string" ||
      description.trim().length === 0
    ) {
      throw new Error(
        `Template number ${index + 1} must define id, name and description.`,
      );
    }
    if (ids.has(id)) {
      throw new Error(`The template id "${id}" is used more than once.`);
    }
    ids.add(id);

    return {
      id: id.trim(),
      name: name.trim(),
      description: description.trim(),
      rules: parseRules(rules),
    };
  });
}

export const ruleTemplates = loadTemplates();
