#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { lint } = require('../src/lint');
const pkg = require('../package.json');

const HELP = `n8n-guard-lint ${pkg.version}

Usage: n8n-guard-lint <workflow.json...> [options]
       cat workflow.json | n8n-guard-lint -

Options:
  --config <file>        JSON file: { "guardNodeTypes": [], "dangerousNodes": {}, "ignoreNodes": [] }
  --format text|json     Output format (default: text)
  --fail-on error|warning  Exit with code 1 from this level (default: error)
  -h, --help             Show this help
  -v, --version          Show the version

Exit codes: 0 nothing to report, 1 findings, 2 usage or file error.`;

function fail(message) {
  process.stderr.write(`n8n-guard-lint: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const args = { files: [], format: 'text', failOn: 'error', config: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { process.stdout.write(`${HELP}\n`); process.exit(0); }
    else if (a === '-v' || a === '--version') { process.stdout.write(`${pkg.version}\n`); process.exit(0); }
    else if (a === '--config') args.config = argv[++i];
    else if (a === '--format') args.format = argv[++i];
    else if (a === '--fail-on') args.failOn = argv[++i];
    else if (a.startsWith('--')) fail(`unknown option ${a}`);
    else args.files.push(a);
  }
  if (!['text', 'json'].includes(args.format)) fail('--format must be text or json');
  if (!['error', 'warning'].includes(args.failOn)) fail('--fail-on must be error or warning');
  if (args.files.length === 0) fail('give at least one workflow file (or - for stdin). Use --help.');
  return args;
}

function readJson(path) {
  let text;
  try { text = path === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path, 'utf8'); }
  catch (error) { fail(`cannot read ${path}: ${error.message}`); }
  try { return JSON.parse(text); }
  catch (error) { return fail(`${path} is not valid JSON: ${error.message}`); }
}

const args = parseArgs(process.argv.slice(2));
const options = args.config ? readJson(args.config) : {};
const results = [];
for (const file of args.files) {
  let reports;
  try { reports = lint(readJson(file), options); }
  catch (error) { fail(`${file}: ${error.message}`); }
  for (const report of reports) results.push({ file, ...report });
}

const all = results.flatMap((r) => r.findings);
const errors = all.filter((f) => f.level === 'error').length;
const warnings = all.filter((f) => f.level === 'warning').length;

if (args.format === 'json') {
  process.stdout.write(`${JSON.stringify({ errors, warnings, workflows: results }, null, 2)}\n`);
} else {
  for (const r of results) {
    process.stdout.write(`${r.file}: workflow "${r.name}" (${r.nodeCount} nodes)\n`);
    if (r.findings.length === 0) process.stdout.write('  ok\n');
    for (const f of r.findings) {
      process.stdout.write(`  ${f.level.padEnd(7)} ${f.code}${f.node ? ` [${f.node}]` : ''}\n          ${f.message}\n          fix: ${f.fix}\n`);
    }
  }
  process.stdout.write(`\n${errors} error(s), ${warnings} warning(s) in ${results.length} workflow(s)\n`);
}
process.exit(errors > 0 || (args.failOn === 'warning' && warnings > 0) ? 1 : 0);
