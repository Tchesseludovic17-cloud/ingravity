import type { DurableRuleProposal } from "../services/rule-management";
import type { StoredAction } from "../repositories/action-repository";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderApprovalChoicePage(
  action: StoredAction & { id: number },
  proposal: DurableRuleProposal | undefined,
): string {
  const explanation = action.explanation
    ? `<p><strong>Advisor:</strong> ${escapeHtml(action.explanation)}</p>`
    : `<p><strong>Advisor:</strong> no local explanation is available.</p>`;
  const durable = proposal
    ? `<form method="post" action="/actions/${action.id}/decision">
         <input type="hidden" name="decision" value="approved">
         <input type="hidden" name="approval_scope" value="durable">
         <button type="submit">Propose a lasting change</button>
       </form>`
    : `<p>The engine cannot propose a lasting change for this action.</p>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Advisor — confirmation</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#172033}section{padding:24px;border:1px solid #d9e1ed;border-radius:12px;background:#fff}body{background:#f5f7fb}button{border:0;border-radius:7px;padding:10px 14px;margin:8px 8px 0 0;font-weight:700;cursor:pointer}.once{background:#e6f6ed;color:#176b43}.durable{background:#fff3d6;color:#8a5700}a{color:#3157c8}</style></head>
<body><section><p>InGravity Advisor</p><h1>Before the manual approval</h1>
<p>The action <strong>${escapeHtml(action.actionType)}</strong> is currently <strong>${escapeHtml(action.decision)}</strong>.</p>
${explanation}
<h2>Is this approval a one-off or a lasting change?</h2>
<p>A one-off approval does not change the rules. A lasting approval only produces a separate proposal that you must confirm explicitly.</p>
<form method="post" action="/actions/${action.id}/decision"><input type="hidden" name="decision" value="approved"><input type="hidden" name="approval_scope" value="exceptional"><button class="once" type="submit">One-off, this time only</button></form>
${durable}<p><a href="/">Back to actions</a></p></section></body></html>`;
}

export function renderDurableProposalPage(
  action: StoredAction & { id: number },
  proposal: DurableRuleProposal,
): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Advisor — proposal</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#172033;background:#f5f7fb}section{padding:24px;border:1px solid #d9e1ed;border-radius:12px;background:#fff}button{border:0;border-radius:7px;padding:10px 14px;background:#3157c8;color:#fff;font-weight:700;cursor:pointer}</style></head><body><section><p>InGravity Advisor</p><h1>Confirm the lasting change</h1><p>The rules engine has not been changed yet.</p><p><strong>Proposal:</strong> ${escapeHtml(proposal.summary)}</p><pre>${escapeHtml(JSON.stringify(proposal.proposedRule, null, 2))}</pre><form method="post" action="/actions/${action.id}/decision"><input type="hidden" name="decision" value="approved"><input type="hidden" name="approval_scope" value="durable"><input type="hidden" name="confirm_rule_change" value="yes"><button type="submit">Confirm and apply to rules.json</button></form><p><a href="/">Cancel</a></p></section></body></html>`;
}
