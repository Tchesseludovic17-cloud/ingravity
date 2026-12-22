import {
  NodeOperationError,
  type IExecuteFunctions,
  type INodeExecutionData,
  type INodeType,
  type INodeTypeDescription,
} from "n8n-workflow";
import {
  ApprovalError,
  useApproval,
  type ApiCall,
} from "./approval";

type InGravityDecision = "approved" | "blocked" | "pending_approval";

interface PendingApproval {
  id: string;
  status: string;
  expires_at?: string;
}

interface InGravityResponse {
  decision: InGravityDecision;
  reason: string;
  risk_score: number;
  action_id?: number;
  approval?: PendingApproval;
}

interface ActionRequest {
  action_type: string;
  amount?: number;
  metadata: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetadata(value: unknown): Record<string, unknown> | undefined {
  let metadata = value;
  if (typeof metadata === "string") {
    try {
      metadata = JSON.parse(metadata) as unknown;
    } catch {
      return undefined;
    }
  }
  return isRecord(metadata) ? metadata : undefined;
}

function parseResponse(value: unknown): InGravityResponse | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const { decision, reason, risk_score } = value;
  if (
    (decision !== "approved" &&
      decision !== "blocked" &&
      decision !== "pending_approval") ||
    typeof reason !== "string" ||
    typeof risk_score !== "number" ||
    !Number.isFinite(risk_score) ||
    risk_score < 0 ||
    risk_score > 100
  ) {
    return undefined;
  }

  const result: InGravityResponse = { decision, reason, risk_score };
  if (typeof value["action_id"] === "number") {
    result.action_id = value["action_id"];
  }
  const approval = value["approval"];
  if (
    isRecord(approval) &&
    typeof approval["id"] === "string" &&
    typeof approval["status"] === "string"
  ) {
    result.approval = {
      id: approval["id"],
      status: approval["status"],
      ...(typeof approval["expires_at"] === "string"
        ? { expires_at: approval["expires_at"] }
        : {}),
    };
  }
  return result;
}

