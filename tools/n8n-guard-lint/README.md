# n8n-guard-lint

A small command-line check for **exported n8n workflows**. It fails when a node with side effects (sending email, changing a payment, writing to a database, calling an API with POST/DELETE, running a shell command) can run **without an [InGravity Guard](https://github.com/Tchesseludovic17-cloud/ingravity/tree/main/integrations/n8n-nodes-ingravity) in front of it**.

It exists because a guardrail is only useful if every path goes through it, and n8n will not tell you when someone wires a Send node around it. Keep your workflow JSON in git and run this in CI: the check then survives a refactor or a colleague in a hurry.

No dependencies. Node 18 or later.

## Use

```bash
npx n8n-guard-lint workflows/*.json
cat workflow.json | npx n8n-guard-lint -
```

Export a workflow from n8n (**Download**, or the API) and point the command at the file. Lists of workflows and `{ "data": [...] }` exports work too.

```
examples/unsafe-workflow.json: workflow "Support agent (unsafe)" (4 nodes)
  error   tool-without-guard [Send email]
          The model can call this tool whenever it decides to, and nothing checks the call. Sends or deletes Gmail messages.
          fix: Replace it with a safe variant (for example Create Draft instead of Send), or let the model call a sub-workflow tool whose first node is an InGravity Guard.
  error   unguarded-node [Refund]
          This node can run without passing an InGravity Guard (path: Webhook → AI Agent → Refund). Changes Stripe objects (charges, refunds, customers).
          fix: Put an InGravity Guard on every path that leads here, or use a safe variant.

2 error(s), 0 warning(s) in 1 workflow(s)
```

Exit codes: `0` nothing to report, `1` findings, `2` usage or file error. Options: `--format json`, `--fail-on warning`, `--config file.json`.

## What it checks

| Code | Level | Meaning |
| --- | --- | --- |
| `unguarded-node` | error | A dangerous node is reachable from a trigger on a path that does not pass an effective guard. The message shows the path. |
| `tool-without-guard` | error | A dangerous node is attached to an AI agent as a tool (`ai_tool`). The model decides when to call it, so no guard in the main flow can cover it. |
| `guard-disabled` | error | The guard is disabled. n8n passes the data straight through a disabled node. |
| `guard-continues-on-error` | error | The guard is set to continue on error, so a block or an unreachable API lets the workflow carry on. |
| `guard-hardcoded-key` | warning | The guard's API key is written in the workflow. Use an expression such as `{{ $env.INGRAVITY_API_KEY }}`. |
| `tool-unverified` | warning | An MCP client tool or a sub-workflow tool. What it can do is not visible here. |

A node counts as dangerous when it is in the built-in catalog (Gmail send/reply/delete, Email Send, HTTP Request with a method other than GET/HEAD/OPTIONS, Stripe writes, Postgres/MySQL/MongoDB writes, Google Sheets writes, Slack posts, Execute Command, SSH, and the agent tools for code and HTTP) and its parameters are not provably safe. A missing or expression-based `operation` or `method` counts as dangerous, because it cannot be checked.

## Configuration

```json
{
  "guardNodeTypes": ["my-package.myGuard"],
  "dangerousNodes": {
    "n8n-nodes-community.sendSms": { "always": true, "reason": "Sends an SMS." },
    "n8n-nodes-base.airtable": { "param": "operation", "safe": ["get", "list", "search"], "reason": "Changes Airtable records." }
  },
  "ignoreNodes": ["Internal notification"]
}
```

Rule shapes: `always`, `method`, `safe` (everything else is dangerous), `unsafe` (with `absentIsUnsafe`), and `review` (warning only).

## CI

```yaml
- run: npx n8n-guard-lint workflows/*.json --fail-on warning
```

## Limits (read these)

- It is a **static check**. It proves a Guard node sits on every path, not that the Guard is configured with the right action type, amount or metadata, nor that the InGravity server has a rule for it.
- The catalog is a **starting point**. A node that is not in it is not analyzed. Extend it with `dangerousNodes`.
- It does not open sub-workflows or MCP servers. They are reported as warnings.
- n8n Code and Function nodes can do anything, so they are not in the catalog. Review them yourself, or add them with `always`.
- It cannot stop someone from editing the workflow in n8n after the check passed. Run it on what is deployed.

MIT license.
