'use strict';

/**
 * Code Mode : notifications système et signaux d'attention (badge du Dock,
 * clignotement de la barre des tâches).
 *
 * Les API d'Electron sont injectées par main.js : ce module ne fait aucun
 * `require('electron')`, ce qui permet de le remplacer par un faux dans les
 * tests. Le contenu affiché (titre, corps) est préparé par la feature.
 */

// Notifications gardées en mémoire : sous Windows, un objet Notification
// ramassé par le GC perd ses écouteurs (le clic ne ferait plus rien).
const MAX_LIVE = 8;

class SystemNotifier {
  /**
   * @param {{
   *   Notification: typeof Electron.Notification,
   *   app: Electron.App,
   *   getWindow: () => Electron.BrowserWindow | null,
   *   showWindow: () => void,
   *   platform?: string,
   * }} deps
   */
  constructor({ Notification, app, getWindow, showWindow, platform = process.platform }) {
    this._Notification = Notification;
    this._app = app;
    this._getWindow = getWindow;
    this._showWindow = showWindow;
    this._platform = platform;
    this._live = new Set();
  }

  isSupported() {
    try {
      return !!this._Notification && this._Notification.isSupported();
    } catch (err) {
      return false;
    }
  }

  /**
   * Affiche une notification. Renvoie une poignée `{ close() }`, ou null si
   * l'affichage a échoué tout de suite.
   * @param {{ title: string, body: string, silent: boolean, onClick?: () => void,
   *           onShown?: () => void, onFailed?: (error: string) => void }} opts
   */
  show({ title, body, silent, onClick, onShown, onFailed }) {
    let n;
    try {
      n = new this._Notification({ title, body, silent: !!silent });
    } catch (err) {
      onFailed?.(String(err));
      return null;
    }
    this._live.add(n);
    if (this._live.size > MAX_LIVE) {
      const oldest = this._live.values().next().value;
      this._close(oldest);
    }
    n.on('click', () => {
      this._live.delete(n);
      onClick?.();
    });
    // acceptée par le système (son affichage dépend encore de ses réglages :
    // style des alertes, mode Concentration…)
    n.on('show', () => onShown?.());
    n.on('failed', (_event, error) => {
      this._live.delete(n);
      onFailed?.(String(error || 'échec'));
    });
    try {
      n.show();
    } catch (err) {
      this._live.delete(n);
      onFailed?.(String(err));
      return null;
    }
    return { close: () => this._close(n) };
  }

  /** Ferme toutes les notifications encore affichées ou dans le centre. */
  closeAll() {
    for (const n of Array.from(this._live)) this._close(n);
  }

  /**
   * Attire l'attention sans voler le focus : badge du Dock (macOS),
   * clignotement du bouton de la barre des tâches (Windows).
   * @param {number} count nombre de terminaux qui attendent l'utilisateur
   */
  requestAttention(count) {
    try {
      if (this._platform === 'darwin') {
        this._app?.dock?.setBadge(count > 0 ? String(count) : '');
      } else if (this._platform === 'win32') {
        const win = this._getWindow?.();
        if (win && !win.isDestroyed()) win.flashFrame(true);
      }
    } catch (err) {
      /* cosmétique */
    }
  }

  /** Retour de l'utilisateur dans Terma (ou Code Mode coupé). */
  clearAttention() {
    try {
      if (this._platform === 'darwin') {
        this._app?.dock?.setBadge('');
      } else if (this._platform === 'win32') {
        const win = this._getWindow?.();
        if (win && !win.isDestroyed()) win.flashFrame(false);
      }
    } catch (err) {
      /* cosmétique */
    }
  }

  /** Restaure la fenêtre (réduite, cachée dans le tray ou en arrière-plan). */
  showWindow() {
    this._showWindow?.();
  }

  _close(n) {
    this._live.delete(n);
    try {
      n.close();
    } catch (err) {
      /* déjà fermée */
    }
  }
}

/** Remplaçant inerte : tant que main.js n'a rien fourni, aucune notification. */
const NULL_NOTIFIER = Object.freeze({
  isSupported: () => false,
  show: () => null,
  closeAll: () => {},
  requestAttention: () => {},
  clearAttention: () => {},
  showWindow: () => {},
});

module.exports = { SystemNotifier, NULL_NOTIFIER };
