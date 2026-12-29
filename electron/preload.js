'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * Pont sécurisé renderer <-> main.
 * Le renderer n'a JAMAIS accès direct à node, node-pty ou au filesystem :
 * tout passe par ces fonctions explicitement exposées (contextIsolation: true).
 */

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  // renvoie une fonction de désinscription
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('terma', {
  platform: process.platform,

  pty: {
    create: (opts) => ipcRenderer.invoke('pty:create', opts),
    write: (id, data) => ipcRenderer.send('pty:write', { id, data }),
    resize: (id, cols, rows) => ipcRenderer.send('pty:resize', { id, cols, rows }),
    kill: (id) => ipcRenderer.send('pty:kill', { id }),
    defaultShell: () => ipcRenderer.invoke('pty:defaultShell'),
    onData: (cb) => subscribe('pty:data', cb),
    onExit: (cb) => subscribe('pty:exit', cb),
    onCwd: (cb) => subscribe('pty:cwd', cb),
  },

  app: {
    // « continuer en arrière-plan à la fermeture » (réglage persisté côté renderer)
    setBackgroundMode: (enabled) => ipcRenderer.send('app:setBackgroundMode', !!enabled),
    // version réelle du package.json : le renderer n'y a pas accès
    getVersion: () => ipcRenderer.invoke('app:getVersion'),
  },

  updates: {
    // lecture du manifeste sur la branche main ; n'installe jamais rien
    check: () => ipcRenderer.invoke('update:check'),
  },

  menu: {
    // macOS : items de la barre de menus système (main.js) → actions de l'app
    onAction: (cb) => subscribe('menu:action', cb),
  },

  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onMaximizeChange: (cb) => subscribe('window:maximized', cb),
  },

  session: {
    load: () => ipcRenderer.invoke('session:load'),
    save: (data) => ipcRenderer.invoke('session:save', data),
    clear: () => ipcRenderer.invoke('session:clear'),
    // le main demande un instantané (ex: repli dans la barre système)
    onSaveRequest: (cb) => subscribe('session:requestSave', cb),
    // export/import d'un onglet en fichier .termasession (dialogues OS)
    exportTab: (payload, suggestedName) =>
      ipcRenderer.invoke('session:exportTab', { payload, suggestedName }),
    importTab: () => ipcRenderer.invoke('session:importTab'),
  },

  recents: {
    // dossiers récents (page d'accueil) — { home, items: [{ path, at }] }
    list: () => ipcRenderer.invoke('recents:list'),
    add: (cwd) => ipcRenderer.send('recents:add', cwd),
    remove: (cwd) => ipcRenderer.invoke('recents:remove', cwd),
  },

  themes: {
    list: () => ipcRenderer.invoke('themes:list'),
    save: (fileName, data) => ipcRenderer.invoke('themes:save', { fileName, data }),
    delete: (fileName) => ipcRenderer.invoke('themes:delete', { fileName }),
    import: () => ipcRenderer.invoke('themes:import'),
    export: (fileName, data) => ipcRenderer.invoke('themes:export', { fileName, data }),
    openFolder: () => ipcRenderer.send('themes:openFolder'),
  },

  background: {
    pick: () => ipcRenderer.invoke('background:pick'),
    load: (filePath) => ipcRenderer.invoke('background:load', filePath),
  },

  integrations: {
    setState: (id, enabled, config) =>
      ipcRenderer.send('integrations:setState', { id, enabled, config }),
    updatePresence: (payload) => ipcRenderer.send('presence:update', payload),
    onStatus: (cb) => subscribe('integrations:status', cb),
  },

  // Code Mode (fonctions IA opt-in) : { enabled, features: { [id]: config } }
  codeMode: {
    setState: (state) => ipcRenderer.send('codeMode:setState', state),
    onStatus: (cb) => subscribe('codeMode:status', cb),
    // l'utilisateur est revenu sur ce panneau (focus ou frappe)
    ack: (paneId) => ipcRenderer.send('codeMode:ack', paneId),
    // { activePaneId, panes: { [paneId]: { title, cwd } } }
    setContext: (ctx) => ipcRenderer.send('codeMode:context', ctx),
    // { id, paneId, state: idle|running|waiting|done } ou { id, reset: true }
    onPaneState: (cb) => subscribe('codeMode:paneState', cb),
    // clic sur une notification : { id, paneId } à activer
    onFocusPane: (cb) => subscribe('codeMode:focusPane', cb),
    // quota Claude : { id, available, quota: { fiveHour, sevenDay, receivedAt } | null }
    onQuota: (cb) => subscribe('codeMode:quota', cb),
  },

  // Code Mode : projets et mémoire. Réponses : { ok } ou { error, code }.
  // `scope` : 'global' ou l'id d'un projet (jamais un chemin).
  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    create: (name) => ipcRenderer.invoke('projects:create', name),
    // boîte de dialogue OS, puis confirmation du dossier choisi
    pick: () => ipcRenderer.invoke('projects:pick'),
    confirmPick: (options) => ipcRenderer.invoke('projects:confirmPick', options),
    remove: (id) => ipcRenderer.invoke('projects:remove', id),
    open: (id) => ipcRenderer.invoke('projects:open', id),
    reveal: (scope) => ipcRenderer.invoke('projects:reveal', scope),
    notes: (scope) => ipcRenderer.invoke('projects:notes', scope),
    readNote: (scope, name) => ipcRenderer.invoke('projects:readNote', scope, name),
    writeNote: (scope, change) => ipcRenderer.invoke('projects:writeNote', scope, change),
    removeNote: (scope, name) => ipcRenderer.invoke('projects:removeNote', scope, name),
    watch: (scope) => ipcRenderer.invoke('projects:watch', scope),
    unwatch: () => ipcRenderer.invoke('projects:unwatch'),
    onChanged: (cb) => subscribe('codeMode:memoryChanged', cb),
  },

  // Code Mode : fichiers glissés sur un terminal
  drop: {
    // '' si le fichier n'existe pas sur le disque (image d'un navigateur)
    pathOf: (file) => webUtils.getPathForFile(file),
    saveImage: (bytes) => ipcRenderer.invoke('drop:saveImage', bytes),
  },

  clipboard: {
    write: (text) => ipcRenderer.send('clipboard:write', text),
    read: () => ipcRenderer.invoke('clipboard:read'),
  },

  openExternal: (url) => ipcRenderer.send('shell:openExternal', url),
});
