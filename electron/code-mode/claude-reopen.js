'use strict';

/**
 * Code Mode : rouvrir Claude Code à la restauration d'une session.
 *
 * Quand un panneau est restauré alors que Claude y tournait à la dernière
 * sauvegarde, le renderer retape `claude` dans son nouveau shell. C'est une
 * nouvelle session Claude : ni la conversation ni les options de lancement
 * ne sont reprises.
 *
 * Détection : le wrapper `claude` des shells (../pty-manager.js) émet une
 * séquence OSC privée au lancement ; le retour du prompt (OSC 7) signale que
 * Claude est fermé. Les deux sont lues par le renderer (TerminalView.jsx),
 * qui sauvegarde un simple booléen par panneau. Ce module ne fait donc
 * qu'activer le signal : ni canal local, ni fichier, ni réglage Claude.
 */
class ClaudeReopenFeature {
  constructor() {
    this.id = 'claude-reopen';
    this.name = 'Claude Code : réouverture';
    // ⚠ doit refléter CODE_MODE_FEATURES (src/codeMode.js)
    this.defaults = Object.freeze({ reopen: true });
    this.enabled = false;
    this.status = 'off';
    this.onStatus = null; // posé par le manager
  }

  shouldRun(config) {
    return config.reopen;
  }

  activate() {
    this.enabled = true;
    this._setStatus('ready');
  }

  deactivate() {
    this.enabled = false;
    this._setStatus('off');
  }

  setConfig() {}

  getPtyEnv() {
    return { TERMA_CLAUDE_REOPEN: '1' };
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }
}

module.exports = { ClaudeReopenFeature };
