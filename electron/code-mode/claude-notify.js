'use strict';

const path = require('path');
const { writePrivateFile, removeQuietly } = require('./hook-channel');

/**
 * Code Mode : savoir quand Claude Code a fini de répondre ou attend une
 * action, avec un indicateur dans l'app et une notification système.
 *
 * Respecte le contrat du registre (voir ./index.js).
 *
 * Détection : hooks officiels de Claude Code, jamais d'analyse de la sortie.
 * Les fichiers de l'utilisateur (~/.claude/settings.json, .claude/ du projet,
 * rc du shell) ne sont jamais touchés : Terma génère son propre fichier de
 * réglages, que le wrapper `claude` des shells Terma passe à Claude via
 * `--settings`. Claude l'ajoute à ceux de l'utilisateur (les hooks de chaque
 * source se cumulent, ils ne se remplacent pas).
 *
 * Étape 2 : génération du fichier de hooks + variable TERMA_CLAUDE_SETTINGS.
 * Réception des événements, indicateurs et notifications : étapes suivantes.
 */

// Notification : uniquement ce qui attend vraiment une action de
// l'utilisateur. `idle_prompt` (60 s après la fin) ferait doublon avec Stop.
const NOTIFICATION_MATCHER = 'permission_prompt|elicitation_dialog|elicitation_url_dialog';

/**
 * Hook commande : `async` = tourne en arrière-plan, ne ralentit jamais Claude.
 * `timeout` ne sert qu'aux versions de Claude Code qui ignorent `async`
 * (le client a de toute façon son propre délai dur de 2 s).
 */
function commandHook(command) {
  return { type: 'command', command, async: true, timeout: 10 };
}

/** Contenu de claude-hooks.json, ou null si une commande n'a pas pu être construite. */
function buildHooksSettings(channel) {
  const stop = channel.hookCommand('stop');
  const waiting = channel.hookCommand('notification');
  const prompt = channel.hookCommand('prompt');
  if (!stop || !waiting || !prompt) return null;
  return {
    hooks: {
      // Claude a fini de répondre → « terminé »
      Stop: [{ hooks: [commandHook(stop)] }],
      // Claude attend une permission ou une réponse → « attend ta réponse »
      Notification: [{ matcher: NOTIFICATION_MATCHER, hooks: [commandHook(waiting)] }],
      // question à choix posée par Claude → « attend ta réponse » aussi
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [commandHook(waiting)] }],
      // prompt envoyé → « en cours »
      UserPromptSubmit: [{ hooks: [commandHook(prompt)] }],
    },
  };
}

class ClaudeNotifyFeature {
  constructor() {
    this.id = 'claude-notify';
    this.name = 'Claude Code : fin de réponse';
    // ⚠ doit refléter CODE_MODE_FEATURES (src/codeMode.js)
    this.defaults = Object.freeze({
      notifications: true,
      showTabName: true,
      indicator: true,
      sound: false,
      notifyWhenFocused: false,
    });
    this.hookEvents = Object.freeze(['stop', 'notification', 'prompt']);
    this.enabled = false;
    this.status = 'off';
    this.onStatus = null; // posé par le manager

    this._config = { ...this.defaults };
    this._ctx = null;
    this._settingsPath = null; // claude-hooks.json, une fois écrit
  }

  /** Ni notification ni indicateur : rien à faire, le module reste éteint. */
  shouldRun(config) {
    return config.notifications || config.indicator;
  }

  activate(config, ctx) {
    if (this.enabled) return;
    this.enabled = true;
    this._ctx = ctx;
    this._config = { ...config };
    this._setStatus(this._writeHooksFile());
    console.info(`[code-mode] claude-notify activé (${this.status})`);
  }

  deactivate() {
    if (!this.enabled) return;
    this.enabled = false;
    if (this._settingsPath) removeQuietly(this._settingsPath);
    this._settingsPath = null;
    this._ctx = null;
    console.info('[code-mode] claude-notify désactivé');
    this._setStatus('off');
  }

  setConfig(config) {
    this._config = { ...config };
  }

  /** Le wrapper `claude` des shells lit ce chemin (absent = pas de wrapper). */
  getPtyEnv() {
    return this._settingsPath ? { TERMA_CLAUDE_SETTINGS: this._settingsPath } : {};
  }

  /** @returns {'ready' | 'unsupported-path' | 'error'} */
  _writeHooksFile() {
    const { channel, baseDir } = this._ctx;
    if (!channel.running) return 'error';
    const settings = buildHooksSettings(channel);
    if (!settings) return 'unsupported-path';
    const file = path.join(baseDir, 'claude-hooks.json');
    try {
      writePrivateFile(file, JSON.stringify(settings, null, 2) + '\n');
      this._settingsPath = file;
      return 'ready';
    } catch (err) {
      console.error('[code-mode] écriture de claude-hooks.json impossible:', err);
      return 'error';
    }
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }
}

module.exports = { ClaudeNotifyFeature, buildHooksSettings };
