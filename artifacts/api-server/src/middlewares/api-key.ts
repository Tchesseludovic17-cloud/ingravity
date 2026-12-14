import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { findAgentByToken, type Agent } from "../repositories/agent-repository";
import type { RequestHandler } from "express";
import { getArtifactDirectory } from "../lib/paths";

const API_KEY_ENV = "INGRAVITY_API_KEY";
const API_KEY_FILE_ENV = "INGRAVITY_API_KEY_FILE";
const DEFAULT_API_KEY_FILE = path.join(
  getArtifactDirectory(),
  "data",
  "api-key",
);

let configuredApiKey: string | undefined;

async function loadApiKey(): Promise<string> {
  const fromEnvironment = process.env[API_KEY_ENV]?.trim();
  if (fromEnvironment) {
    return fromEnvironment;
  }

  const keyFile = process.env[API_KEY_FILE_ENV] || DEFAULT_API_KEY_FILE;
  try {
    const fromFile = (await readFile(keyFile, "utf8")).trim();
    if (fromFile) {
      return fromFile;
    }
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  const generatedKey = randomBytes(32).toString("base64url");
  await mkdir(path.dirname(keyFile), { recursive: true });
  await writeFile(keyFile, `${generatedKey}\n`, { encoding: "utf8", mode: 0o600 });
  return generatedKey;
}

export async function initializeApiKey(): Promise<{ key: string; source: string }> {
  const fromEnvironment = process.env[API_KEY_ENV]?.trim();
  const keyFile = process.env[API_KEY_FILE_ENV] || DEFAULT_API_KEY_FILE;
  configuredApiKey = await loadApiKey();
  return {
    key: configuredApiKey,
    source: fromEnvironment ? `variable ${API_KEY_ENV}` : keyFile,
  };
}

export function hasValidApiKey(candidate: string | undefined): boolean {
  if (!configuredApiKey || !candidate) {
    return false;
  }

  const expected = Buffer.from(configuredApiKey);
  const received = Buffer.from(candidate);
  return (
    expected.length === received.length && timingSafeEqual(expected, received)
  );
}

const SESSION_COOKIE = "ig_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const sessions = new Map<string, number>();

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

export function hasValidSession(cookieHeader: string | undefined): boolean {
  const token = readCookie(cookieHeader, SESSION_COOKIE);
  if (!token) return false;
  const expiresAt = sessions.get(token);
  if (expiresAt === undefined) return false;
  if (expiresAt < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

export function createSessionCookie(secure: boolean): string {
  const token = randomBytes(32).toString("base64url");
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`;
}

export function destroySession(cookieHeader: string | undefined): string {
  const token = readCookie(cookieHeader, SESSION_COOKIE);
  if (token) sessions.delete(token);
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

export type Principal = { kind: "admin" } | { kind: "agent"; agent: Agent };

/**
 * Qui appelle ? « admin » = clé maître (en-tête) ou session de dashboard ;
 * « agent » = jeton d'un agent (ig_agent_…). Un agent n'a jamais les droits admin.
 */
export function resolvePrincipal(
  apiKey: string | undefined,
  cookieHeader: string | undefined,
): Principal | undefined {
  if (hasValidApiKey(apiKey) || hasValidSession(cookieHeader)) {
    return { kind: "admin" };
  }
  if (apiKey) {
    const agent = findAgentByToken(apiKey);
    if (agent) return { kind: "agent", agent };
  }
  return undefined;
}

function deny(req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1]): void {
  const wantsHtml = (req.header("Accept") ?? "").includes("text/html");
  if (wantsHtml && !req.header("X-API-Key")) {
    res.redirect(303, "/login");
    return;
  }
  res.status(401).json({
    error: "Unauthorized",
    message: "A valid API key is required in the X-API-Key header.",
  });
}

// Routes d'administration : clé maître ou session uniquement (jamais un agent).
export const requireApiKey: RequestHandler = (req, res, next): void => {
  if (hasValidApiKey(req.header("X-API-Key")) || hasValidSession(req.header("Cookie"))) {
    next();
    return;
  }
  deny(req, res);
};

// check-action : clé maître, session ou jeton d'agent.
export const requireAgentOrAdmin: RequestHandler = (req, res, next): void => {
  const principal = resolvePrincipal(req.header("X-API-Key"), req.header("Cookie"));
  if (!principal) {
    deny(req, res);
    return;
  }
  res.locals["principal"] = principal;
  next();
};
