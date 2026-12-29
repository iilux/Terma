'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensurePrivateDir } = require('./hook-channel');

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** Extension d'après le contenu (formats que Claude Code sait lire), ou null. */
function imageExtension(buf) {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (/^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return '.gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}

/**
 * Code Mode : glisser une image sur un terminal pour la montrer à Claude.
 *
 * Le renderer colle le chemin du fichier dans le terminal (Claude Code en fait
 * une image jointe). Ce module ne sert qu'aux images SANS fichier durable
 * (glissées depuis un navigateur, vignette d'une capture d'écran) : il en garde
 * une copie privée dans <code-mode>/drops, supprimée avec le reste quand Terma
 * se ferme ou que le Code Mode est éteint.
 */
class ImageDropFeature {
  constructor() {
    this.id = 'image-drop';
    this.name = 'Glisser-déposer une image';
    // ⚠ doit refléter CODE_MODE_FEATURES (src/codeMode.js)
    this.defaults = Object.freeze({ drop: true });
    this.usesWorkDir = true;
    this.enabled = false;
    this.status = 'off';
    this.onStatus = null; // posé par le manager
    this._dir = null;
    this._baseDir = null;
  }

  shouldRun(config) {
    return config.drop;
  }

  activate(_config, ctx) {
    this.enabled = true;
    this._baseDir = ctx.baseDir;
    this._dir = path.join(ctx.baseDir, 'drops');
    this._clean(); // restes d'un crash
    this._setStatus('ready');
  }

  deactivate() {
    this.enabled = false;
    this._clean();
    this._setStatus('off');
  }

  _clean() {
    try {
      fs.rmSync(this._dir, { recursive: true, force: true });
    } catch (err) {
      console.error('[code-mode] nettoyage des images déposées impossible:', err);
    }
  }

  setConfig() {}

  /** Garde une copie d'une image ; renvoie son chemin, ou null si ce n'en est pas une. */
  save(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length > MAX_IMAGE_BYTES) return null;
    const buf = Buffer.from(bytes);
    const ext = imageExtension(buf);
    if (!ext) return null;
    ensurePrivateDir(this._baseDir);
    ensurePrivateDir(this._dir);
    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const file = path.join(this._dir, hash + ext);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    return file;
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }
}

module.exports = { ImageDropFeature, imageExtension };
