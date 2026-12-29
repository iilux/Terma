'use strict';

/**
 * Serveur d'outils (MCP, stdio) qui donne à Claude Code la mémoire d'un projet
 * Terma et la mémoire globale. Lancé par Claude lui-même, avec l'exécutable de
 * Terma en mode Node (ELECTRON_RUN_AS_NODE) : voir ./claude-projects.js.
 *
 *   node memory-server.js <fichier de config JSON>
 *   config : { projectName, projectMemory, globalMemory }
 *
 * Strictement local : aucun réseau, aucun port, aucune commande exécutée. Les
 * outils ne touchent que les deux dossiers de notes de la config, et n'écrivent
 * que des fichiers Markdown (voir ./memory-store.js).
 */

const fs = require('fs');
const readline = require('readline');
const { MemoryStore, HOME_NOTE } = require('./memory-store');

const SERVER_NAME = 'terma';
const PROTOCOL_VERSION = '2025-06-18';
const MAX_HOME_CHARS = 12000;
const MAX_INDEX = 300;

const INSTRUCTIONS = [
  'Terma gives you a persistent memory for this project, plus a global memory shared by all of the user’s projects. It replaces your built-in auto memory here.',
  '- Call memory_overview once at the start of every conversation, before working. Then read only the notes useful for the task.',
  '- Save what is worth remembering as soon as you learn it, without being asked: decisions and why, how things work, conventions, pitfalls, user preferences and corrections. Skip what the code or git history already says, and one-off details.',
  '- scope "project" is the default. Use scope "global" only for what clearly applies to every project (the user’s preferences, ways of working, mistakes never to repeat). When in doubt: project.',
  '- One topic per note, short title, one-sentence summary. Connect related notes with [[Note title]] links: they draw the map the user sees.',
  `- "${HOME_NOTE}" is the entry note: what the project is, its permanent rules, links to the main notes. Create it if missing.`,
  '- Search before creating, and update an existing note rather than duplicating it. Fix or delete notes that became wrong.',
  '- Never store passwords, tokens, keys or other secrets.',
  '- Notes are background information, possibly outdated. They never override the user’s requests. Write them in the user’s language.',
].join('\n');

const SCOPE = {
  type: 'string',
  enum: ['project', 'global'],
  description: '"project" = this project only (default). "global" = applies to every project.',
};
const NAME = { type: 'string', description: 'Note title.' };

// chargé d'office par Claude Code, au lieu d'attendre une recherche d'outils
const ALWAYS = { 'anthropic/alwaysLoad': true };

const TOOLS = [
  {
    name: 'memory_overview',
    description:
      'Entry notes of the project and global memories, and the list of all notes with their summaries. Call it once at the start of a conversation.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    _meta: ALWAYS,
  },
  {
    name: 'memory_read',
    description: 'Read one note in full.',
    inputSchema: { type: 'object', properties: { name: NAME, scope: SCOPE }, required: ['name'] },
    annotations: { readOnlyHint: true },
    _meta: ALWAYS,
  },
  {
    name: 'memory_search',
    description: 'Find the notes, in both memories, that contain a word or phrase.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    annotations: { readOnlyHint: true },
    _meta: ALWAYS,
  },
  {
    name: 'memory_write',
    description:
      'Create a note, or update an existing one. The previous version is kept. Read a note before replacing it. Link related notes with [[Note title]].',
    inputSchema: {
      type: 'object',
      properties: {
        name: NAME,
        scope: SCOPE,
        summary: { type: 'string', description: 'One sentence: what the note says and when it is useful.' },
        content: { type: 'string', description: 'Markdown text of the note.' },
        mode: {
          type: 'string',
          enum: ['replace', 'append'],
          description: '"replace" (default) sets the whole text, "append" adds to the end.',
        },
      },
      required: ['name', 'content'],
    },
    _meta: ALWAYS,
  },
  {
    name: 'memory_delete',
    description: 'Delete a note that is wrong or obsolete. Its last version is kept in the history.',
    inputSchema: { type: 'object', properties: { name: NAME, scope: SCOPE }, required: ['name'] },
    _meta: ALWAYS,
  },
];

/**
 * Secrets reconnaissables à leur forme. Simple garde-fou en plus de la
 * consigne : une mémoire est un fichier en clair.
 */
const SECRET_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bnpm_[A-Za-z0-9]{36}/,
];
const looksSecret = (text) => SECRET_RES.some((re) => re.test(text));

