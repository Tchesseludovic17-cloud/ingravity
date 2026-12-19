   export type Decision = "approved" | "blocked" | "pending_approval";

export interface ActionInput {
  actionType: string;
  amount?: number;
  metadata: Record<string, unknown>;
}

export interface ActionRule {
  action_type: string;
  max_amount?: number;
  action_if_exceeded?: Decision;
  block_at_or_above?: number;
  max_sends?: number;
  send_count_field?: string;
  sensitive_keywords?: string[];
  keyword_field?: string;
  action_if_matched?: Decision;
}

export interface ActionEvaluation {
  decision: Decision;
  reason: string;
  riskScore: number;
  explanation?: string;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function evaluateAction(
  action: ActionInput,
  rule: ActionRule | undefined,
): ActionEvaluation {
  if (!rule) {
    return {
      decision: "pending_approval",
      reason: `No rule matches the action "${action.actionType}"; human approval required by default.`,
      riskScore: 50,
    };
  }

  if (rule.action_if_matched) {
    return {
      decision: rule.action_if_matched,
      reason: `The action type "${action.actionType}" matches a rule that imposes "${rule.action_if_matched}".`,
      riskScore: 100,
    };
  }

  let riskScore = 0;
  const reasons: string[] = [];
  const missingChecks: string[] = [];
  let thresholdExceeded = false;

  if (rule.max_amount !== undefined) {
    if (action.amount === undefined) {
      missingChecks.push(`montant absent (limite : ${rule.max_amount})`);
    } else {
      const amountRisk =
        action.amount <= rule.max_amount
          ? 0
          : rule.max_amount === 0
            ? 100
            : Math.min(
                100,
                Math.ceil(
                  ((action.amount - rule.max_amount) / rule.max_amount) * 100,
                ),
              );
      riskScore = Math.max(riskScore, amountRisk);

      if (
        rule.block_at_or_above !== undefined &&
        action.amount >= rule.block_at_or_above
      ) {
        return {
          decision: "blocked",
          reason: `Amount ${action.amount} reaches the automatic block threshold of ${rule.block_at_or_above}; action blocked.`,
          riskScore,
        };
      }

      if (action.amount > rule.max_amount) {
        thresholdExceeded = true;
        reasons.push(
          `amount ${action.amount} exceeds the limit of ${rule.max_amount}`,
        );
      }
    }
  }

  if (rule.max_sends !== undefined && rule.send_count_field) {
    const sendCount = action.metadata[rule.send_count_field];
    if (
      typeof sendCount !== "number" ||
      !Number.isFinite(sendCount) ||
      sendCount < 0
    ) {
      missingChecks.push(
        `send count missing or invalid (field metadata.${rule.send_count_field})`,
      );
    } else {
      const sendRisk =
        sendCount <= rule.max_sends
          ? 0
          : rule.max_sends === 0
            ? 100
            : Math.min(
                100,
                Math.ceil(((sendCount - rule.max_sends) / rule.max_sends) * 100),
              );
      riskScore = Math.max(riskScore, sendRisk);

      if (sendCount > rule.max_sends) {
        thresholdExceeded = true;
        reasons.push(
          `${sendCount} sends exceed the limit of ${rule.max_sends}`,
        );
      }
    }
  }

  if (rule.sensitive_keywords && rule.keyword_field) {
    const content = action.metadata[rule.keyword_field];
    if (typeof content !== "string") {
      missingChecks.push(
        `content missing or invalid (field metadata.${rule.keyword_field})`,
      );
    } else {
      const normalizedContent = content.toLocaleLowerCase();
      const matchedKeywords = rule.sensitive_keywords.filter((keyword) =>
        normalizedContent.includes(keyword.toLocaleLowerCase()),
      );
      if (matchedKeywords.length > 0) {
        thresholdExceeded = true;
        riskScore = 100;
        reasons.push(
          `sensitive keyword(s) detected: ${matchedKeywords.join(", ")}`,
        );
      }
    }
  }

  if (missingChecks.length > 0) {
    // Un contrôle manquant impose au minimum une validation humaine, mais il ne
    // doit jamais atténuer un blocage déjà établi par un autre contrôle.
    if (thresholdExceeded && rule.action_if_exceeded === "blocked") {
      return {
        decision: "blocked",
        reason: `${sentence(reasons.join("; "))}; incomplete check (${missingChecks.join("; ")}); decision applied: blocked.`,
        riskScore,
      };
    }
    return {
      decision: "pending_approval",
      reason: `Incomplete check: ${missingChecks.join("; ")}; human approval required.`,
      riskScore,
    };
  }

  if (thresholdExceeded) {
    const decision = rule.action_if_exceeded ?? "pending_approval";
    return {
      decision,
      reason: `${sentence(reasons.join("; "))}; decision applied: ${decision}.`,
      riskScore,
    };
  }

  if (rule.max_amount !== undefined) {
    return {
      decision: "approved",
      reason: `Amount is within the configured limit of ${rule.max_amount}.`,
      riskScore,
    };
  }

  if (rule.max_sends !== undefined && rule.send_count_field) {
    return {
      decision: "approved",
      reason: `Send count is within the configured limit of ${rule.max_sends}.`,
      riskScore,
    };
  }

  if (rule.sensitive_keywords?.length) {
    return {
      decision: "approved",
      reason: "No configured sensitive keyword was detected.",
      riskScore,
    };
  }

  return {
    decision: "approved",
    reason: "No configured threshold was exceeded.",
    riskScore,
  };
}
