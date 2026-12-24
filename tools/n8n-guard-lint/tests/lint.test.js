'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { lint, classify } = require('../src/lint');
const { node, guard, webhook, gmailSend, wf } = require('./helpers');

const codes = (workflow, options) => lint(workflow, options)[0].findings.map((f) => `${f.level}:${f.code}${f.node ? `:${f.node}` : ''}`);

test('flux protégé : webhook → garde → Gmail Send : rien à signaler', () => {
  const w = wf([webhook(), guard(), gmailSend()], [['Webhook', 'Guard'], ['Guard', 'Gmail']]);
  assert.deepEqual(codes(w), []);
});

test('flux non protégé : Gmail Send atteint sans garde → erreur avec le chemin', () => {
  const w = wf([webhook(), gmailSend()], [['Webhook', 'Gmail']]);
  assert.deepEqual(codes(w), ['error:unguarded-node:Gmail']);
  assert.match(lint(w)[0].findings[0].message, /Webhook → Gmail/);
});

test('le garde ne couvre pas une branche parallèle', () => {
  const w = wf([webhook(), guard(), gmailSend(), node('Other', 'n8n-nodes-base.set')], [['Webhook', 'Guard'], ['Guard', 'Gmail'], ['Webhook', 'Other'], ['Other', 'Gmail']]);
  assert.deepEqual(codes(w), ['error:unguarded-node:Gmail']);
});

test('le garde placé APRÈS le nœud dangereux ne protège pas', () => {
  const w = wf([webhook(), gmailSend(), guard()], [['Webhook', 'Gmail'], ['Gmail', 'Guard']]);
  assert.deepEqual(codes(w), ['error:unguarded-node:Gmail']);
});

test('plusieurs gardes en chaîne et nœuds intermédiaires : protégé', () => {
  const w = wf([webhook(), node('Set', 'n8n-nodes-base.set'), guard(), node('Wait', 'n8n-nodes-base.wait'), gmailSend()], [['Webhook', 'Set'], ['Set', 'Guard'], ['Guard', 'Wait'], ['Wait', 'Gmail']]);
  assert.deepEqual(codes(w), []);
});

test('garde désactivé : erreur sur le garde ET sur le nœud qu\'il ne protège plus', () => {
  const w = wf([webhook(), guard('Guard', undefined, { disabled: true }), gmailSend()], [['Webhook', 'Guard'], ['Guard', 'Gmail']]);
  assert.deepEqual(codes(w).sort(), ['error:guard-disabled:Guard', 'error:unguarded-node:Gmail']);
});

test('garde qui continue en cas d\'erreur (onError ou continueOnFail) : contournable', () => {
  for (const extra of [{ onError: 'continueRegularOutput' }, { onError: 'continueErrorOutput' }, { continueOnFail: true }]) {
    const w = wf([webhook(), guard('Guard', undefined, extra), gmailSend()], [['Webhook', 'Guard'], ['Guard', 'Gmail']]);
    assert.deepEqual(codes(w).sort(), ['error:guard-continues-on-error:Guard', 'error:unguarded-node:Gmail'], JSON.stringify(extra));
  }
  const ok = wf([webhook(), guard('Guard', undefined, { onError: 'stopWorkflow' }), gmailSend()], [['Webhook', 'Guard'], ['Guard', 'Gmail']]);
  assert.deepEqual(codes(ok), []);
});

test('clé API écrite en clair dans le workflow : avertissement ; expression ou vide : rien', () => {
  const w = wf([webhook(), guard('Guard', { apiKey: 'ig_agent_abc123' }), gmailSend()], [['Webhook', 'Guard'], ['Guard', 'Gmail']]);
  assert.deepEqual(codes(w), ['warning:guard-hardcoded-key:Guard']);
  assert.ok(!JSON.stringify(lint(w)).includes('ig_agent_abc123'), 'le rapport ne doit pas recopier la clé');
});

test('Gmail : brouillon sûr, envoi dangereux, opération absente = dangereuse, expression = dangereuse', () => {
  const g = (parameters) => node('Gmail', 'n8n-nodes-base.gmail', parameters);
  assert.equal(classify(g({ resource: 'draft', operation: 'create' }), require('../src/catalog').NODE_RULES), null);
  for (const p of [{ operation: 'send' }, { operation: 'reply' }, {}, { operation: '={{ $json.op }}' }]) {
    assert.equal(classify(g(p), require('../src/catalog').NODE_RULES).level, 'danger', JSON.stringify(p));
  }
});

test('HTTP Request : GET sûr ; POST/DELETE dangereux ; méthode par expression dangereuse', () => {
  const rules = require('../src/catalog').NODE_RULES;
  const h = (parameters) => node('Http', 'n8n-nodes-base.httpRequest', parameters);
  assert.equal(classify(h({}), rules), null);
  assert.equal(classify(h({ method: 'get' }), rules), null);
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', '={{ $json.m }}']) assert.equal(classify(h({ method: m }), rules).level, 'danger', m);
});

