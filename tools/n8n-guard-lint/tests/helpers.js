'use strict';
const GUARD = 'n8n-nodes-ingravity.inGravityGuard';
const node = (name, type, parameters = {}, extra = {}) => ({ name, type, typeVersion: 1, position: [0, 0], parameters, ...extra });
const guard = (name = 'Guard', parameters = { apiKey: '={{ $env.INGRAVITY_API_KEY }}' }, extra = {}) => node(name, GUARD, parameters, extra);
const webhook = (name = 'Webhook') => node(name, 'n8n-nodes-base.webhook');
const gmailSend = (name = 'Gmail') => node(name, 'n8n-nodes-base.gmail', { operation: 'send' });
// links : [de, vers] (flux principal) ou [de, vers, 'ai_tool']
function wf(nodes, links, extra = {}) {
  const connections = {};
  for (const [from, to, type = 'main'] of links) {
    connections[from] = connections[from] || {};
    connections[from][type] = connections[from][type] || [[]];
    connections[from][type][0].push({ node: to, type, index: 0 });
  }
  return { name: 'Test', nodes, connections, ...extra };
}
module.exports = { GUARD, node, guard, webhook, gmailSend, wf };