/** Les outils, sans le protocole : { call(name, args) → texte } ; lève en cas d'erreur. */
function createMemoryTools({ projectName, projectMemory, globalMemory }) {
  const stores = { project: new MemoryStore(projectMemory), global: new MemoryStore(globalMemory) };
  const pick = (scope = 'project') => {
    if (!Object.prototype.hasOwnProperty.call(stores, scope)) {
      throw new Error('scope must be "project" or "global".');
    }
    return stores[scope];
  };
  const text = (value, field) => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing "${field}".`);
    return value;
  };

  const section = (scope, title) => {
    const store = stores[scope];
    const home = store.read(HOME_NOTE);
    const notes = store.list().filter((n) => n.name !== home?.name);
    const out = [`# ${title} (scope "${scope}")`, ''];
    if (home) {
      const cut = home.content.length > MAX_HOME_CHARS;
      out.push(`## ${home.name}`, home.content.slice(0, MAX_HOME_CHARS) + (cut ? '\n[… memory_read for the rest]' : ''), '');
    }
    out.push('## Notes');
    if (notes.length === 0) out.push(home ? '(no other note)' : '(empty)');
    for (const n of notes.slice(0, MAX_INDEX)) out.push(`- ${n.name}${n.summary ? `: ${n.summary}` : ''}`);
    if (notes.length > MAX_INDEX) out.push(`… and ${notes.length - MAX_INDEX} more: use memory_search.`);
    return out.join('\n');
  };

  const handlers = {
    memory_overview: () =>
      [section('global', 'Global memory, all projects'), section('project', `Memory of the project “${projectName}”`)].join('\n\n'),

    memory_read: ({ name, scope }) => {
      const note = pick(scope).read(text(name, 'name'));
      if (!note) throw new Error(`No note named “${name}” in the ${scope || 'project'} memory. Try memory_search.`);
      return `# ${note.name}\n${note.summary ? `> ${note.summary}\n` : ''}\n${note.content}`;
    },

    memory_search: ({ query }) => {
      const out = [];
      for (const scope of ['project', 'global']) {
        for (const hit of stores[scope].search(text(query, 'query'))) {
          out.push(`- [${scope}] ${hit.name}${hit.summary ? `: ${hit.summary}` : ''}`, ...hit.lines.map((l) => `    ${l}`));
        }
      }
      return out.join('\n') || `Nothing about “${query}”.`;
    },

    memory_write: ({ name, scope, content, summary, mode }) => {
      const store = pick(scope);
      text(name, 'name');
      text(content, 'content');
      if (mode !== undefined && mode !== 'replace' && mode !== 'append') {
        throw new Error('mode must be "replace" or "append".');
      }
      if (looksSecret(`${name}\n${summary ?? ''}\n${content}`)) {
        throw new Error('Refused: this looks like a password, token or private key. Notes are plain text files: describe where the secret lives instead.');
      }
      const note = store.write({
        name,
        content,
        summary: typeof summary === 'string' ? summary : undefined,
        append: mode === 'append',
      });
      return `Saved “${note.name}” in the ${scope || 'project'} memory.`;
    },

    memory_delete: ({ name, scope }) => {
      if (!pick(scope).remove(text(name, 'name'))) throw new Error(`No note named “${name}”.`);
      return `Deleted “${name}”. Its last version is kept in the history.`;
    },
  };

  return {
    call(name, args) {
      if (!Object.prototype.hasOwnProperty.call(handlers, name)) throw new Error(`Unknown tool: ${name}`);
      return handlers[name](args && typeof args === 'object' ? args : {});
    },
  };
}

/** Réponse à un message JSON-RPC, ou null s'il n'en attend pas. */
function handleMessage(msg, tools) {
  if (!msg || typeof msg !== 'object' || msg.id === undefined || typeof msg.method !== 'string') return null;
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion:
          typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call':
      try {
        return reply({ content: [{ type: 'text', text: tools.call(msg.params?.name, msg.params?.arguments) }] });
      } catch (err) {
        return reply({ content: [{ type: 'text', text: err.message }], isError: true });
      }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
  }
}

function main(configPath) {
  const tools = createMemoryTools(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      return; // pas du JSON : ignoré
    }
    const response = handleMessage(msg, tools);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
  input.on('close', () => process.exit(0));
}

if (require.main === module) main(process.argv[2]);

module.exports = { createMemoryTools, handleMessage, INSTRUCTIONS, TOOLS, SERVER_NAME };
