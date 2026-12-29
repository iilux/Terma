'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { MemoryStore, MemoryError, cleanName, isRealDirectory, parseNote } = require('./memory-store');

/**
 * Projets de Terma : la liste (userData/projects.json) et les dossiers.
 *
 * Un projet est un dossier ordinaire, plus `.terma/memory/` pour ses notes.
 * `.terma/` contient son propre `.gitignore` (« * ») : git ne voit rien, même
 * si le dossier devient un dépôt plus tard, et aucun fichier du dépôt n'est
 * modifié. Retirer un projet de la liste ne supprime jamais rien.
 *
 * Seuls les projets de CETTE liste donnent une mémoire à Claude : un dépôt
 * cloné qui contiendrait déjà un `.terma/` est ignoré tant que l'utilisateur
 * ne l'a pas ajouté lui-même.
 */

const TERMA_DIR = '.terma';
const ID_RE = /^[0-9a-f]{16}$/;
const MAX_PROJECTS = 200;
const GITIGNORE = '# Mémoire Terma : reste sur cet ordinateur, jamais envoyée avec git.\n*\n';

const memoryDirOf = (root) => path.join(root, TERMA_DIR, 'memory');
const caseInsensitive = process.platform !== 'linux';
const pathKey = (p) => (caseInsensitive ? p.toLowerCase() : p);

