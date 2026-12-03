'use strict';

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
 * actif, donc rien ne tourne et rien n'est injecté dans les shells.
 *
 * Contrat d'une fonctionnalité :
 *   id, name                 identité (l'id est aussi la clé côté réglages)
 *   defaults                 options booléennes et leurs valeurs par défaut
 *   enabled, status          état courant, lisible à tout moment
 *   shouldRun(config)        optionnel : false = inutile de tourner avec
 *                            cette config (ex. toutes les sorties coupées)
 *   activate(config, ctx)    démarre la fonctionnalité
 *   deactivate()             arrête tout et nettoie (fichiers, timers…)
 *   setConfig(config)        met à jour la config sans redémarrer
 *   onStatus                 callback posé par le manager
 *
 * `ctx` (fourni à activate) : { getWindow, baseDir } — baseDir est le
 * dossier de travail réservé au Code Mode (userData/code-mode).
 */
class CodeModeManager {
  /**
   * @param {{
   *   getWindow: () => Electron.BrowserWindow | null,
   *   baseDir: string,
   *   onStatus?: (id: string, status: string) => void,
   * }} options
   */
  constructor({ getWindow, baseDir, onStatus }) {
    this.enabled = false;
    this._features = new Map();
    this._ctx = Object.freeze({ getWindow, baseDir });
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

    for (const feature of this._features.values()) {
      const raw = Object.prototype.hasOwnProperty.call(configs, feature.id)
        ? configs[feature.id]
        : null;
      const config = sanitizeConfig(feature.defaults, raw);
      const wanted =
        enabled &&
        (typeof feature.shouldRun === 'function' ? feature.shouldRun(config) : true);

      if (!wanted) {
        if (feature.enabled) feature.deactivate();
      } else if (feature.enabled) {
        feature.setConfig(config);
      } else {
        feature.activate(config, this._ctx);
      }
    }
  }

  /** Arrêt complet (quit de l'app) : chaque module actif nettoie derrière lui. */
  disposeAll() {
    this.enabled = false;
    for (const feature of this._features.values()) {
      if (feature.enabled) feature.deactivate();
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
