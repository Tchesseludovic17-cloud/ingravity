import type { Agent, AgentEvent, KillSwitchState } from "../repositories/agent-repository";

export interface AgentsPageData {
  agents: Agent[];
  events: AgentEvent[];
  killSwitch: KillSwitchState;
  notice?: string;
  newToken?: { name: string; token: string };
}

const dateFormatter = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? escapeHtml(iso) : dateFormatter.format(date);
}

function agentControls(agent: Agent): string {
  const button = (action: string, label: string, cls: string): string =>
    `<form method="post" action="/agents/${escapeHtml(agent.id)}/${action}"><button class="button ${cls}" type="submit">${label}</button></form>`;
  if (agent.status === "active") return `<div class="controls">${button("suspend", "Suspend", "button-soft")}${button("revoke", "Revoke", "button-danger")}</div>`;
  if (agent.status === "suspended") return `<div class="controls">${button("resume", "Resume", "button-soft")}${button("revoke", "Revoke", "button-danger")}</div>`;
  return "—";
}

function agentRow(agent: Agent): string {
  return `<tr>
      <td class="strong">${escapeHtml(agent.name)}<div class="muted mono">${escapeHtml(agent.id)}</div></td>
      <td><span class="status status-${agent.status}">${agent.status}</span>${agent.statusReason ? `<div class="muted">${escapeHtml(agent.statusReason)}</div>` : ""}</td>
      <td>${formatDate(agent.createdAt)}</td>
      <td>${agentControls(agent)}</td>
    </tr>`;
}

function eventRow(event: AgentEvent): string {
  return `<tr>
      <td>${formatDate(event.createdAt)}</td>
      <td class="strong">${escapeHtml(event.event.replaceAll("_", " "))}</td>
      <td>${event.agentName ? escapeHtml(event.agentName) : "—"}</td>
      <td>${event.detail ? escapeHtml(event.detail) : "—"}</td>
    </tr>`;
}

