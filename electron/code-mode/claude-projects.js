'use strict';

const fs = require('fs');
const path = require('path');
const { ensurePrivateDir, writePrivateFile, removeQuietly } = require('./hook-channel');
const { MemoryStore, MemoryError } = require('./memory-store');
const { ProjectRegistry, memoryDirOf } = require('./project-registry');
const { SERVER_NAME } = require('./memory-server');

const WATCH_DEBOUNCE_MS = 150;

/**
 * Code Mode : projets, avec une mémoire que Claude tient lui-même.
 *
 * Respecte le contrat du registre (voir ./index.js).
 *
 * Pour chaque projet, un fichier <id>.mcp.json déclare le serveur d'outils
 * (./memory-server.js) ; `index` liste « <id> <dossier> », une ligne par
 * projet. Le wrapper `claude` des shells (../pty-manager.js) y cherche le
 * dossier courant : dans un projet, il ajoute `--mcp-config`, autorise les
 * seuls outils de mémoire et coupe la mémoire automatique de Claude pour cette
 * session. Ailleurs, rien ne change. Aucun réglage Claude n'est modifié.
 *
 * Les notes vivent dans <projet>/.terma/memory et, pour la mémoire globale,
 * dans <userData>/memory : éteindre le Code Mode n'y touche pas.
 */
class ClaudeProjectsFeature {
  constructor() {
    this.id = 'claude-projects';
    this.name = 'Projets et mémoire';
    // ⚠ doit refléter CODE_MODE_FEATURES (src/codeMode.js)
    this.defaults = Object.freeze({ projects: true });
    this.usesWorkDir = true;
    this.enabled = false;
    this.status = 'off';
    this.onStatus = null; // posé par le manager

    this._ctx = null;
    this._dir = null; // fichiers générés, lus par les shells
    this._registry = null;
    this._watcher = null;
    this._watchTimer = null;
  }

  shouldRun(config) {
    return config.projects;
  }

  activate(_config, ctx) {
    if (this.enabled) return;
    this.enabled = true;
    this._ctx = ctx;
    this._dir = path.join(ctx.baseDir, 'projects');
    this._registry = new ProjectRegistry(ctx);
    this._refresh();
    ctx.log(`claude-projects activé (${this.status})`);
  }

  deactivate() {
    if (!this.enabled) return;
    this.enabled = false;
    this.unwatch();
    try {
      fs.rmSync(this._dir, { recursive: true, force: true });
    } catch (err) {
      console.error('[code-mode] nettoyage des projets impossible:', err);
    }
    this._registry = null;
    this._ctx = null;
    this._setStatus('off');
  }

  setConfig() {
    if (this.status !== 'ready') this._refresh();
  }

  getPtyEnv() {
    return this.status === 'ready' ? { TERMA_CLAUDE_PROJECTS: this._dir } : {};
  }

  /* ------------------------------- projets -------------------------------- */

  list() {
    return {
      projects: this._registry.list().map((p) => ({ ...p, notes: p.exists ? this._count(p.id) : 0 })),
      globalNotes: this._store('global').count(),
      projectsDir: this._registry.projectsDir,
    };
  }

  create(name) {
    return this._changed(this._registry.create(name));
  }

  inspect(folder) {
    return this._registry.inspect(folder);
  }

  add(folder, options) {
    return this._changed(this._registry.add(folder, options));
  }

  remove(id) {
    this._registry.remove(id);
    this._changed();
  }

  /** Juste avant d'y lancer Claude ; renvoie le dossier. */
  open(id) {
    const project = this._project(id);
    if (!fs.existsSync(project.path)) throw new MemoryError('missing', 'Le dossier de ce projet est introuvable.');
    this._registry.prepare(project.path);
    this._registry.touch(id);
    return project;
  }

  /** Dossier à montrer dans le Finder / l'Explorateur. */
  folderOf(scope) {
    if (scope !== 'global') return this._project(scope).path;
    fs.mkdirSync(this._globalDir(), { recursive: true, mode: 0o700 });
    return this._globalDir();
  }

  /* -------------------------------- notes --------------------------------- */
  // `scope` : 'global' ou l'id d'un projet de la liste, jamais un chemin.

  notes(scope) {
    return this._store(scope).list();
  }

  readNote(scope, name) {
    return this._store(scope).read(name);
  }

  writeNote(scope, change) {
    return this._store(scope).write(change);
  }

  removeNote(scope, name) {
    return this._store(scope).remove(name);
  }

  /** Prévient le renderer quand les notes affichées changent (Claude écrit). */
  watch(scope) {
    this.unwatch();
    const dir = this._memoryDir(scope);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this._watcher = fs.watch(dir, () => {
      clearTimeout(this._watchTimer);
      this._watchTimer = setTimeout(
        () => this._ctx?.send('codeMode:memoryChanged', { scope }),
        WATCH_DEBOUNCE_MS
      );
    });
    this._watcher.on('error', () => this.unwatch()); // dossier supprimé
  }

  unwatch() {
    clearTimeout(this._watchTimer);
    this._watcher?.close();
    this._watcher = null;
  }

  /* -------------------------------- interne ------------------------------- */

  _globalDir() {
    return path.join(this._ctx.dataDir, 'memory');
  }

  _project(id) {
    const project = this._registry.get(id);
    if (!project) throw new MemoryError('missing', 'Ce projet n’est plus dans la liste.');
    return project;
  }

  _memoryDir(scope) {
    return scope === 'global' ? this._globalDir() : memoryDirOf(this._project(scope).path);
  }

  _store(scope) {
    return new MemoryStore(this._memoryDir(scope));
  }

  _count(scope) {
    try {
      return this._store(scope).count();
    } catch (err) {
      return 0; // dossier illisible
    }
  }

  _changed(result) {
    this._refresh();
    return result;
  }

  _refresh() {
    try {
      this._writeFiles();
      this._setStatus('ready');
    } catch (err) {
      console.error('[code-mode] préparation des projets impossible:', err);
      this._setStatus('error');
    }
  }

  _writeFiles() {
    ensurePrivateDir(this._ctx.baseDir);
    ensurePrivateDir(this._dir);
    const projects = this._registry.list();
    const keep = new Set(['index']);
    for (const project of projects) {
      const configFile = path.join(this._dir, `${project.id}.json`);
      writePrivateFile(
        configFile,
        JSON.stringify({
          projectName: project.name,
          projectMemory: memoryDirOf(project.path),
          globalMemory: this._globalDir(),
        })
      );
      const server = {
        type: 'stdio',
        command: process.execPath, // Terma lui-même, en mode Node : rien à installer
        args: [path.join(__dirname, 'memory-server.js'), configFile],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      };
      writePrivateFile(
        path.join(this._dir, `${project.id}.mcp.json`),
        JSON.stringify({ mcpServers: { [SERVER_NAME]: server } }, null, 2)
      );
      keep.add(`${project.id}.json`).add(`${project.id}.mcp.json`);
    }
    writePrivateFile(
      path.join(this._dir, 'index'),
      projects.map((p) => `${p.id} ${p.path}\n`).join('')
    );
    for (const name of fs.readdirSync(this._dir)) {
      if (!keep.has(name)) removeQuietly(path.join(this._dir, name));
    }
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }
}

module.exports = { ClaudeProjectsFeature };
