'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writePrivateFile, removeQuietly } = require('./hook-channel');

/**
 * Fichier de réglages Claude Code généré par Terma (claude-hooks.json), que
 * le wrapper `claude` des shells Terma passe à Claude via `--settings`.
 *
 * Plusieurs fonctionnalités du Code Mode y contribuent (hooks, statusLine…) :
 * chacune pose son fragment sous son id, le fichier est la réunion de tous.
 * Deux fragments ne doivent pas définir la même clé de premier niveau. Sans
 * aucun fragment, le fichier n'existe pas (et le wrapper ne fait rien).
 */
class ClaudeSettingsFile {
  /** @param {string} baseDir dossier privé du Code Mode */
  constructor(baseDir) {
    this.file = path.join(baseDir, 'claude-hooks.json');
    this.path = null; // chemin du fichier, une fois écrit
    this._fragments = new Map(); // id de la feature -> objet de réglages
  }

  /** Pose (ou remplace) le fragment d'une feature. Lève si l'écriture échoue. */
  set(id, fragment) {
    this._fragments.set(id, fragment);
    try {
      this._write();
    } catch (err) {
      this._fragments.delete(id);
      throw err;
    }
  }

  /** Retire le fragment d'une feature ; ne lève jamais. */
  remove(id) {
    if (!this._fragments.delete(id)) return;
    try {
      this._write();
    } catch (err) {
      // un fichier périmé est pire que pas de fichier du tout
      console.error('[code-mode] mise à jour de claude-hooks.json impossible:', err);
      this._delete();
    }
  }

  _write() {
    if (this._fragments.size === 0) {
      this._delete();
      return;
    }
    const merged = Object.assign({}, ...this._fragments.values());
    writePrivateFile(this.file, JSON.stringify(merged, null, 2) + '\n');
    this.path = this.file;
  }

  _delete() {
    removeQuietly(this.file);
    this.path = null;
  }
}

/**
 * L'utilisateur a-t-il sa propre barre d'état Claude Code ? `--settings`
 * l'emporte sur ses réglages : sans ce test, celle de Terma la remplacerait.
 * Lecture seule, et seule la présence de la clé `statusLine` est regardée.
 */
function userHasStatusLine() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    return !!settings && typeof settings === 'object' && !!settings.statusLine;
  } catch (err) {
    return false; // pas de réglages, ou illisibles (Claude les ignore aussi)
  }
}

module.exports = { ClaudeSettingsFile, userHasStatusLine };
