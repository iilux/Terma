'use strict';

const fs = require('fs');
const path = require('path');
const { HookChannel, PANE_ID_RE } = require('./hook-channel');
const { ClaudeSettingsFile } = require('./claude-settings');
const { ClaudeNotifyFeature } = require('./claude-notify');
const { ClaudeQuotaFeature } = require('./claude-quota');
const { ClaudeReopenFeature } = require('./claude-reopen');
const { ClaudeProjectsFeature } = require('./claude-projects');
const { ImageDropFeature } = require('./image-drop');
const { NULL_NOTIFIER } = require('./notifier');

// Contexte d'interface poussé par le renderer (onglet et dossier de chaque
// panneau, pour le texte des notifications) : bornes de taille.
const MAX_UI_PANES = 256;
const MAX_TITLE_CHARS = 80;
const MAX_CWD_CHARS = 1024;
// caractères de contrôle, invisibles et de direction (anti-usurpation
// d'affichage dans une notification système)
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const EMPTY_UI_CONTEXT = Object.freeze({ activePaneId: null, panes: new Map() });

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
 *   usesWorkDir              optionnel : true = écrit dans `baseDir` même sans
 *                            canal local (le dossier est alors conservé)
 *   shouldRun(config)        optionnel : false = inutile de tourner avec
 *                            cette config (ex. toutes les sorties coupées)
 *   activate(config, ctx)    démarre la fonctionnalité
 *   deactivate()             arrête tout et nettoie (fichiers, timers…)
 *   setConfig(config)        met à jour la config sans redémarrer
 *   getPtyEnv(paneId)        optionnel : variables TERMA_* pour un nouveau pty
 *   onHookEvent(paneId, ev, data)  optionnel : événement reçu du canal local,
 *                            déjà validé (panneau connu, `ev` ∈ hookEvents) ;
 *                            `data` n'existe que pour `quota`
 *   onChannelError(err)      optionnel : le canal local est tombé
 *   onAck(paneId)            optionnel : l'utilisateur est revenu sur ce
 *                            panneau (focus ou frappe)
 *   onShellPrompt(paneId)    optionnel : le shell du panneau a réaffiché son
 *                            prompt (le programme lancé s'est terminé)
 *   onPaneClosed(paneId)     optionnel : le pty du panneau n'existe plus
 *   onWindowFocus()          optionnel : la fenêtre de Terma a repris le focus
 *   onStatus                 callback posé par le manager
 *
 * `ctx` (fourni à activate) :
 *   getWindow, baseDir, channel, log, notifier (./notifier.js),
 *   dataDir (userData), projectsDir (où créer les nouveaux projets),
 *   claudeSettings           réglages passés à Claude Code, un fragment par
 *                            feature (./claude-settings.js)
 *   send(channel, payload)   message au renderer (canaux « codeMode:* »)
 *   getUiContext()           { activePaneId, panes: Map(id → { title, cwd }) }
 *   isWindowFocused()        la fenêtre est visible et a le focus
 */
class CodeModeManager {
  /**
   * @param {{
   *   getWindow: () => Electron.BrowserWindow | null,
   *   baseDir: string,
   *   dataDir: string,
   *   projectsDir: string,
   *   isKnownPane?: (paneId: string) => boolean,
   *   onStatus?: (id: string, status: string) => void,
   *   log?: (...args: unknown[]) => void,
   *   notifier?: import('./notifier').SystemNotifier,
   * }} options
   */
  constructor({ getWindow, baseDir, dataDir, projectsDir, isKnownPane, onStatus, log, notifier }) {
    // garde-fou : ce dossier est supprimé récursivement à la désactivation
    if (path.basename(baseDir) !== 'code-mode') {
      throw new Error('CodeModeManager: baseDir doit être un dossier « code-mode »');
    }
    this.enabled = false;
    this.baseDir = baseDir;
    this.channel = new HookChannel(baseDir);
    this.channel.onEvent = (paneId, event, data) => this._dispatch(paneId, event, data);
    this.channel.onError = (err) => this._channelFailed(err);
    this.claudeSettings = new ClaudeSettingsFile(baseDir);
    this._features = new Map();
    // par défaut aucun panneau n'est connu : tout événement est refusé
    this._isKnownPane = typeof isKnownPane === 'function' ? isKnownPane : () => false;
    const logFn = typeof log === 'function' ? log : () => {};
    this._uiContext = EMPTY_UI_CONTEXT;
    this._ctx = Object.freeze({
      getWindow,
      baseDir,
      dataDir,
      projectsDir,
      channel: this.channel,
      claudeSettings: this.claudeSettings,
      log: logFn,
      notifier: notifier || NULL_NOTIFIER,
      send: (channel, payload) => this._send(getWindow, channel, payload),
      getUiContext: () => this._uiContext,
      isWindowFocused: () => {
        const win = getWindow?.();
        return (
          !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()
        );
      },
    });
    this._onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.register(new ClaudeNotifyFeature());
    this.register(new ClaudeQuotaFeature());
    this.register(new ClaudeReopenFeature());
    this.register(new ClaudeProjectsFeature());
    this.register(new ImageDropFeature());
  }

  register(feature) {
    feature.onStatus = (status) => this._onStatus(feature.id, status);
    this._features.set(feature.id, feature);
  }

  /** Une feature ACTIVE, pour les appels IPC qui lui sont propres ; null sinon. */
  active(id) {
    const feature = this._features.get(id);
    return this.enabled && feature?.enabled ? feature : null;
  }

  /**
   * Applique l'état poussé par le renderer. La charge utile n'est pas fiable
   * par principe : seules les features connues et leurs options booléennes
   * connues sont lues, tout le reste est ignoré.
   * @param {{ enabled?: boolean, features?: Record<string, object> }} payload
   */
  setState(payload) {
    const enabled = !!payload && payload.enabled === true;
    // éteint : on oublie aussi les noms d'onglets et les dossiers reçus
    if (!enabled) this._uiContext = EMPTY_UI_CONTEXT;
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
    // sans feature qui s'en sert, rien de généré ne doit traîner, restes d'un
    // crash compris
    const needWorkDir =
      needChannel || plan.some(({ feature, wanted }) => wanted && feature.usesWorkDir === true);
    if (!needWorkDir) this._removeWorkDir();
  }

  /**
   * Variables d'environnement d'un nouveau pty. Vide tant que le Code Mode
   * est éteint. L'id de panneau et le jeton ne sont donnés que si le canal
   * local est ouvert.
   * @param {string} paneId
   * @returns {Record<string, string>}
   */
  getPtyEnv(paneId) {
    if (!this.enabled) return {};
    if (typeof paneId !== 'string' || !PANE_ID_RE.test(paneId)) return {};

    const env = {};
    if (this.channel.running) {
      env.TERMA_PANE_ID = paneId;
      env.TERMA_CODE_MODE_TOKEN = this.channel.token;
    }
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
    // le wrapper `claude` des shells lit ce chemin (absent = pas de wrapper)
    if (this.channel.running && this.claudeSettings.path) {
      env.TERMA_CLAUDE_SETTINGS = this.claudeSettings.path;
    }
    return env;
  }

  /**
   * Événement validé par le canal (format, jeton, liste fermée). Dernier
   * filtre : le panneau doit exister côté PtyManager. Aucune donnée reçue
   * n'est exécutée : seuls l'id, le type d'événement et les nombres d'un
   * quota sont transmis.
   */
  _dispatch(paneId, event, data) {
    if (!this.enabled || !this._isKnownPane(paneId)) return;
    for (const feature of this._features.values()) {
      if (
        feature.enabled &&
        Array.isArray(feature.hookEvents) &&
        feature.hookEvents.includes(event) &&
        typeof feature.onHookEvent === 'function'
      ) {
        feature.onHookEvent(paneId, event, data);
      }
    }
  }

  /**
   * Contexte d'interface du renderer : panneau actif et, par panneau, le nom
   * de son onglet et son dossier. Données d'affichage uniquement, nettoyées
   * et bornées ; ignorées tant que le Code Mode est éteint.
   */
  setUiContext(raw) {
    this._uiContext = this.enabled ? sanitizeUiContext(raw) : EMPTY_UI_CONTEXT;
  }

  /** L'utilisateur est revenu sur ce panneau (focus ou frappe). */
  ack(paneId) {
    if (this._validPane(paneId)) this._callHook('onAck', paneId);
  }

  /** Le shell du panneau a réaffiché son prompt (OSC 7). */
  shellPrompt(paneId) {
    if (this._validPane(paneId)) this._callHook('onShellPrompt', paneId);
  }

  /** Le pty du panneau s'est terminé ou a été tué. */
  paneClosed(paneId) {
    if (this._validPane(paneId)) this._callHook('onPaneClosed', paneId);
  }

  windowFocused() {
    if (this.enabled) this._callHook('onWindowFocus');
  }

  _validPane(paneId) {
    return this.enabled && typeof paneId === 'string' && PANE_ID_RE.test(paneId);
  }

  /** Appelle un hook optionnel sur chaque feature active ; une erreur reste isolée. */
  _callHook(hook, ...args) {
    for (const feature of this._features.values()) {
      if (!feature.enabled || typeof feature[hook] !== 'function') continue;
      try {
        feature[hook](...args);
      } catch (err) {
        console.error(`[code-mode] ${feature.id}.${hook}:`, err);
      }
    }
  }

  _send(getWindow, channel, payload) {
    if (typeof channel !== 'string' || !channel.startsWith('codeMode:')) return;
    const win = getWindow?.();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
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
    this._uiContext = EMPTY_UI_CONTEXT;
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

/** Texte d'affichage : sans caractères de contrôle ni invisibles, borné. */
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_TEXT_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Contexte d'interface venant du renderer : jamais fiable par principe. */
function sanitizeUiContext(raw) {
  if (!raw || typeof raw !== 'object') return EMPTY_UI_CONTEXT;
  const activePaneId =
    typeof raw.activePaneId === 'string' && PANE_ID_RE.test(raw.activePaneId)
      ? raw.activePaneId
      : null;
  const panes = new Map();
  const src = raw.panes && typeof raw.panes === 'object' && !Array.isArray(raw.panes) ? raw.panes : {};
  for (const id of Object.keys(src)) {
    if (panes.size >= MAX_UI_PANES) break;
    const info = src[id];
    if (!PANE_ID_RE.test(id) || !info || typeof info !== 'object') continue;
    panes.set(
      id,
      Object.freeze({
        title: cleanText(info.title, MAX_TITLE_CHARS),
        cwd: cleanText(info.cwd, MAX_CWD_CHARS),
      })
    );
  }
  return Object.freeze({ activePaneId, panes });
}

module.exports = { CodeModeManager, sanitizeUiContext };
