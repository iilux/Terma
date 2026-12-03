'use strict';

const os = require('os');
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
 * État de chaque panneau (le main fait foi, le renderer l'affiche) :
 *   prompt        → running  (Claude travaille)
 *   notification  → waiting  (Claude attend une permission ou une réponse)
 *   stop          → done     (Claude a fini de répondre)
 *   retour de l'utilisateur sur le panneau (focus, frappe) :
 *                   waiting → running (il répond, Claude reprend)
 *                   done    → idle
 *   prompt du shell réaffiché (Claude quitté) : running/waiting → idle
 *
 * Notification système (option `notifications`) pour `waiting` et `done` :
 *   - seulement si la fenêtre n'a pas le focus ; avec `notifyWhenFocused`,
 *     aussi quand elle l'a, sauf pour le panneau affiché et actif ;
 *   - une seule par panneau tant que l'utilisateur n'y est pas revenu ;
 *   - les événements rapprochés (GROUP_MS) sont regroupés en une seule ;
 *   - clic : fenêtre restaurée, onglet et panneau activés.
 */

// fenêtre de regroupement des notifications
const GROUP_MS = 750;
// noms d'onglets cités dans une notification groupée
const MAX_NAMES = 3;

const TITLES = Object.freeze({
  done: 'Claude a terminé',
  waiting: 'Claude attend ta réponse',
});

const STATE_BY_EVENT = Object.freeze({
  prompt: 'running',
  notification: 'waiting',
  stop: 'done',
});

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
    this._panes = new Map(); // paneId -> 'running' | 'waiting' | 'done' (absent = idle)
    this._notified = new Set(); // panneaux déjà notifiés, en attente de retour
    this._pending = new Map(); // paneId -> 'waiting' | 'done', à regrouper
    this._flushTimer = null;
    this._shown = new Map(); // paneId -> { handle, panes: Set } (notification affichée)
    this._attention = new Set(); // panneaux notifiés depuis le dernier focus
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
    ctx.log(`claude-notify activé (${this.status})`);
  }

  deactivate() {
    if (!this.enabled) return;
    this.enabled = false;
    if (this._settingsPath) removeQuietly(this._settingsPath);
    this._settingsPath = null;
    this._cancelNotifications();
    this._panes.clear();
    this._ctx.send('codeMode:paneState', { id: this.id, reset: true });
    this._ctx.log('claude-notify désactivé');
    this._ctx = null;
    this._setStatus('off');
  }

  setConfig(config) {
    this._config = { ...config };
    if (!config.notifications) {
      this._cancelNotifications();
      if (this.status === 'notify-failed') this._setStatus('ready');
    }
    // après une erreur (canal tombé puis rouvert par le registre) : on réessaie
    if (this.status !== 'ready' && this.status !== 'notify-failed') {
      this._setStatus(this._writeHooksFile());
    }
  }

  /** Événement déjà validé par le canal et le registre (panneau connu). */
  onHookEvent(paneId, event) {
    const state = STATE_BY_EVENT[event];
    if (!state) return;
    // seulement l'id (abrégé) et l'état : jamais de contenu de Claude
    this._ctx.log(`claude-notify : ${event} → ${state} (panneau ${paneId.slice(0, 8)}…)`);
    if (state === 'running') {
      // nouveau prompt : l'utilisateur est forcément passé par ce panneau
      this._forgetNotification(paneId);
    }
    this._setPaneState(paneId, state);
    if (state === 'waiting' || state === 'done') this._queue(paneId, state);
  }

  onAck(paneId) {
    const state = this._panes.get(paneId);
    this._forgetNotification(paneId);
    if (state === 'waiting') this._setPaneState(paneId, 'running');
    else if (state === 'done') this._setPaneState(paneId, 'idle');
  }

  onShellPrompt(paneId) {
    const state = this._panes.get(paneId);
    // Claude quitté (ou interrompu) pendant qu'il travaillait ou attendait
    if (state === 'running' || state === 'waiting') {
      this._forgetNotification(paneId);
      this._setPaneState(paneId, 'idle');
    }
  }

  onPaneClosed(paneId) {
    this._forgetNotification(paneId);
    this._attention.delete(paneId);
    if (this._panes.has(paneId)) this._setPaneState(paneId, 'idle');
  }

  onWindowFocus() {
    this._attention.clear();
    this._ctx.notifier.clearAttention();
  }

  onChannelError() {
    this._setStatus('channel-error');
  }

  /** Le wrapper `claude` des shells lit ce chemin (absent = pas de wrapper). */
  getPtyEnv() {
    return this._settingsPath ? { TERMA_CLAUDE_SETTINGS: this._settingsPath } : {};
  }

  /* ------------------------------ états ---------------------------------- */

  _setPaneState(paneId, state) {
    const prev = this._panes.get(paneId) || 'idle';
    if (prev === state) return;
    if (state === 'idle') this._panes.delete(paneId);
    else this._panes.set(paneId, state);
    this._ctx.send('codeMode:paneState', { id: this.id, paneId, state });
  }

  /* -------------------------- notifications ------------------------------- */

  _queue(paneId, kind) {
    if (!this._config.notifications) return;
    if (this._notified.has(paneId)) {
      this._ctx.log('claude-notify : pas de notification (déjà notifié, en attente de ton retour sur ce panneau)');
      return;
    }
    // « attend ta réponse » l'emporte sur « a terminé »
    if (this._pending.get(paneId) !== 'waiting') this._pending.set(paneId, kind);
    if (!this._flushTimer) {
      this._flushTimer = setTimeout(() => this._flush(), GROUP_MS);
      this._flushTimer.unref?.();
    }
  }

  /** Fin de la fenêtre de regroupement : une notification pour tout le lot. */
  _flush() {
    this._flushTimer = null;
    const candidates = Array.from(this._pending.keys());
    this._pending.clear();
    if (!this.enabled || !this._config.notifications) return;

    const { notifier, getUiContext, isWindowFocused } = this._ctx;
    const focused = isWindowFocused();
    const ui = getUiContext();
    const batch = [];
    for (const paneId of candidates) {
      // l'état courant fait foi : un panneau revisité entre-temps est sorti
      const state = this._panes.get(paneId);
      if (state !== 'waiting' && state !== 'done') continue;
      if (this._notified.has(paneId)) continue;
      if (focused && (!this._config.notifyWhenFocused || paneId === ui.activePaneId)) {
        const why = this._config.notifyWhenFocused
          ? 'c’est le panneau affiché'
          : 'Terma est au premier plan ; option « Notifier même si Terma est au premier plan » coupée';
        this._ctx.log(`claude-notify : pas de notification (${why})`);
        continue;
      }
      batch.push({ paneId, state });
    }
    if (batch.length === 0) return;

    if (!notifier.isSupported()) {
      this._setStatus('notify-unsupported');
      return;
    }
    // « attend ta réponse » d'abord : c'est lui que le clic ouvre
    batch.sort((a, b) => (a.state === b.state ? 0 : a.state === 'waiting' ? -1 : 1));
    const { title, body } = this._message(batch, ui);
    const target = batch[0].paneId;
    const handle = notifier.show({
      title,
      body,
      silent: !this._config.sound,
      onClick: () => this._onClick(target),
      onShown: () => this._ctx?.log('claude-notify : notification acceptée par le système'),
      onFailed: (error) => {
        this._ctx.log(`claude-notify : notification refusée par le système (${error})`);
        this._setStatus('notify-failed');
      },
    });
    const panes = new Set(batch.map((b) => b.paneId));
    for (const paneId of panes) {
      this._notified.add(paneId);
      if (handle) this._shown.set(paneId, { handle, panes });
      if (!focused) this._attention.add(paneId);
    }
    if (!focused) notifier.requestAttention(this._attention.size);
    this._ctx.log(`claude-notify : notification « ${title} » (${batch.length} panneau(x))`);
  }

  /** Titre et corps. Sans `showTabName`, ni nom d'onglet ni dossier. */
  _message(batch, ui) {
    const title = TITLES[batch[0].state];
    if (batch.length === 1) {
      const info = ui.panes.get(batch[0].paneId);
      if (!this._config.showTabName || !info) return { title, body: 'Dans un terminal Terma' };
      const folder = displayPath(info.cwd);
      const parts = [info.title, folder].filter(Boolean);
      return { title, body: parts.join(' — ') || 'Dans un terminal Terma' };
    }
    const count = `Dans ${batch.length} terminaux`;
    if (!this._config.showTabName) return { title, body: count };
    const names = [];
    for (const { paneId } of batch) {
      const name = ui.panes.get(paneId)?.title;
      if (name && !names.includes(name)) names.push(name);
    }
    if (names.length === 0) return { title, body: count };
    const shown = names.slice(0, MAX_NAMES).join(', ');
    const more = names.length > MAX_NAMES ? ` +${names.length - MAX_NAMES}` : '';
    return { title, body: `${count} : ${shown}${more}` };
  }

  _onClick(paneId) {
    if (!this.enabled) return;
    this._ctx.notifier.showWindow();
    // le renderer active l'onglet et le panneau ; son focus fera l'ack
    this._ctx.send('codeMode:focusPane', { id: this.id, paneId });
  }

  /** L'utilisateur est revenu sur ce panneau : notification suivante autorisée. */
  _forgetNotification(paneId) {
    this._pending.delete(paneId);
    this._notified.delete(paneId);
    const shown = this._shown.get(paneId);
    if (!shown) return;
    this._shown.delete(paneId);
    shown.panes.delete(paneId);
    // notification groupée : retirée quand tous ses panneaux ont été revus
    if (shown.panes.size === 0) shown.handle.close();
  }

  _cancelNotifications() {
    if (this._flushTimer) clearTimeout(this._flushTimer);
    this._flushTimer = null;
    this._pending.clear();
    this._notified.clear();
    this._shown.clear();
    this._attention.clear();
    if (this._ctx) {
      this._ctx.notifier.closeAll();
      this._ctx.notifier.clearAttention();
    }
  }

  /* ------------------------------ fichiers -------------------------------- */

  /** @returns {'ready' | 'unsupported-path' | 'channel-error' | 'error'} */
  _writeHooksFile() {
    const { channel, baseDir } = this._ctx;
    if (!channel.running) return 'channel-error';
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

/** Dossier lisible : ~ pour le dossier personnel, fin du chemin si trop long. */
function displayPath(cwd) {
  if (!cwd) return '';
  let p = cwd;
  const home = os.homedir();
  if (home && (p === home || p.startsWith(home + path.sep))) p = '~' + p.slice(home.length);
  if (p.length <= 60) return p;
  const parts = p.split(/[\\/]/).filter(Boolean);
  return '…' + path.sep + parts.slice(-2).join(path.sep);
}

module.exports = { ClaudeNotifyFeature, buildHooksSettings, displayPath };
