import type {
  ActionEvaluation,
  ActionInput,
  ActionRule,
} from "../domain/check-action";
import type { ActionListItem } from "../repositories/action-repository";

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen2.5:3b";
const DEFAULT_TIMEOUT_MS = 2_500;

function getTimeoutMs(): number {
  const configured = Number(process.env["INGRAVITY_ADVISOR_TIMEOUT_MS"]);
  return Number.isFinite(configured) && configured > 0
    ? Math.min(configured, 10_000)
    : DEFAULT_TIMEOUT_MS;
}

function getOllamaConfig(): { baseUrl: string; model: string } {
  return {
    baseUrl: (process.env["OLLAMA_BASE_URL"] ?? DEFAULT_OLLAMA_URL).replace(/\/$/u, ""),
    model: process.env["OLLAMA_MODEL"] ?? DEFAULT_OLLAMA_MODEL,
  };
}

function compactJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function cleanExplanation(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const explanation = value.trim();
  return explanation.length > 0 ? explanation.slice(0, 2_000) : undefined;
}

async function askOllama(prompt: string): Promise<string | undefined> {
  const { baseUrl, model } = getOllamaConfig();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), getTimeoutMs());

  try {
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: { temperature: 0.2 },
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return undefined;
    }

    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return undefined;
    }

    return cleanExplanation((body as Record<string, unknown>)["response"]);
  } catch {
    // Advisor is best-effort: the rules engine and API must continue.
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export function getAdvisorModel(): string {
  return process.env["OLLAMA_MODEL"] ?? DEFAULT_OLLAMA_MODEL;
}

export function shouldAdvise(decision: ActionEvaluation["decision"]): boolean {
  return decision === "blocked" || decision === "pending_approval";
}

// INGRAVITY_ADVISOR_LANGUAGE : langue des explications (par défaut English).
function getAdvisorLanguage(): string {
  const raw = process.env["INGRAVITY_ADVISOR_LANGUAGE"]?.trim();
  return raw && /^\p{L}[\p{L} -]{1,29}$/u.test(raw) ? raw : "English";
}

export async function explainDecision(
  action: ActionInput,
  rule: ActionRule | undefined,
  evaluation: ActionEvaluation,
): Promise<string | undefined> {
  if (!shouldAdvise(evaluation.decision)) {
    return undefined;
  }

  const prompt = [
    "You are the InGravity Advisor.",
    "The rules engine has already made the decision below. Never change it, contest it or suggest another one.",
    `Explain in ${getAdvisorLanguage()}, in two sentences at most, which exact rule applies and why the action is blocked or on hold.`,
    "Give only the explanation meant for the user, with no title, no JSON, and without mentioning Ollama.",
    `Engine decision: ${evaluation.decision}`,
    `Risk score: ${evaluation.riskScore}/100`,
    `Deterministic reason from the engine: ${evaluation.reason}`,
    `Rule applied: ${compactJson(rule ?? null)}`,
    `Proposed action: ${compactJson(action)}`,
  ].join("\n\n");

  return askOllama(prompt);
}

export async function askAdvisor(
  question: string,
  actions: ActionListItem[],
  rules: ActionRule[],
): Promise<string | undefined> {
  const prompt = [
    "You are the Advisor, the InGravity discussion assistant.",
    "You help people understand security decisions, the active rules and the history.",
    "You never make a decision in place of the engine, you never edit rules.json and you never claim to have executed an action.",
    `Answer in ${getAdvisorLanguage()}, concisely, precisely and professionally. If the question asks you to allow or block an action, remind the user that only the rules engine can decide.`,
    `User question: ${question}`,
    `Active rules: ${compactJson(rules)}`,
    `Recent history: ${compactJson(actions.slice(0, 20))}`,
  ].join("\n\n");

  return askOllama(prompt);
}