function isInside(child, parent) {
  const a = pathKey(child);
  const b = pathKey(parent);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** Dossier où Claude Code range sa mémoire automatique pour `root`. */
function claudeMemoryDir(root) {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects', root.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
}

class ProjectRegistry {
  /**
   * @param {{ dataDir: string, projectsDir: string }} options
   *   dataDir : userData ; projectsDir : où créer les nouveaux projets
   */
  constructor({ dataDir, projectsDir }) {
    this.file = path.join(dataDir, 'projects.json');
    this.projectsDir = projectsDir;
    this._items = null;
  }

  _read() {
    if (this._items) return this._items;
    let raw = [];
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))?.items;
    } catch (err) {
      /* pas encore de projet */
    }
    this._items = (Array.isArray(raw) ? raw : [])
      .filter((it) => it && ID_RE.test(it.id) && typeof it.path === 'string' && path.isAbsolute(it.path))
      .map((it) => ({
        id: it.id,
        name: cleanName(it.name) || path.basename(it.path),
        path: it.path,
        openedAt: Number(it.openedAt) || 0,
      }))
      .slice(0, MAX_PROJECTS);
    return this._items;
  }

  _save(items) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this._items = items;
  }

  /** Projets, le dernier ouvert d'abord ; `exists` : le dossier est toujours là. */
  list() {
    return this._read()
      .map((it) => {
        let exists = false;
        try {
          exists = fs.statSync(it.path).isDirectory();
        } catch (err) {
          /* supprimé, déplacé ou disque débranché */
        }
        return { ...it, exists };
      })
      .sort((a, b) => b.openedAt - a.openedAt);
  }

  get(id) {
    return this._read().find((it) => it.id === id) || null;
  }

  /** Crée `<projectsDir>/<nom>` et l'ajoute. */
  create(rawName) {
    const name = cleanName(rawName);
    if (!name) throw new MemoryError('bad-name', 'Donne un nom au projet.');
    const root = path.join(this.projectsDir, name);
    if (fs.existsSync(root)) {
      throw new MemoryError('exists', `Le dossier « ${name} » existe déjà : utilise « Ajouter un dossier ».`);
    }
    fs.mkdirSync(root, { recursive: true });
    return this.add(root);
  }

  /**
   * Ce qu'il faut savoir avant d'ajouter un dossier : sa mémoire Terma déjà
   * présente (peut-être écrite par quelqu'un d'autre) et ce que Claude Code a
   * retenu de ce dossier. Lève si le dossier ne peut pas être un projet.
   */
  inspect(folder) {
    const root = this._usableRoot(folder);
    const known = this._read().find((it) => pathKey(it.path) === pathKey(root)) || null;
    isRealDirectory(path.join(root, TERMA_DIR));
    return {
      path: root,
      name: path.basename(root),
      known: known?.id || null,
      notes: new MemoryStore(memoryDirOf(root)).count(),
      claudeNotes: known ? 0 : this._claudeNotes(root).length,
    };
  }

  /** Ajoute un dossier existant. `importClaude` : copier la mémoire de Claude Code. */
  add(folder, { importClaude = false } = {}) {
    const root = this._usableRoot(folder);
    const items = this._read();
    const known = items.find((it) => pathKey(it.path) === pathKey(root));
    if (known) return known;
    if (items.length >= MAX_PROJECTS) throw new MemoryError('full', `${MAX_PROJECTS} projets au plus.`);
    this.prepare(root);
    if (importClaude) this._importClaude(root);
    const project = {
      id: crypto.randomBytes(8).toString('hex'),
      name: path.basename(root),
      path: root,
      openedAt: Date.now(),
    };
    this._save([project, ...items]);
    return project;
  }

  /** Retire de la liste. Le dossier et sa mémoire restent sur le disque. */
  remove(id) {
    const items = this._read();
    const next = items.filter((it) => it.id !== id);
    if (next.length !== items.length) this._save(next);
  }

  touch(id) {
    const items = this._read();
    if (items.some((it) => it.id === id)) {
      this._save(items.map((it) => (it.id === id ? { ...it, openedAt: Date.now() } : it)));
    }
  }

  /** Dossier `.terma/` du projet, ignoré par git. */
  prepare(root) {
    const dir = path.join(root, TERMA_DIR);
    isRealDirectory(dir);
    isRealDirectory(memoryDirOf(root));
    fs.mkdirSync(memoryDirOf(root), { recursive: true, mode: 0o700 });
    try {
      // 'wx' : un .gitignore déjà là (choix de l'utilisateur) est respecté
      fs.writeFileSync(path.join(dir, '.gitignore'), GITIGNORE, { flag: 'wx' });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }

  /** Vrai chemin du dossier ; refuse ce qui engloberait tout l'ordinateur. */
  _usableRoot(folder) {
    let root;
    try {
      root = fs.realpathSync.native(String(folder));
      if (!fs.statSync(root).isDirectory()) throw new Error('pas un dossier');
    } catch (err) {
      throw new MemoryError('missing', 'Ce dossier est introuvable.');
    }
    let home = os.homedir();
    try {
      home = fs.realpathSync.native(home);
    } catch (err) {
      /* tel quel */
    }
    if (isInside(home, root)) {
      throw new MemoryError('too-wide', 'Choisis un dossier plus précis que ton dossier personnel.');
    }
    // retour à la ligne : casserait l'index lu par les shells ;
    // « ${ » : Claude Code y verrait une variable dans sa configuration
    if (/[\r\n]|\$\{/.test(root)) {
      throw new MemoryError('unsafe-path', 'Le chemin de ce dossier contient des caractères non pris en charge.');
    }
    return root;
  }

  /* -------------------- mémoire existante de Claude Code ------------------- */

  _claudeNotes(root) {
    const dir = claudeMemoryDir(root);
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.md$/i.test(e.name) && e.name !== 'MEMORY.md')
        .map((e) => path.join(dir, e.name));
    } catch (err) {
      return [];
    }
  }

  /** Copie (jamais déplace) ces notes ; une note du même nom n'est pas remplacée. */
  _importClaude(root) {
    const store = new MemoryStore(memoryDirOf(root));
    for (const file of this._claudeNotes(root)) {
      try {
        const { content, extra } = parseNote(fs.readFileSync(file, 'utf8'));
        const field = (key) => {
          const line = extra.find((l) => l.startsWith(`${key}:`));
          return line ? line.slice(key.length + 1).trim().replace(/^(["'])(.*)\1$/, '$2') : '';
        };
        const name = field('name') || path.basename(file, path.extname(file));
        if (content) store.write({ name, content, summary: field('description'), revision: null });
      } catch (err) {
        if (err.code !== 'conflict') console.error('[projects] note non importée:', err.message);
      }
    }
  }
}

module.exports = { ProjectRegistry, memoryDirOf, claudeMemoryDir, isInside, TERMA_DIR };
