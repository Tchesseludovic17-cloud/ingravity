'use strict';

const { GUARD_TYPE, NODE_RULES } = require('./catalog');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isExpression(value) {
  return typeof value === 'string' && value.startsWith('=');
}

/** Les variantes « Tool » des nœuds de base (gmailTool...) se jugent comme le nœud d'origine. */
function baseType(type) {
  return type.startsWith('n8n-nodes-base.') && type.endsWith('Tool') ? type.slice(0, -4) : type;
}

/** Renvoie null (rien à signaler) ou { level: 'danger' | 'review', reason }. */
function classify(node, rules) {
  const rule = rules[node.type] || rules[baseType(node.type)];
  if (!rule) return null;
  const params = node.parameters || {};

  if (rule.review) return { level: 'review', reason: rule.reason };
  if (rule.always) return { level: 'danger', reason: rule.reason };

  if (rule.method) {
    const raw = params.method === undefined ? 'GET' : params.method;
    if (isExpression(raw)) {
      return { level: 'danger', reason: `${rule.reason} The HTTP method is set by an expression, so it cannot be checked.` };
    }
    return SAFE_METHODS.has(String(raw).toUpperCase()) ? null : { level: 'danger', reason: rule.reason };
  }

  if (rule.param) {
    const value = params[rule.param];
    if (rule.safe) {
      if (value === undefined || isExpression(value)) return { level: 'danger', reason: rule.reason };
      return rule.safe.includes(value) ? null : { level: 'danger', reason: rule.reason };
    }
    if (rule.unsafe) {
      if (value === undefined) return rule.absentIsUnsafe ? { level: 'danger', reason: rule.reason } : null;
      if (isExpression(value)) return { level: 'danger', reason: rule.reason };
      return rule.unsafe.includes(value) ? { level: 'danger', reason: rule.reason } : null;
    }
  }
  return null;
}

function buildGraph(workflow) {
  const outgoing = new Map();
  const incomingMain = new Set();
  const toolNodes = new Set();
  const connections = workflow.connections || {};
  for (const [source, byType] of Object.entries(connections)) {
    for (const [type, outputs] of Object.entries(byType || {})) {
      for (const targets of outputs || []) {
        for (const target of targets || []) {
          if (type === 'main') {
            if (!outgoing.has(source)) outgoing.set(source, new Set());
            outgoing.get(source).add(target.node);
            incomingMain.add(target.node);
          } else if (type === 'ai_tool') {
            toolNodes.add(source);
          }
        }
      }
    }
  }
  return { outgoing, incomingMain, toolNodes };
}

function permissiveOnError(node) {
  return node.continueOnFail === true || node.onError === 'continueRegularOutput' || node.onError === 'continueErrorOutput';
}

function lintWorkflow(workflow, options = {}) {
  const rules = { ...NODE_RULES, ...(options.dangerousNodes || {}) };
  const guardTypes = new Set([GUARD_TYPE, ...(options.guardNodeTypes || [])]);
  const ignored = new Set(options.ignoreNodes || []);
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const { outgoing, incomingMain, toolNodes } = buildGraph(workflow);
  const findings = [];
  const add = (level, code, node, message, fix) => {
    if (node && ignored.has(node.name)) return;
    findings.push({ level, code, node: node ? node.name : null, message, fix });
  };

  // 1) Qualité des gardes
  const effectiveGuards = new Set();
  for (const node of nodes) {
    if (!guardTypes.has(node.type)) continue;
    let effective = true;
    if (node.disabled) {
      effective = false;
      add('error', 'guard-disabled', node, 'This InGravity Guard is disabled. n8n skips a disabled node and passes the data through, so it protects nothing.', 'Enable the node.');
    }
    if (permissiveOnError(node)) {
      effective = false;
      add('error', 'guard-continues-on-error', node, 'This InGravity Guard is set to continue when it fails. A blocked action or an unreachable InGravity API would let the workflow carry on.', 'Set "On Error" to "Stop Workflow" (and turn off "Continue On Fail").');
    }
    const key = node.parameters && node.parameters.apiKey;
    if (typeof key === 'string' && key.length > 0 && !isExpression(key)) {
      add('warning', 'guard-hardcoded-key', node, 'The API key is written in the workflow itself. Anyone who can read or export the workflow can read it.', 'Use an expression such as {{ $env.INGRAVITY_API_KEY }}.');
    }
    if (effective) effectiveGuards.add(node.name);
  }

  // 2) Outils exposés à un modèle (ai_tool) : aucun garde du flux principal ne peut les couvrir
  for (const name of toolNodes) {
    const node = byName.get(name);
    if (!node || node.disabled) continue;
    const verdict = classify(node, rules);
    if (!verdict) continue;
    if (verdict.level === 'danger') {
      add('error', 'tool-without-guard', node, `The model can call this tool whenever it decides to, and nothing checks the call. ${verdict.reason}`, 'Replace it with a safe variant (for example Create Draft instead of Send), or let the model call a sub-workflow tool whose first node is an InGravity Guard.');
    } else {
      add('warning', 'tool-unverified', node, verdict.reason, 'Check it by hand.');
    }
  }

  // 3) Nœuds dangereux du flux principal accessibles sans garde effectif
  const entries = nodes.filter((n) => !incomingMain.has(n.name) && !toolNodes.has(n.name)).map((n) => n.name);
  const parent = new Map();
  const seen = new Set();
  const queue = [];
  for (const entry of entries) {
    if (!seen.has(entry)) { seen.add(entry); parent.set(entry, null); queue.push(entry); }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    if (effectiveGuards.has(current)) continue; // un garde effectif arrête le chemin
    for (const next of outgoing.get(current) || []) {
      if (!seen.has(next)) { seen.add(next); parent.set(next, current); queue.push(next); }
    }
  }
  for (const node of nodes) {
    if (toolNodes.has(node.name) || node.disabled || !seen.has(node.name)) continue;
    const verdict = classify(node, rules);
    if (!verdict || verdict.level !== 'danger') continue;
    const path = [];
    for (let cur = node.name; cur !== null && cur !== undefined; cur = parent.get(cur)) path.unshift(cur);
    add('error', 'unguarded-node', node, `This node can run without passing an InGravity Guard (path: ${path.join(' → ')}). ${verdict.reason}`, 'Put an InGravity Guard on every path that leads here, or use a safe variant.');
  }
  return findings;
}

/** Accepte un workflow, un tableau de workflows, ou { data: [...] }. */
function normalize(json) {
  if (Array.isArray(json)) return json;
  if (json && Array.isArray(json.nodes)) return [json];
  if (json && Array.isArray(json.data)) return json.data;
  throw new Error('This does not look like an n8n workflow export (no "nodes" list).');
}

function lint(json, options = {}) {
  return normalize(json).map((workflow, index) => ({
    name: workflow.name || `workflow ${index + 1}`,
    nodeCount: Array.isArray(workflow.nodes) ? workflow.nodes.length : 0,
    findings: lintWorkflow(workflow, options),
  }));
}

module.exports = { lint, lintWorkflow, classify, normalize, GUARD_TYPE };
