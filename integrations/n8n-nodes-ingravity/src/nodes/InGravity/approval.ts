// Logique d'approbation du nœud : attendre la décision d'un humain, puis
// présenter la requête exacte à InGravity pour consommer l'accord (usage unique).

export interface ApiResult {
  statusCode: number;
  body: unknown;
}

export type ApiCall = (
  method: "GET" | "POST",
  path: string,
  body?: unknown,
) => Promise<ApiResult>;

export interface ApprovalRequest {
  action_type: string;
  amount?: number;
  metadata: Record<string, unknown>;
}

export interface ApprovalSummary {
  id: string;
  status: string;
  consumedAt?: string;
  decidedBy?: string;
}

export interface WaitOptions {
  maxWaitMs: number;
  pollIntervalMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class ApprovalError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
  }
}

export const APPROVAL_ID_PATTERN = /^apr_[0-9a-f]{16}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageFrom(body: unknown, fallback: string): string {
  return isRecord(body) && typeof body["message"] === "string"
    ? body["message"]
    : fallback;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function summarize(approval: Record<string, unknown>): ApprovalSummary {
  return {
    id: String(approval["id"]),
    status: String(approval["status"]),
    ...(typeof approval["consumed_at"] === "string"
      ? { consumedAt: approval["consumed_at"] }
      : {}),
    ...(typeof approval["decided_by"] === "string"
      ? { decidedBy: approval["decided_by"] }
      : {}),
  };
}

async function waitUntilApproved(
  call: ApiCall,
  path: string,
  approvalId: string,
  wait: WaitOptions,
): Promise<void> {
  const sleep = wait.sleep ?? defaultSleep;
  const now = wait.now ?? Date.now;
  const deadline = now() + wait.maxWaitMs;

  for (;;) {
    const response = await call("GET", path);
    if (response.statusCode !== 200) {
      throw new ApprovalError(
        `http_${response.statusCode}`,
        messageFrom(
          response.body,
          `InGravity answered ${response.statusCode} while checking the approval.`,
        ),
      );
    }
    const approval =
      isRecord(response.body) && isRecord(response.body["approval"])
        ? response.body["approval"]
        : undefined;
    if (!approval || typeof approval["status"] !== "string") {
      throw new ApprovalError(
        "invalid_response",
        "InGravity returned an invalid approval status.",
      );
    }

    switch (approval["status"]) {
      case "approved":
        return;
      case "pending": {
        const remaining = deadline - now();
        if (remaining <= 0) {
          const until =
            typeof approval["expires_at"] === "string"
              ? ` The request stays pending until ${approval["expires_at"]}.`
              : "";
          throw new ApprovalError(
            "timeout",
            `No decision arrived in time.${until} Once it is approved, use the "Use Approval" operation with approval id ${approvalId}.`,
          );
        }
        await sleep(Math.min(wait.pollIntervalMs, remaining));
        break;
      }
      case "denied":
        throw new ApprovalError("denied", "A human denied this request.");
      case "expired":
        throw new ApprovalError(
          "expired",
          "The approval expired before the action could run. Submit the action again.",
        );
      case "consumed":
        throw new ApprovalError(
          "already_consumed",
          "This approval was already used. Approvals are single-use.",
        );
      default:
        throw new ApprovalError(
          "invalidated",
          "This approval is no longer valid. Submit the action again.",
        );
    }
  }
}

/**
 * Présente la requête exacte pour consommer l'approbation. Avec `wait`, attend
 * d'abord la décision humaine. Lève une ApprovalError dans tous les autres cas.
 */
export async function useApproval(
  call: ApiCall,
  approvalId: string,
  request: ApprovalRequest,
  wait?: WaitOptions,
): Promise<ApprovalSummary> {
  const id = approvalId.trim();
  if (!APPROVAL_ID_PATTERN.test(id)) {
    throw new ApprovalError(
      "invalid_id",
      "The approval id is not valid. It looks like apr_ followed by 16 characters.",
    );
  }
  const path = `/api/approvals/${id}`;

  if (wait) {
    await waitUntilApproved(call, path, id, wait);
  }

  const response = await call("POST", `${path}/consume`, request);
  if (
    response.statusCode === 200 &&
    isRecord(response.body) &&
    response.body["valid"] === true &&
    isRecord(response.body["approval"])
  ) {
    return summarize(response.body["approval"]);
  }

  const code =
    isRecord(response.body) && typeof response.body["error"] === "string"
      ? response.body["error"]
      : `http_${response.statusCode}`;
  throw new ApprovalError(
    code,
    messageFrom(
      response.body,
      `InGravity refused to use this approval (HTTP ${response.statusCode}).`,
    ),
  );
}