export class InGravityGuard implements INodeType {
  description: INodeTypeDescription = {
    displayName: "InGravity Guard",
    name: "inGravityGuard",
    group: ["transform"],
    version: 1,
    description:
      "Check every proposed action with InGravity before the workflow continues, and use human approvals bound to the exact request.",
    defaults: {
      name: "InGravity Guard",
    },
    inputs: ["main"],
    outputs: ["main"],
    properties: [
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        default: "checkAction",
        options: [
          {
            name: "Check Action",
            value: "checkAction",
            description: "Ask InGravity whether this action may run",
          },
          {
            name: "Use Approval",
            value: "useApproval",
            description:
              "Present the exact request to use a human approval (single-use)",
          },
        ],
      },
      {
        displayName: "InGravity API Base URL",
        name: "apiBaseUrl",
        type: "string",
        default: "http://localhost:8080",
        required: true,
        placeholder: "https://your-ingravity-api.example",
        description:
          "Root URL of the InGravity API. Do not include /check-action.",
      },
      {
        displayName: "InGravity API Key",
        name: "apiKey",
        type: "string",
        typeOptions: {
          password: true,
        },
        default: "",
        required: true,
        description:
          "Shared API key sent in the X-API-Key header to authenticate with InGravity.",
      },
      {
        displayName: "Action Type",
        name: "action_type",
        type: "string",
        default: "",
        required: true,
        placeholder: "payment",
        description:
          "Must match the action_type used by your InGravity rules.",
      },
      {
        displayName: "Include Amount",
        name: "include_amount",
        type: "boolean",
        default: false,
        description: "Turn on when this action has a numeric amount.",
      },
      {
        displayName: "Amount",
        name: "amount",
        type: "number",
        default: 0,
        displayOptions: {
          show: {
            include_amount: [true],
          },
        },
        description: "The amount to send to InGravity.",
      },
      {
        displayName: "Metadata",
        name: "metadata",
        type: "json",
        default: "{}",
        required: true,
        description: "A JSON object with additional action details.",
      },
      {
        displayName: "When Approval Is Required",
        name: "pendingBehavior",
        type: "options",
        default: "stop",
        displayOptions: { show: { operation: ["checkAction"] } },
        options: [
          {
            name: "Stop the Workflow With an Error",
            value: "stop",
            description:
              "The error contains the approval id, to use later with Use Approval",
          },
          {
            name: "Wait for the Decision, Then Use the Approval",
            value: "wait",
            description:
              "Poll InGravity until a human decides, then present the exact request",
          },
        ],
      },
      {
        displayName: "Max Wait (Seconds)",
        name: "maxWaitSeconds",
        type: "number",
        default: 120,
        typeOptions: { minValue: 1, maxValue: 900 },
        displayOptions: {
          show: { operation: ["checkAction"], pendingBehavior: ["wait"] },
        },
        description: "How long to wait for a human decision before stopping.",
      },
      {
        displayName: "Poll Interval (Seconds)",
        name: "pollIntervalSeconds",
        type: "number",
        default: 3,
        typeOptions: { minValue: 1, maxValue: 60 },
        displayOptions: {
          show: { operation: ["checkAction"], pendingBehavior: ["wait"] },
        },
        description: "How often to ask InGravity whether a decision was made.",
      },
      {
        displayName: "Approval ID",
        name: "approvalId",
        type: "string",
        default: "",
        placeholder: "apr_0123456789abcdef",
        required: true,
        displayOptions: { show: { operation: ["useApproval"] } },
        description:
          "The approval id returned when the action required approval. The request above must be exactly the one that was approved.",
      },
    ],
  };

  async execute(
    this: IExecuteFunctions,
  ): Promise<INodeExecutionData[][]> {
    const inputItems = this.getInputData();
    const outputItems: INodeExecutionData[] = [];

    for (let itemIndex = 0; itemIndex < inputItems.length; itemIndex += 1) {
      const apiBaseUrl = this.getNodeParameter(
        "apiBaseUrl",
        itemIndex,
      ) as string;
      const apiKey = this.getNodeParameter("apiKey", itemIndex) as string;
      const actionType = this.getNodeParameter(
        "action_type",
        itemIndex,
      ) as string;
      const includeAmount = this.getNodeParameter(
        "include_amount",
        itemIndex,
        false,
      ) as boolean;
      const metadataValue = this.getNodeParameter(
        "metadata",
        itemIndex,
        "{}",
      ) as unknown;
      const metadata = parseMetadata(metadataValue);

      if (typeof apiBaseUrl !== "string" || apiBaseUrl.trim().length === 0) {
        throw new NodeOperationError(
          this.getNode(),
          "InGravity API Base URL is required.",
          { itemIndex },
        );
      }
      if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
        throw new NodeOperationError(
          this.getNode(),
          "InGravity API Key is required.",
          { itemIndex },
        );
      }
      if (typeof actionType !== "string" || actionType.trim().length === 0) {
        throw new NodeOperationError(
          this.getNode(),
          "Action Type is required before InGravity can check this item.",
          { itemIndex },
        );
      }
      if (!metadata) {
        throw new NodeOperationError(
          this.getNode(),
          "Metadata must be a valid JSON object.",
          { itemIndex },
        );
      }

      const requestBody: ActionRequest = {
        action_type: actionType.trim(),
        metadata,
      };
      if (includeAmount) {
        const amountValue = this.getNodeParameter(
          "amount",
          itemIndex,
          0,
        ) as number;
        if (
          typeof amountValue !== "number" ||
          !Number.isFinite(amountValue) ||
          amountValue < 0
        ) {
          throw new NodeOperationError(
            this.getNode(),
            "Amount must be a finite number greater than or equal to zero.",
            { itemIndex },
          );
        }
        requestBody.amount = amountValue;
      }

      const baseUrl = apiBaseUrl.trim().replace(/\/+$/, "");
      const key = apiKey.trim();
      const operation = this.getNodeParameter(
        "operation",
        itemIndex,
        "checkAction",
      ) as string;

      const call: ApiCall = async (method, path, body) => {
        try {
          const response = (await this.helpers.httpRequest({
            method,
            url: `${baseUrl}${path}`,
            ...(body === undefined ? {} : { body: body as object }),
            headers: { "X-API-Key": key },
            json: true,
            timeout: 30000,
            returnFullResponse: true,
            ignoreHttpStatusErrors: true,
          })) as { statusCode?: number; body?: unknown };
          return { statusCode: response.statusCode ?? 0, body: response.body };
        } catch (error) {
          const detail =
            error instanceof Error ? error.message : "Unknown request error";
          throw new NodeOperationError(
            this.getNode(),
            `Could not reach the InGravity API: ${detail}`,
            { itemIndex },
          );
        }
      };

      const fail = (error: unknown): never => {
        if (error instanceof ApprovalError) {
          throw new NodeOperationError(this.getNode(), error.message, {
            itemIndex,
          });
        }
        throw error;
      };

      if (operation === "useApproval") {
        const approvalId = this.getNodeParameter(
          "approvalId",
          itemIndex,
          "",
        ) as string;
        let approval;
        try {
          approval = await useApproval(call, approvalId, requestBody);
        } catch (error) {
          fail(error);
        }
        outputItems.push({
          ...inputItems[itemIndex],
          json: {
            ...inputItems[itemIndex].json,
            ingravity_approval: approval,
          },
          pairedItem: { item: itemIndex },
        });
        continue;
      }

      let rawResponse: unknown;
      try {
        rawResponse = await this.helpers.httpRequest({
          method: "POST",
          url: `${baseUrl}/check-action`,
          body: requestBody,
          headers: {
            "X-API-Key": key,
          },
          json: true,
          timeout: 30000,
        });
      } catch (error) {
        const detail =
          error instanceof Error ? error.message : "Unknown request error";
        throw new NodeOperationError(
          this.getNode(),
          `Could not reach the InGravity API: ${detail}`,
          { itemIndex },
        );
      }

      const result = parseResponse(rawResponse);
      if (!result) {
        throw new NodeOperationError(
          this.getNode(),
          "InGravity returned an invalid response. Expected decision, reason, and risk_score.",
          { itemIndex },
        );
      }

      if (result.decision === "blocked") {
        throw new NodeOperationError(
          this.getNode(),
          `InGravity blocked this action (risk ${result.risk_score}/100): ${result.reason}`,
          { itemIndex },
        );
      }

      let approvalSummary: unknown;
      if (result.decision === "pending_approval") {
        const pending = result.approval;
        const behavior = this.getNodeParameter(
          "pendingBehavior",
          itemIndex,
          "stop",
        ) as string;

        if (!pending || behavior !== "wait") {
          const how = pending
            ? ` Approval id: ${pending.id}${pending.expires_at ? ` (decide before ${pending.expires_at})` : ""}. After a human approves it, run this node with the "Use Approval" operation and the same request.`
            : " This InGravity server did not return an approval id, so the approval cannot be used from the workflow.";
          throw new NodeOperationError(
            this.getNode(),
            `InGravity requires human approval; the workflow has stopped (risk ${result.risk_score}/100): ${result.reason}${how}`,
            { itemIndex },
          );
        }

        const maxWait = this.getNodeParameter(
          "maxWaitSeconds",
          itemIndex,
          120,
        ) as number;
        const poll = this.getNodeParameter(
          "pollIntervalSeconds",
          itemIndex,
          3,
        ) as number;
        try {
          approvalSummary = await useApproval(call, pending.id, requestBody, {
            maxWaitMs: Math.min(Math.max(maxWait, 1), 900) * 1000,
            pollIntervalMs: Math.min(Math.max(poll, 1), 60) * 1000,
          });
        } catch (error) {
          fail(error);
        }
      }

      outputItems.push({
        ...inputItems[itemIndex],
        json: {
          ...inputItems[itemIndex].json,
          ingravity_check: result,
          ...(approvalSummary ? { ingravity_approval: approvalSummary } : {}),
        },
        pairedItem: { item: itemIndex },
      });
    }

    return [outputItems];
  }
}

// n8n resolves the node class from the file name (InGravity.node.js).
export class InGravity extends InGravityGuard {}
