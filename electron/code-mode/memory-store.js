'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Une mémoire = un dossier de notes Markdown à plat, reliées par des liens
 * [[Nom de la note]]. Même format qu'un vault Obsidian, sans en dépendre.
 *
 * Utilisé des deux côtés : par le main (carte et éditeur de l'app) et par le
 * serveur d'outils que Claude lance (./memory-server.js). Ce module ne dépend
 * donc ni d'Electron ni de l'état de l'app.
 *
 * Garanties :
 *   - un nom de note ne peut jamais désigner un fichier hors du dossier ;
 *   - les liens symboliques sont refusés (dossier et notes) ;
 *   - toute note remplacée ou supprimée est d'abord copiée dans `.history/` ;
 *   - les écritures sont atomiques : une note n'est jamais lue à moitié écrite.
 */

const HOME_NOTE = 'Accueil';
const HISTORY_DIR = '.history';
const MAX_NAME_CHARS = 80;
const MAX_SUMMARY_CHARS = 240;
const MAX_NOTE_BYTES = 64 * 1024;
const MAX_NOTES = 2000;
const HISTORY_PER_NOTE = 20;

const LINK_RE = /\[\[([^[\]|#\n]{1,120})(?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\]/g;
// noms réservés de Windows : inutilisables même avec une extension
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/** Nom de note utilisable comme nom de fichier sur tous les systèmes ('' si rien n'en reste). */
function cleanName(raw) {
  const name = String(raw ?? '')
    .normalize('NFC')
    .replace(/\.md$/i, '')
    .replace(/[/\\:*?"<>|#^[\]\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .slice(0, MAX_NAME_CHARS)
    .replace(/[.\s]+$/, '');
  return WINDOWS_RESERVED_RE.test(name) ? `_${name}` : name;
}

const keyOf = (name) => cleanName(name).toLowerCase();

const oneLine = (text, max) =>
  String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** Valeur d'une ligne d'en-tête : chaîne JSON (écrite par Terma) ou texte brut. */
function headerValue(raw) {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try {
      return String(JSON.parse(value));
    } catch (err) {
      /* guillemets d'un autre outil : pris tels quels */
    }
  }
  return value;
}

/**
 * Texte d'un fichier → { summary, content, extra }. `extra` : lignes d'en-tête
 * inconnues (Obsidian, autre outil), rendues telles quelles à l'écriture.
 */
function parseNote(text) {
  const src = String(text).replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n?---(?:\n|$)/.exec(src);
  if (!match) return { summary: '', content: src.trim(), extra: [] };
  let summary = '';
  const extra = [];
  for (const line of match[1].split('\n')) {
    const known = /^(summary|updated):(.*)$/.exec(line);
    if (!known) {
      if (line.trim()) extra.push(line);
    } else if (known[1] === 'summary') {
      summary = oneLine(headerValue(known[2]), MAX_SUMMARY_CHARS);
    }
  }
  return { summary, content: src.slice(match[0].length).trim(), extra };
}

function formatNote({ summary, content, extra }) {
  return [
    '---',
    `summary: ${JSON.stringify(summary)}`,
    `updated: ${new Date().toISOString().slice(0, 10)}`,
    ...extra,
    '---',
    '',
    content,
    '',
  ].join('\n');
}

/** Noms cités par des liens [[…]], sans doublon. */
function linksOf(content) {
  const seen = new Map();
  for (const match of String(content).matchAll(LINK_RE)) {
    const name = cleanName(match[1]);
    if (name && !seen.has(keyOf(name))) seen.set(keyOf(name), name);
  }
  return [...seen.values()];
}

const revisionOf = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Erreur destinée à être lue par l'utilisateur ou par Claude. */
class MemoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

/** Refuse un lien symbolique ou un fichier à la place d'un dossier ; false s'il n'existe pas. */
function isRealDirectory(dir) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (!stat.isDirectory()) {
    throw new MemoryError('unsafe-path', `${dir} n’est pas un vrai dossier : mémoire ignorée.`);
  }
  return true;
}

class MemoryStore {
  /** @param {string} dir dossier des notes (créé à la première écriture) */
  constructor(dir) {
    this.dir = dir;
  }

  /** Fichiers de notes : { name, file, mtime }, triés par nom. */
  _files() {
    if (!isRealDirectory(this.dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      // isFile() est faux pour un lien symbolique
      if (!entry.isFile() || entry.name.startsWith('.') || !/\.md$/i.test(entry.name)) continue;
      const file = path.join(this.dir, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(file);
      } catch (err) {
        continue; // supprimée entre-temps
      }
      if (!stat.isFile() || stat.size > MAX_NOTE_BYTES * 2) continue;
      out.push({ name: entry.name.slice(0, -3).normalize('NFC'), file, mtime: stat.mtimeMs });
      if (out.length >= MAX_NOTES) break;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  _find(name) {
    const key = keyOf(name);
    return key ? this._files().find((f) => keyOf(f.name) === key) || null : null;
  }

  _load(entry) {
    const text = fs.readFileSync(entry.file, 'utf8');
    const { summary, content, extra } = parseNote(text);
    return {
      name: entry.name,
      summary,
      content,
      extra,
      links: linksOf(content),
      updatedAt: entry.mtime,
      revision: revisionOf(text),
      text,
    };
  }

  _all() {
    const notes = [];
    for (const entry of this._files()) {
      try {
        notes.push(this._load(entry));
      } catch (err) {
        /* illisible ou supprimée entre-temps : ignorée */
      }
    }
    return notes;
  }

  count() {
    return this._files().length;
  }

  /** Toutes les notes, sans leur texte : { name, summary, links, updatedAt }. */
  list() {
    return this._all().map(({ name, summary, links, updatedAt }) => ({
      name,
      summary,
      links,
      updatedAt,
    }));
  }

  /** Une note complète, ou null. */
  read(name) {
    const entry = this._find(name);
    if (!entry) return null;
    const { extra, text, ...note } = this._load(entry);
    return note;
  }

  /**
   * Crée ou modifie une note.
   * @param {{ name: string, content?: string, summary?: string, append?: boolean, revision?: string | null }} change
   *   `content` / `summary` absents = inchangés ; `append` ajoute à la suite ;
   *   `revision` : version que l'auteur avait sous les yeux (null = note
   *   censée ne pas exister), l'écriture est refusée si elle a changé depuis.
   */
  write({ name, content, summary, append = false, revision }) {
    const entry = this._find(name);
    const finalName = entry ? entry.name : cleanName(name);
    if (!finalName) throw new MemoryError('bad-name', 'Il manque un nom de note valide.');
    const before = entry ? this._load(entry) : null;
    if (revision !== undefined && (before ? before.revision : null) !== revision) {
      throw new MemoryError('conflict', `La note « ${finalName} » a changé entre-temps.`);
    }
    if (!before && this.count() >= MAX_NOTES) {
      throw new MemoryError('full', `Cette mémoire a atteint ${MAX_NOTES} notes.`);
    }

    let body = before ? before.content : '';
    if (content !== undefined) {
      const fresh = String(content).replace(/\r\n/g, '\n').replace(/\0/g, '').trim();
      body = append && body ? `${body}\n\n${fresh}` : fresh;
    }
    const text = formatNote({
      summary: summary === undefined ? before?.summary || '' : oneLine(summary, MAX_SUMMARY_CHARS),
      content: body,
      extra: before ? before.extra : [],
    });
    if (Buffer.byteLength(text) > MAX_NOTE_BYTES) {
      throw new MemoryError('too-long', 'Note trop longue (64 Ko au plus) : range la suite dans une autre note.');
    }

    if (before) this._keepOld(before);
    this._writeFile(entry ? entry.file : path.join(this.dir, `${finalName}.md`), text);
    return this.read(finalName);
  }

  /** Retire une note ; sa dernière version reste dans `.history/`. */
  remove(name) {
    const entry = this._find(name);
    if (!entry) return false;
    this._keepOld(this._load(entry));
    fs.unlinkSync(entry.file);
    return true;
  }

  /** Lignes qui contiennent `query` : [{ name, summary, lines }]. */
  search(query, { maxNotes = 20, maxLines = 4 } = {}) {
    const needle = oneLine(query, 200).toLowerCase();
    if (!needle) return [];
    const out = [];
    for (const note of this._all()) {
      const lines = note.content
        .split('\n')
        .filter((line) => line.toLowerCase().includes(needle))
        .slice(0, maxLines)
        .map((line) => oneLine(line, 300));
      const inTitle = `${note.name} ${note.summary}`.toLowerCase().includes(needle);
      if (lines.length || inTitle) out.push({ name: note.name, summary: note.summary, lines });
      if (out.length >= maxNotes) break;
    }
    return out;
  }

  _writeFile(file, text) {
    isRealDirectory(this.dir); // refuse un lien symbolique
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.dir, `.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  /** Copie la version actuelle dans `.history/` (les 20 dernières par note). */
  _keepOld(note) {
    const dir = path.join(this.dir, HISTORY_DIR);
    isRealDirectory(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const suffix = crypto.randomBytes(2).toString('hex'); // deux écritures dans la même milliseconde
    fs.writeFileSync(path.join(dir, `${note.name} ~ ${stamp}-${suffix}.md`), note.text, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    const versions = fs
      .readdirSync(dir)
      .filter((f) => f.normalize('NFC').startsWith(`${note.name} ~ `))
      .sort();
    for (const old of versions.slice(0, -HISTORY_PER_NOTE)) fs.rmSync(path.join(dir, old), { force: true });
  }
}

module.exports = {
  MemoryStore,
  MemoryError,
  HOME_NOTE,
  cleanName,
  keyOf,
  linksOf,
  parseNote,
  isRealDirectory,
};
