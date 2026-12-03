'use strict';

const fs = require('fs');
const path = require('path');
const { HookChannel, PANE_ID_RE } = require('./hook-channel');
const { ClaudeNotifyFeature } = require('./claude-notify');

/**
 * Code Mode : registre des fonctionnalités IA optionnelles.
 *
 * Même principe que les intégrations (../integrations) : chaque
 * fonctionnalité est un module isolé de ce dossier, jamais chargé depuis
 * l'extérieur. Le renderer est la source de vérité des réglages (persistés
 * dans session.json) et les pousse ici via IPC ; le main ne stocke rien.
 *
 * Tout est opt-in : tant que Code Mode est désactivé, aucun module n'est
 * actif, le canal local est fermé, le dossier de travail n'existe pas et
 * getPtyEnv() ne renvoie rien (aucune variable injectée dans les shells).
 *
 * Contrat d'une fonctionnalité :
 *   id, name                 identité (l'id est aussi la clé côté réglages)
 *   defaults                 options booléennes et leurs valeurs par défaut
 *   enabled, status          état courant, lisible à tout moment
 *   hookEvents               optionnel : événements du canal local utilisés
 *                            (le canal n'est ouvert que si une feature
 *                            active en déclare)
 *   shouldRun(config)        optionnel : false = inutile de tourner avec
 *                            cette config (ex. toutes les sorties coupées)
 *   activate(config, ctx)    démarre la fonctionnalité
 *   deactivate()             arrête tout et nettoie (fichiers, timers…)
 *   setConfig(config)        met à jour la config sans redémarrer
 *   getPtyEnv(paneId)        optionnel : variables TERMA_* pour un nouveau pty
 *   onHookEvent(paneId, ev)  optionnel : événement reçu du canal local, déjà
 *                            validé (panneau connu, `ev` ∈ hookEvents)
 *   onChannelError(err)      optionnel : le canal local est tombé
 *   onStatus                 callback posé par le manager
 *
 * `ctx` (fourni à activate) : { getWindow, baseDir, channel, log }.
 */
class CodeModeManager {
  /**
   * @param {{
   *   getWindow: () => Electron.BrowserWindow | null,
   *   baseDir: string,
   *   isKnownPane?: (paneId: string) => boolean,
   *   onStatus?: (id: string, status: string) => void,
   *   log?: (...args: unknown[]) => void,
   * }} options
   */
  constructor({ getWindow, baseDir, isKnownPane, onStatus, log }) {
    // garde-fou : ce dossier est supprimé récursivement à la désactivation
    if (path.basename(baseDir) !== 'code-mode') {
      throw new Error('CodeModeManager: baseDir doit être un dossier « code-mode »');
    }
    this.enabled = false;
    this.baseDir = baseDir;
    this.channel = new HookChannel(baseDir);
    this.channel.onEvent = (paneId, event) => this._dispatch(paneId, event);
    this.channel.onError = (err) => this._channelFailed(err);
    this._features = new Map();
    // par défaut aucun panneau n'est connu : tout événement est refusé
    this._isKnownPane = typeof isKnownPane === 'function' ? isKnownPane : () => false;
    const logFn = typeof log === 'function' ? log : () => {};
    this._ctx = Object.freeze({ getWindow, baseDir, channel: this.channel, log: logFn });
    this._onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.register(new ClaudeNotifyFeature());
  }

  register(feature) {
    feature.onStatus = (status) => this._onStatus(feature.id, status);
    this._features.set(feature.id, feature);
  }

