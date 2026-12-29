'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ProjectRegistry, memoryDirOf, claudeMemoryDir } = require('../electron/code-mode/project-registry');
const { ClaudeProjectsFeature } = require('../electron/code-mode/claude-projects');
const { ImageDropFeature } = require('../electron/code-mode/image-drop');

const isWindows = process.platform === 'win32';
function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'terma-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  return { root, dataDir, projectsDir: path.join(root, 'Terma'), baseDir: path.join(dataDir, 'code-mode') };
}

test('créer un projet : dossier, mémoire, invisible pour git', (t) => {
  const env = setup(t);
  const registry = new ProjectRegistry(env);
  const project = registry.create('Mon / projet');
  assert.equal(project.path, path.join(env.projectsDir, 'Mon projet'));
  assert.ok(fs.statSync(memoryDirOf(project.path)).isDirectory());
  assert.throws(() => registry.create('Mon projet'), { code: 'exists' });
  assert.throws(() => registry.create('../..'), { code: 'bad-name' });

  fs.writeFileSync(path.join(memoryDirOf(project.path), 'Privé.md'), 'x');
  fs.writeFileSync(path.join(project.path, 'code.js'), 'x');
  execFileSync('git', ['init', '-q'], { cwd: project.path });
  execFileSync('git', ['add', '-A'], { cwd: project.path });
  assert.equal(execFileSync('git', ['ls-files'], { cwd: project.path, encoding: 'utf8' }).trim(), 'code.js');

  // relu depuis le disque ; retirer ne supprime rien
  const again = new ProjectRegistry(env);
  assert.equal(again.list()[0].id, project.id);
  again.remove(project.id);
  assert.equal(again.list().length, 0);
  assert.ok(fs.existsSync(path.join(memoryDirOf(project.path), 'Privé.md')));
  assert.equal(again.inspect(project.path).notes, 1);
});

test('dossiers refusés : personnel, racine, absent', (t) => {
  const registry = new ProjectRegistry(setup(t));
  assert.throws(() => registry.add(os.homedir()), { code: 'too-wide' });
  assert.throws(() => registry.add(path.parse(os.homedir()).root), { code: 'too-wide' });
  assert.throws(() => registry.add(path.join(os.tmpdir(), 'terma-nexiste-pas')), { code: 'missing' });
});

test('reprise des notes de Claude Code : copie, sans l’index', (t) => {
  const env = setup(t);
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(env.root, 'claude');
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  });
  const folder = path.join(env.root, 'code');
  fs.mkdirSync(folder);
  const memory = claudeMemoryDir(folder);
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), '- index');
  fs.writeFileSync(path.join(memory, 'a.md'), '---\nname: ma-regle\ndescription: "Une règle"\nmetadata:\n  type: user\n---\n\nVoir [[b]]');
  const registry = new ProjectRegistry(env);
  assert.equal(registry.inspect(folder).claudeNotes, 1);
  const project = registry.add(folder, { importClaude: true });
  assert.deepEqual(fs.readdirSync(memoryDirOf(project.path)), ['ma-regle.md']);
  assert.match(fs.readFileSync(path.join(memoryDirOf(project.path), 'ma-regle.md'), 'utf8'), /^---\nsummary: "Une règle"/);
  assert.ok(fs.existsSync(path.join(memory, 'a.md')));
});

/** Lance la fonction `claude` générée par Terma, avec un faux binaire qui affiche ce qu'il reçoit. */
function runWrapper(shell, env, cwd, args, vars) {
  const { PtyManager } = require('../electron/pty-manager');
  const manager = new PtyManager(() => null, path.join(env.root, 'integration'));
  const bin = path.join(env.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'claude'),
    '#!/bin/sh\necho "auto=${CLAUDE_CODE_DISABLE_AUTO_MEMORY:-}"\nfor a in "$@"; do echo "<$a>"; done\n',
    { mode: 0o755 }
  );
  const rc = path.join(env.root, 'wrapper.sh');
  const source = fs.readFileSync(manager.bashRcPath, 'utf8');
  fs.writeFileSync(rc, source.slice(source.indexOf('# Code Mode (opt-in)')));
  const call = `. '${rc}'; cd "$1"; shift; claude "$@"; echo "apres=\${CLAUDE_CODE_DISABLE_AUTO_MEMORY:-}"`;
  return execFileSync(shell, [shell.endsWith('zsh') ? '-fc' : '-c', call, 'x', cwd, ...args], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: env.root, ...vars },
  })
    .trim()
    .split('\n');
}

for (const shell of ['/bin/zsh', '/bin/bash']) {
  test(`wrapper ${shell} : mémoire dans un projet, rien ailleurs`, { skip: isWindows || !fs.existsSync(shell) }, (t) => {
    const env = setup(t);
    const feature = new ClaudeProjectsFeature();
    feature.activate({ projects: true }, { ...env, log() {}, send() {} });
    const outer = feature.create("L'app $HOME *");
    const inner = path.join(outer.path, 'sous dossier');
    fs.mkdirSync(inner);
    const nested = feature.add(inner);
    const vars = feature.getPtyEnv();
    const configOf = (p) => `<--mcp-config=${path.join(vars.TERMA_CLAUDE_PROJECTS, `${p.id}.mcp.json`)}>`;

    assert.deepEqual(runWrapper(shell, env, outer.path, ['corrige le bug'], vars), [
      'auto=1', configOf(outer), '<--allowedTools=mcp__terma>', '<corrige le bug>', 'apres=',
    ]);
    // projet dans un projet : le plus précis gagne
    assert.equal(runWrapper(shell, env, inner, [], vars)[1], configOf(nested));
    // hors projet, et dossier voisin au nom qui commence pareil
    const sibling = `${outer.path}-2`;
    fs.mkdirSync(sibling);
    for (const dir of [env.root, sibling]) {
      assert.deepEqual(runWrapper(shell, env, dir, ['a b'], vars), ['auto=', '<a b>', 'apres=']);
    }
    // réglages Terma ajoutés, sauf si l'utilisateur passe les siens
    const settings = path.join(env.root, 'settings.json');
    fs.writeFileSync(settings, '{}');
    const both = { ...vars, TERMA_CLAUDE_SETTINGS: settings };
    assert.ok(runWrapper(shell, env, outer.path, [], both).includes(`<${settings}>`));
    assert.ok(!runWrapper(shell, env, outer.path, ['--settings=x'], both).includes(`<${settings}>`));

    feature.deactivate();
    assert.ok(!fs.existsSync(vars.TERMA_CLAUDE_PROJECTS));
    assert.ok(fs.existsSync(memoryDirOf(outer.path)));
    // Code Mode éteint pendant que le shell reste ouvert
    assert.deepEqual(runWrapper(shell, env, outer.path, [], vars), ['auto=', 'apres=']);
  });
}

test('image déposée : seulement une vraie image, supprimée à l’arrêt', (t) => {
  const env = setup(t);
  const feature = new ImageDropFeature();
  feature.activate({}, env);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const file = feature.save(png);
  assert.match(file, /drops[\\/][0-9a-f]{16}\.png$/);
  assert.equal(feature.save(new TextEncoder().encode('#!/bin/sh\necho pas une image')), null);
  assert.equal(feature.save('texte'), null);
  feature.deactivate();
  assert.ok(!fs.existsSync(file));
});