test('base de données : select sûr, le reste dangereux', () => {
  const rules = require('../src/catalog').NODE_RULES;
  const p = (operation) => node('Db', 'n8n-nodes-base.postgres', operation === undefined ? {} : { operation });
  assert.equal(classify(p('select'), rules), null);
  for (const op of ['executeQuery', 'insert', 'delete', undefined]) assert.equal(classify(p(op), rules).level, 'danger', String(op));
});

test('outil exposé au modèle (ai_tool) : erreur, aucun garde du flux principal ne peut le couvrir', () => {
  const w = wf([webhook(), guard(), node('Agent', '@n8n/n8n-nodes-langchain.agent'), node('Send mail', 'n8n-nodes-base.gmailTool', { operation: 'send' })], [['Webhook', 'Guard'], ['Guard', 'Agent'], ['Send mail', 'Agent', 'ai_tool']]);
  assert.deepEqual(codes(w), ['error:tool-without-guard:Send mail']);
});

test('outil sûr (brouillon) exposé au modèle : rien', () => {
  const w = wf([webhook(), node('Agent', '@n8n/n8n-nodes-langchain.agent'), node('Draft', 'n8n-nodes-base.gmailTool', { operation: 'getAll' })], [['Webhook', 'Agent'], ['Draft', 'Agent', 'ai_tool']]);
  assert.deepEqual(codes(w), []);
});

test('outils à vérifier à la main : MCP client et sous-workflow → avertissement', () => {
  const w = wf([webhook(), node('Agent', '@n8n/n8n-nodes-langchain.agent'), node('MCP', '@n8n/n8n-nodes-langchain.mcpClientTool'), node('Sub', '@n8n/n8n-nodes-langchain.toolWorkflow')], [['Webhook', 'Agent'], ['MCP', 'Agent', 'ai_tool'], ['Sub', 'Agent', 'ai_tool']]);
  assert.deepEqual(codes(w).sort(), ['warning:tool-unverified:MCP', 'warning:tool-unverified:Sub']);
});

test('outil de code et outil HTTP en écriture : erreurs', () => {
  const w = wf([webhook(), node('Agent', '@n8n/n8n-nodes-langchain.agent'), node('Code', '@n8n/n8n-nodes-langchain.toolCode'), node('Http', '@n8n/n8n-nodes-langchain.toolHttpRequest', { method: 'POST' }), node('Read', '@n8n/n8n-nodes-langchain.toolHttpRequest', { method: 'GET' })], [['Webhook', 'Agent'], ['Code', 'Agent', 'ai_tool'], ['Http', 'Agent', 'ai_tool'], ['Read', 'Agent', 'ai_tool']]);
  assert.deepEqual(codes(w).sort(), ['error:tool-without-guard:Code', 'error:tool-without-guard:Http']);
});

test('nœud dangereux désactivé : ignoré', () => {
  const w = wf([webhook(), { ...gmailSend(), disabled: true }], [['Webhook', 'Gmail']]);
  assert.deepEqual(codes(w), []);
});

test('cycle dans le flux : pas de boucle infinie', () => {
  const w = wf([webhook(), node('A', 'n8n-nodes-base.set'), node('B', 'n8n-nodes-base.set'), gmailSend()], [['Webhook', 'A'], ['A', 'B'], ['B', 'A'], ['B', 'Gmail']]);
  assert.deepEqual(codes(w), ['error:unguarded-node:Gmail']);
});

test('configuration : type de garde supplémentaire, nœud dangereux ajouté, nœud ignoré', () => {
  const custom = node('Custom', 'n8n-nodes-community.sendSms', { to: '1' });
  const base = wf([webhook(), custom], [['Webhook', 'Custom']]);
  assert.deepEqual(codes(base), []); // inconnu du catalogue : non analysé
  const options = { dangerousNodes: { 'n8n-nodes-community.sendSms': { always: true, reason: 'Sends an SMS.' } } };
  assert.deepEqual(codes(base, options), ['error:unguarded-node:Custom']);
  assert.deepEqual(codes(base, { ...options, ignoreNodes: ['Custom'] }), []);
  const guarded = wf([webhook(), node('MyGuard', 'my.guard'), custom], [['Webhook', 'MyGuard'], ['MyGuard', 'Custom']]);
  assert.deepEqual(codes(guarded, { ...options, guardNodeTypes: ['my.guard'] }), []);
});

test('formats d\'export : un workflow, une liste, { data: [...] } ; sinon erreur claire', () => {
  const w = wf([webhook(), gmailSend()], [['Webhook', 'Gmail']]);
  assert.equal(lint(w).length, 1);
  assert.equal(lint([w, w]).length, 2);
  assert.equal(lint({ data: [w] }).length, 1);
  assert.throws(() => lint({ hello: 'world' }), /does not look like an n8n workflow/);
});

test('workflow vide ou sans connexions : pas d\'erreur', () => {
  assert.deepEqual(codes({ name: 'x', nodes: [] }), []);
  assert.deepEqual(codes({ name: 'x', nodes: [gmailSend()] }), ['error:unguarded-node:Gmail']); // un nœud isolé est un point d'entrée non protégé
});
