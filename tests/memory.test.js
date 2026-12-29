'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MemoryStore, cleanName, linksOf } = require('../electron/code-mode/memory-store');
const { createMemoryTools, handleMessage } = require('../electron/code-mode/memory-server');

const isWindows = process.platform === 'win32';
const tempDir = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'terma-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('un nom de note ne sort jamais du dossier', (t) => {
  const root = tempDir(t);
  const store = new MemoryStore(path.join(root, 'memory'));
  for (const name of ['../../evil', '/etc/passwd', '..\\..\\evil', '.hidden', 'a/b', 'CON', 'x\u0000y']) {
    store.write({ name, content: 'x' });
  }
  assert.deepEqual(fs.readdirSync(root), ['memory']);
  const files = fs.readdirSync(store.dir).filter((f) => f !== '.history');
  assert.ok(files.length >= 5);
  for (const file of files) assert.match(file, /^[^./\\][^/\\]*\.md$/);
  assert.equal(cleanName('CON'), '_CON');
  assert.throws(() => store.write({ name: '../..', content: 'x' }), { code: 'bad-name' });
});

test('les liens symboliques sont refusés', { skip: isWindows }, (t) => {
  const root = tempDir(t);
  const secret = path.join(root, 'secret.md');
  fs.writeFileSync(secret, 'secret');
  const dir = path.join(root, 'memory');
  fs.mkdirSync(dir);
  fs.symlinkSync(secret, path.join(dir, 'Lien.md'));
  const store = new MemoryStore(dir);
  assert.equal(store.read('Lien'), null);
  store.write({ name: 'Lien', content: 'neuf' });
  assert.equal(fs.readFileSync(secret, 'utf8'), 'secret');

  fs.symlinkSync(dir, path.join(root, 'alias'));
  assert.throws(() => new MemoryStore(path.join(root, 'alias')).write({ name: 'A', content: 'x' }), { code: 'unsafe-path' });
});

test('écrire, relire, ajouter, garder l’ancienne version', (t) => {
  const store = new MemoryStore(path.join(tempDir(t), 'memory'));
  store.write({ name: 'Règles', content: 'Un [[Autre note]]', summary: 'Des "règles" : utiles' });
  const note = store.read('règles');
  assert.equal(note.name, 'Règles');
  assert.equal(note.summary, 'Des "règles" : utiles');
  assert.deepEqual(note.links, ['Autre note']);

  store.write({ name: 'RÈGLES', content: 'Deux', append: true });
  assert.equal(store.count(), 1);
  assert.equal(store.read('Règles').content, 'Un [[Autre note]]\n\nDeux');
  assert.equal(store.read('Règles').summary, 'Des "règles" : utiles');

  assert.equal(store.remove('Règles'), true);
  assert.equal(store.count(), 0);
  const kept = fs.readdirSync(path.join(store.dir, '.history'));
  assert.equal(kept.length, 2);
  for (let i = 0; i < 25; i += 1) store.write({ name: 'B', content: String(i) });
  assert.equal(fs.readdirSync(path.join(store.dir, '.history')).filter((f) => f.startsWith('B ~')).length, 20);
});

test('une écriture sur une version périmée est refusée', (t) => {
  const store = new MemoryStore(path.join(tempDir(t), 'memory'));
  const first = store.write({ name: 'A', content: '1', revision: null });
  store.write({ name: 'A', content: '2' });
  assert.throws(() => store.write({ name: 'A', content: '3', revision: first.revision }), { code: 'conflict' });
  assert.throws(() => store.write({ name: 'A', content: '3', revision: null }), { code: 'conflict' });
  assert.equal(store.read('A').content, '2');
});

test('en-tête d’un autre outil conservé, liens Obsidian compris', (t) => {
  const store = new MemoryStore(path.join(tempDir(t), 'memory'));
  fs.mkdirSync(store.dir);
  fs.writeFileSync(path.join(store.dir, 'A.md'), '---\r\ntags: [x]\r\nsummary: brut\r\n---\r\nTexte');
  store.write({ name: 'A', content: 'Neuf' });
  assert.match(fs.readFileSync(path.join(store.dir, 'A.md'), 'utf8'), /tags: \[x\]/);
  assert.equal(store.read('A').summary, 'brut');
  assert.deepEqual(linksOf('[[Un#titre|alias]] [[Deux|b]] [[un]] ![[Trois]]'), ['Un', 'Deux', 'Trois']);
});

test('outils : projet par défaut, global à part, secrets refusés', (t) => {
  const root = tempDir(t);
  const tools = createMemoryTools({
    projectName: 'Démo',
    projectMemory: path.join(root, 'p'),
    globalMemory: path.join(root, 'g'),
  });
  tools.call('memory_write', { name: 'Accueil', content: 'Le projet.' });
  tools.call('memory_write', { name: 'Style', content: 'Réponses courtes.', scope: 'global', summary: 'Ton' });
  assert.deepEqual(fs.readdirSync(path.join(root, 'p')), ['Accueil.md']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'g')), ['Style.md']);
  const overview = tools.call('memory_overview');
  assert.match(overview, /Le projet\./);
  assert.match(overview, /- Style: Ton/);
  assert.match(tools.call('memory_search', { query: 'COURTES' }), /\[global\] Style/);
  assert.throws(() => tools.call('memory_read', { name: 'Style' }), /No note/);
  for (const scope of ['../x', 'constructor', '__proto__']) {
    assert.throws(() => tools.call('memory_write', { name: 'x', content: 'x', scope }), /scope must be/);
  }
  assert.throws(() => tools.call('toString', {}), /Unknown tool/);
  const token = ['ghp', 'a'.repeat(36)].join('_');
  assert.throws(() => tools.call('memory_write', { name: 'x', content: `jeton ${token}` }), /Refused/);
});

test('protocole : notifications sans réponse, erreurs lisibles', (t) => {
  const root = tempDir(t);
  const tools = createMemoryTools({ projectName: 'D', projectMemory: root, globalMemory: root });
  assert.equal(handleMessage({ method: 'notifications/initialized' }, tools), null);
  assert.equal(handleMessage(null, tools), null);
  const init = handleMessage({ id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, tools);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  // Claude Code coupe les consignes d'un serveur au-delà de 2 Ko
  assert.ok(Buffer.byteLength(init.result.instructions) < 2048, String(Buffer.byteLength(init.result.instructions)));
  assert.equal(handleMessage({ id: 1, method: 'tools/call', params: { name: 'memory_read', arguments: {} } }, tools).result.isError, true);
  assert.equal(handleMessage({ id: 2, method: 'x' }, tools).error.code, -32601);
});
