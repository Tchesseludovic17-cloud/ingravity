'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { webhook, gmailSend, guard, wf } = require('./helpers');

const bin = path.join(__dirname, '..', 'bin', 'n8n-guard-lint.js');
const dir = mkdtempSync(path.join(tmpdir(), 'lint-'));
const write = (name, content) => { const p = path.join(dir, name); writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content)); return p; };
const run = (args, input) => spawnSync('node', [bin, ...args], { encoding: 'utf8', input });

const bad = write('bad.json', wf([webhook(), gmailSend()], [['Webhook', 'Gmail']]));
const good = write('good.json', wf([webhook(), guard(), gmailSend()], [['Webhook', 'Guard'], ['Guard', 'Gmail']]));
const warnOnly = write('warn.json', wf([webhook(), guard('Guard', { apiKey: 'plain' }), gmailSend()], [['Webhook', 'Guard'], ['Guard', 'Gmail']]));

test('workflow non protégé : code 1 et rapport lisible', () => {
  const r = run([bad]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /unguarded-node \[Gmail\]/);
  assert.match(r.stdout, /1 error\(s\)/);
});

test('workflow protégé : code 0', () => {
  const r = run([good]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /ok/);
});

test('avertissement seul : code 0 par défaut, code 1 avec --fail-on warning', () => {
  assert.equal(run([warnOnly]).status, 0);
  assert.equal(run([warnOnly, '--fail-on', 'warning']).status, 1);
});

test('--format json : sortie exploitable par une machine', () => {
  const r = run([bad, '--format', 'json']);
  const out = JSON.parse(r.stdout);
  assert.equal(out.errors, 1);
  assert.equal(out.workflows[0].findings[0].code, 'unguarded-node');
});

test('lecture sur l\'entrée standard avec -', () => {
  const r = run(['-'], JSON.stringify(wf([webhook(), gmailSend()], [['Webhook', 'Gmail']])));
  assert.equal(r.status, 1);
});

test('plusieurs fichiers : un seul fichier fautif suffit pour échouer', () => {
  assert.equal(run([good, bad]).status, 1);
  assert.equal(run([good, good]).status, 0);
});

test('--config : nœud dangereux ajouté par l\'utilisateur', () => {
  const sms = write('sms.json', wf([webhook(), { name: 'Sms', type: 'n8n-nodes-community.sendSms', typeVersion: 1, position: [0, 0], parameters: {} }], [['Webhook', 'Sms']]));
  assert.equal(run([sms]).status, 0);
  const cfg = write('cfg.json', { dangerousNodes: { 'n8n-nodes-community.sendSms': { always: true, reason: 'Sends an SMS.' } } });
  assert.equal(run([sms, '--config', cfg]).status, 1);
});

test('erreurs d\'usage : code 2', () => {
  assert.equal(run([]).status, 2);
  assert.equal(run([path.join(dir, 'absent.json')]).status, 2);
  assert.equal(run([write('broken.json', '{ nope')]).status, 2);
  assert.equal(run([write('notwf.json', { hello: 1 })]).status, 2);
  assert.equal(run([bad, '--format', 'xml']).status, 2);
  assert.equal(run([bad, '--wat']).status, 2);
});

test('--help et --version : code 0', () => {
  assert.equal(run(['--help']).status, 0);
  assert.match(run(['--version']).stdout, /^\d+\.\d+\.\d+/);
});
