'use strict';

/**
 * Code Mode : savoir quand Claude Code a fini de répondre ou attend une
 * action, avec un indicateur dans l'app et une notification système.
 *
 * Respecte le contrat du registre (voir ./index.js).
 *
 * Étape 1 : le module existe et suit l'état activé/config poussé par le
 * renderer. Les hooks, le canal local et les notifications arrivent aux
 * étapes suivantes.
 */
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
    this.enabled = false;
    this.status = 'off';
    this.onStatus = null; // posé par le manager

    this._config = { ...this.defaults };
    this._ctx = null;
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
    console.info('[code-mode] claude-notify activé');
    this._setStatus('ready');
  }

  deactivate() {
    if (!this.enabled) return;
    this.enabled = false;
    this._ctx = null;
    console.info('[code-mode] claude-notify désactivé');
    this._setStatus('off');
  }

  setConfig(config) {
    this._config = { ...config };
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }
}

module.exports = { ClaudeNotifyFeature };