  /**
   * Applique l'état poussé par le renderer. La charge utile n'est pas fiable
   * par principe : seules les features connues et leurs options booléennes
   * connues sont lues, tout le reste est ignoré.
   * @param {{ enabled?: boolean, features?: Record<string, object> }} payload
   */
  setState(payload) {
    const enabled = !!payload && payload.enabled === true;
    const configs =
      payload && payload.features && typeof payload.features === 'object'
        ? payload.features
        : {};
    this.enabled = enabled;

    // ce que chaque feature doit faire avec cette charge utile
    const plan = [];
    for (const feature of this._features.values()) {
      const raw = Object.prototype.hasOwnProperty.call(configs, feature.id)
        ? configs[feature.id]
        : null;
      const config = sanitizeConfig(feature.defaults, raw);
      const wanted =
        enabled &&
        (typeof feature.shouldRun === 'function' ? feature.shouldRun(config) : true);
      plan.push({ feature, config, wanted });
    }

    // le canal s'ouvre avant d'activer qui en a besoin…
    const needChannel = plan.some(
      ({ feature, wanted }) => wanted && Array.isArray(feature.hookEvents) && feature.hookEvents.length > 0
    );
    if (needChannel) this.channel.start();

    for (const { feature, config, wanted } of plan) {
      if (!wanted) {
        if (feature.enabled) feature.deactivate();
      } else if (feature.enabled) {
        feature.setConfig(config);
      } else {
        feature.activate(config, this._ctx);
      }
    }

    // … et se ferme une fois que plus personne ne l'utilise
    if (!needChannel) this.channel.stop();
    // plus aucune feature active (Code Mode éteint ou toutes ses sorties
    // coupées) : rien de généré ne doit traîner, restes d'un crash compris
    if (!plan.some(({ wanted }) => wanted)) this._removeWorkDir();
  }

  /**
   * Variables d'environnement d'un nouveau pty. Vide tant que le Code Mode
   * est éteint ou que le canal n'a pas pu être préparé.
   * @param {string} paneId
   * @returns {Record<string, string>}
   */
  getPtyEnv(paneId) {
    if (!this.enabled || !this.channel.running) return {};
    if (typeof paneId !== 'string' || !PANE_ID_RE.test(paneId)) return {};

    const env = {
      TERMA_PANE_ID: paneId,
      TERMA_CODE_MODE_TOKEN: this.channel.token,
    };
    for (const feature of this._features.values()) {
      if (!feature.enabled || typeof feature.getPtyEnv !== 'function') continue;
      const extra = feature.getPtyEnv(paneId) || {};
      for (const [key, value] of Object.entries(extra)) {
        // une feature ne peut ajouter que des variables TERMA_*
        if (/^TERMA_[A-Z0-9_]+$/.test(key) && typeof value === 'string' && !value.includes('\0')) {
          env[key] = value;
        }
      }
    }
    return env;
  }

  /**
   * Événement validé par le canal (format, jeton, liste fermée). Dernier
   * filtre : le panneau doit exister côté PtyManager. Aucune donnée reçue
   * n'est exécutée : seuls l'id et le type d'événement sont transmis.
   */
  _dispatch(paneId, event) {
    if (!this.enabled || !this._isKnownPane(paneId)) return;
    for (const feature of this._features.values()) {
      if (
        feature.enabled &&
        Array.isArray(feature.hookEvents) &&
        feature.hookEvents.includes(event) &&
        typeof feature.onHookEvent === 'function'
      ) {
        feature.onHookEvent(paneId, event);
      }
    }
  }

  _channelFailed(err) {
    for (const feature of this._features.values()) {
      if (feature.enabled && typeof feature.onChannelError === 'function') {
        feature.onChannelError(err);
      }
    }
  }

  /** Arrêt complet (quit de l'app) : chaque module actif nettoie derrière lui. */
  disposeAll() {
    this.enabled = false;
    for (const feature of this._features.values()) {
      if (feature.enabled) feature.deactivate();
    }
    this.channel.stop();
    this._removeWorkDir();
  }

  /** Code Mode éteint : plus aucun fichier généré ne doit traîner. */
  _removeWorkDir() {
    try {
      fs.rmSync(this.baseDir, { recursive: true, force: true });
    } catch (err) {
      console.error('[code-mode] nettoyage du dossier impossible:', err);
    }
  }
}

/** Ne garde que les clés connues, à valeur booléenne ; défaut sinon. */
function sanitizeConfig(defaults, raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of Object.keys(defaults)) {
    const value = Object.prototype.hasOwnProperty.call(src, key) ? src[key] : undefined;
    out[key] = typeof value === 'boolean' ? value : defaults[key];
  }
  return out;
}

module.exports = { CodeModeManager };
