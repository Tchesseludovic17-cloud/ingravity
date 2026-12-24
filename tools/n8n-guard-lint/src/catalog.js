'use strict';

// Type de nœud InGravity Guard (voir integrations/n8n-nodes-ingravity).
const GUARD_TYPE = 'n8n-nodes-ingravity.inGravityGuard';

/**
 * Catalogue de départ : nœuds qui ont des effets de bord.
 *   always        : toujours dangereux
 *   method        : dangereux si la méthode HTTP n'est pas GET/HEAD/OPTIONS
 *   safe          : opérations sûres ; tout le reste (ou une valeur inconnue) est dangereux
 *   unsafe        : opérations dangereuses ; absentIsUnsafe : l'absence de valeur l'est aussi
 *   review        : ne peut pas être jugé automatiquement (avertissement)
 * Un nœud absent de ce catalogue n'est PAS analysé : voir « dangerousNodes » dans la configuration.
 */
const NODE_RULES = {
  'n8n-nodes-base.emailSend': { always: true, reason: 'Sends an email.' },
  'n8n-nodes-base.gmail': {
    param: 'operation',
    unsafe: ['send', 'reply', 'delete', 'sendAndWait'],
    absentIsUnsafe: true,
    reason: 'Sends or deletes Gmail messages.',
  },
  'n8n-nodes-base.httpRequest': {
    method: true,
    reason: 'Calls an external API with a method that can change data.',
  },
  'n8n-nodes-base.stripe': { param: 'operation', safe: ['get', 'getAll'], reason: 'Changes Stripe objects (charges, refunds, customers).' },
  'n8n-nodes-base.postgres': { param: 'operation', safe: ['select'], reason: 'Writes to or runs free-form SQL on a database.' },
  'n8n-nodes-base.mySql': { param: 'operation', safe: ['select'], reason: 'Writes to or runs free-form SQL on a database.' },
  'n8n-nodes-base.mongoDb': { param: 'operation', safe: ['find', 'aggregate'], reason: 'Writes to a database.' },
  'n8n-nodes-base.googleSheets': { param: 'operation', safe: ['read'], reason: 'Changes a spreadsheet.' },
  'n8n-nodes-base.slack': {
    param: 'operation',
    safe: ['get', 'getAll', 'history', 'search', 'getPermalink'],
    reason: 'Posts to or changes Slack.',
  },
  'n8n-nodes-base.executeCommand': { always: true, reason: 'Runs a shell command.' },
  'n8n-nodes-base.ssh': { always: true, reason: 'Runs commands on a remote machine.' },
  '@n8n/n8n-nodes-langchain.toolCode': { always: true, reason: 'Runs arbitrary code chosen by the model.' },
  '@n8n/n8n-nodes-langchain.toolHttpRequest': {
    method: true,
    reason: 'Lets the model call an external API with a method that can change data.',
  },
  '@n8n/n8n-nodes-langchain.mcpClientTool': {
    review: true,
    reason: 'Exposes tools of an MCP server to the model. What they can do is not visible in this workflow.',
  },
  '@n8n/n8n-nodes-langchain.toolWorkflow': {
    review: true,
    reason: 'Lets the model run another workflow. That workflow is not checked here: make sure it starts with an InGravity Guard.',
  },
};

module.exports = { GUARD_TYPE, NODE_RULES };