export function renderAgentsPage(data: AgentsPageData): string {
  const { agents, events, killSwitch, notice, newToken } = data;
  const tokenBox = newToken
    ? `<section class="section token-box" role="status">
        <h2>Token for ${escapeHtml(newToken.name)}</h2>
        <p>Copy it now. It is shown only once and cannot be recovered.</p>
        <p class="token mono">${escapeHtml(newToken.token)}</p>
        <p class="muted">Use it as the <span class="mono">X-API-Key</span> header of this agent.</p>
      </section>`
    : "";
  const noticeBox = notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : "";

  const killSection = killSwitch.active
    ? `<section class="section kill kill-on" aria-labelledby="kill-heading">
        <h2 id="kill-heading">Global kill switch: ON</h2>
        <p>Every action is blocked, for every agent and every key.${killSwitch.reason ? ` Reason: ${escapeHtml(killSwitch.reason)}` : ""}</p>
        <form method="post" action="/kill-switch"><input type="hidden" name="active" value="off"><button class="button" type="submit">Turn off</button></form>
      </section>`
    : `<section class="section kill" aria-labelledby="kill-heading">
        <h2 id="kill-heading">Global kill switch: off</h2>
        <p>Blocks every action from every agent immediately.</p>
        <form method="post" action="/kill-switch" class="inline-form">
          <input type="hidden" name="active" value="on">
          <input name="reason" type="text" maxlength="200" placeholder="Reason (optional)" aria-label="Reason">
          <button class="button button-danger" type="submit">Turn on</button>
        </form>
      </section>`;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="icon" href="data:,">
    <title>InGravity — Agents</title>
    <style>
      :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: #172033; background: #f5f7fb; }
      * { box-sizing: border-box; }
      body { margin: 0; min-width: 320px; }
      main { width: min(1100px, calc(100% - 40px)); margin: 48px auto; }
      .eyebrow { margin: 0 0 8px; color: #52627a; font-size: 13px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
      h1 { margin: 0; color: #101828; font-size: clamp(26px, 4vw, 34px); letter-spacing: -.03em; }
      h2 { margin: 0 0 8px; font-size: 18px; }
      .intro { margin: 8px 0 0; color: #52627a; font-size: 15px; }
      .page-nav { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
      .page-nav a { display: inline-flex; align-items: center; min-height: 38px; padding: 0 13px; border: 1px solid #d9e1ed; border-radius: 8px; color: #344b74; background: #fff; font-size: 14px; font-weight: 650; text-decoration: none; }
      .page-nav a[aria-current="page"] { color: #fff; border-color: #3157c8; background: #3157c8; }
      .section { margin-top: 22px; padding: 22px; border: 1px solid #e0e6ef; border-radius: 12px; background: #fff; box-shadow: 0 8px 24px rgb(22 34 51 / 5%); }
      .kill-on { border-color: #f0b4b4; background: #fff5f5; }
      .token-box { border-color: #b7d7c4; background: #f3fbf6; }
      .token { padding: 12px; border-radius: 8px; background: #fff; border: 1px solid #cfe5d8; word-break: break-all; }
      .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
      .muted { color: #6b7a90; font-size: 13px; margin-top: 3px; }
      .notice { margin: 18px 0 0; padding: 12px 14px; border: 1px solid #f0d9a8; border-radius: 8px; background: #fff8e8; color: #6b4a00; }
      .table-shell { overflow-x: auto; margin-top: 22px; border: 1px solid #e0e6ef; border-radius: 12px; background: #fff; box-shadow: 0 8px 24px rgb(22 34 51 / 5%); }
      table { width: 100%; border-collapse: collapse; text-align: left; }
      th, td { padding: 14px 18px; border-bottom: 1px solid #edf0f5; vertical-align: top; }
      th { background: #f9fafc; color: #52627a; font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; white-space: nowrap; }
      td { color: #263449; font-size: 14px; }
      tbody tr:last-child td { border-bottom: 0; }
      .strong { font-weight: 600; }
      .status { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
      .status-active { background: #e4f5ea; color: #1b6b3a; }
      .status-suspended { background: #fff1cf; color: #7a5200; }
      .status-revoked { background: #fde7e7; color: #9a1f1f; }
      .controls { display: flex; flex-wrap: wrap; gap: 8px; }
      .controls form { margin: 0; }
      .inline-form { display: flex; flex-wrap: wrap; gap: 10px; }
      input[type="text"] { flex: 1 1 220px; min-height: 40px; padding: 0 12px; border: 1px solid #c5cfdd; border-radius: 8px; font-size: 16px; }
      .button { min-height: 40px; padding: 0 14px; border: 0; border-radius: 8px; background: #3157c8; color: #fff; font-weight: 700; cursor: pointer; font-size: 14px; }
      .button-soft { background: #e9eefb; color: #27418f; }
      .button-danger { background: #c62828; color: #fff; }
      .empty { color: #6b7a90; padding: 18px; }
    </style>
  </head>
  <body>
    <main>
      <header>
        <p class="eyebrow">InGravity</p>
        <h1>Agents</h1>
        <p class="intro">Give each agent its own token, then suspend or revoke it in one click.</p>
        <nav class="page-nav" aria-label="Main navigation">
          <a href="/">Actions</a>
          <a href="/rules">Rules</a>
          <a href="/agents" aria-current="page">Agents</a>
        </nav>
      </header>
      ${noticeBox}
      ${tokenBox}
      ${killSection}
      <section class="section" aria-labelledby="create-heading">
        <h2 id="create-heading">New agent</h2>
        <form method="post" action="/agents" class="inline-form">
          <input name="name" type="text" maxlength="63" required autocomplete="off" placeholder="e.g. billing-bot" aria-label="Agent name">
          <button class="button" type="submit">Create agent</button>
        </form>
      </section>
      <div class="table-shell">
        <table>
          <thead><tr><th scope="col">Agent</th><th scope="col">Status</th><th scope="col">Created (UTC)</th><th scope="col">Controls</th></tr></thead>
          <tbody>${agents.length === 0 ? `<tr><td colspan="4" class="empty">No agents yet. Requests made with the main API key are not tied to an agent.</td></tr>` : agents.map(agentRow).join("")}</tbody>
        </table>
      </div>
      <div class="table-shell">
        <table>
          <thead><tr><th scope="col">When (UTC)</th><th scope="col">Event</th><th scope="col">Agent</th><th scope="col">Detail</th></tr></thead>
          <tbody>${events.length === 0 ? `<tr><td colspan="4" class="empty">No events yet.</td></tr>` : events.map(eventRow).join("")}</tbody>
        </table>
      </div>
    </main>
  </body>
</html>`;
}
