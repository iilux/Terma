'use strict';

const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  Notification,
  Tray,
  nativeImage,
  clipboard,
  shell,
  dialog,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { PtyManager } = require('./pty-manager');
const { IntegrationManager } = require('./integrations');
const { CodeModeManager } = require('./code-mode');
const { SystemNotifier } = require('./code-mode/notifier');
const { checkForUpdate } = require('./updater');

const isDev = !app.isPackaged;
const isMac = process.platform === 'darwin';

let mainWindow = null;
let ptyManager = null;
let integrations = null;
let codeMode = null;

/* --------------------------- mode arrière-plan --------------------------- */
// Fermer la fenêtre n'arrête pas Terma : l'app se replie dans la barre système
// et les shells (donc builds, serveurs, ssh…) continuent de tourner. Rouvrir
// la fenêtre remet l'état vivant, à l'octet près. Piloté par le réglage
// `keepInBackground` du renderer (défaut : activé).
let tray = null;
let isQuitting = false;
let backgroundMode = true; // doit refléter DEFAULT_SETTINGS.keepInBackground (App.jsx)
let trayBalloonShown = false;

// Une seule instance : relancer Terma rouvre la fenêtre existante (sinon les
// shells vivraient dans une instance et la fenêtre dans une autre).
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

const userData = () => app.getPath('userData');
const sessionFile = () => path.join(userData(), 'session.json');
const recentsFile = () => path.join(userData(), 'recents.json');
const themesDir = () => path.join(userData(), 'themes');

/**
 * Nom de fichier de thème sûr : pas de chemin, charset restreint, extension
 * imposée (.termatheme ou .json). Renvoie null si irrécupérable.
 */
function safeThemeFileName(name) {
  const base = path.basename(String(name || ''));
  if (!/^[a-z0-9._-]+$/i.test(base)) return null;
  if (base.endsWith('.termatheme') || base.endsWith('.json')) return base;
  return base + '.termatheme';
}

/** Crée les dossiers attendus au premier lancement (themes/extensions — Phases 4 & 5). */
function ensureUserDirs() {
  for (const name of ['themes', 'extensions']) {
    try {
      fs.mkdirSync(path.join(userData(), name), { recursive: true });
    } catch (err) {
      /* ignore */
    }
  }
}

/** Nom du fichier d'icône de fenêtre : .ico sur Windows, .png ailleurs. */
function windowIconName() {
  return process.platform === 'win32' ? 'icon.ico' : 'icon.png';
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 640,
    minHeight: 380,
    // Pas de titlebar OS — on la dessine nous-mêmes. Sur macOS on conserve les
    // « feux » natifs (fermer/réduire/agrandir), incrustés dans la titlebar
    // custom (40px de haut → feux centrés), convention attendue sur Mac.
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 14 } }
      : { frame: false }),
    backgroundColor: '#0d0d0d',
    // En prod l'icône vient de l'exe ; en dev build/ n'est pas packagé,
    // on la fournit pour la taskbar (le .ico sur Windows pour un rendu net).
    ...(isDev ? { icon: path.join(__dirname, '..', 'build', windowIconName()) } : {}),
    show: false,
    title: 'Terma',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // fenêtre cachée dans le tray : xterm doit continuer à consommer le flux
      // des shells (ses timers seraient sinon ralentis à ~1 Hz)
      backgroundThrottling: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  if (isDev) {
    mainWindow.loadURL('http://127.0.0.1:5173');
    // DevTools ne s'ouvre PLUS automatiquement — bascule manuelle via F12 / Ctrl+Shift+I
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  // Raccourci pour ouvrir/fermer les DevTools à la demande (dev comme prod)
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = (input.key || '').toLowerCase();
    if (
      key === 'f12' ||
      (input.control && input.shift && key === 'i') ||
      (isMac && input.meta && input.alt && key === 'i')
    ) {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  const sendMaxState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:maximized', mainWindow.isMaximized());
    }
  };
  mainWindow.on('maximize', sendMaxState);
  mainWindow.on('unmaximize', sendMaxState);

  // Code Mode : retour dans Terma → badge du Dock effacé, clignotement arrêté
  mainWindow.on('focus', () => codeMode?.windowFocused());

  // Mode arrière-plan : le X ne ferme pas, il replie (fenêtre cachée, renderer
  // et ptys intacts). Sur Windows le repli va dans la barre système ; sur macOS
  // l'app reste simplement dans le Dock (comportement natif, pas de tray).
  // Vraie fermeture uniquement via « Quitter » (tray/Cmd+Q), un quit système,
  // ou si le réglage est désactivé.
  mainWindow.on('close', (e) => {
    if (backgroundMode && !isQuitting) {
      e.preventDefault();
      // dernier instantané de session avant de disparaître de la taskbar
      mainWindow.webContents.send('session:requestSave');
      mainWindow.hide();
      if (!isMac) ensureTray();
      return;
    }
    // Vraie fermeture : on tue les shells, sinon les process PowerShell
    // enfants (spawnés par node-pty) deviennent orphelins et survivent.
    ptyManager?.killAll();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * Charge l'icône destinée à la barre système. Sur Windows la zone de
 * notification affiche des icônes 16/32 px : lui passer le PNG 512 px la fait
 * tomber sur l'icône générique de Windows. On préfère donc le `.ico`
 * multi-résolutions (Windows y choisit la bonne taille) et on réduit en
 * dernier recours.
 */
async function loadTrayImage() {
  const buildDir = path.join(__dirname, '..', 'build');
  const isWin = process.platform === 'win32';
  // En dev l'icône vient de build/ ; en prod build/ n'est pas packagé, on
  // récupère l'icône de l'exe lui-même.
  const candidates = isWin
    ? [path.join(buildDir, 'icon.ico'), path.join(buildDir, 'icon.png')]
    : [path.join(buildDir, 'icon.png')];
  let image = null;
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) {
        image = img;
        break;
      }
    }
  }
  if (!image || image.isEmpty()) {
    try {
      image = await app.getFileIcon(process.execPath);
    } catch (err) {
      image = nativeImage.createEmpty();
    }
  }
  // Garde-fou : une image trop grande (PNG 512, icône d'exe) s'affiche mal ou
  // pas du tout dans le tray Windows — on la ramène à une taille standard.
  if (isWin && !image.isEmpty()) {
    const { width } = image.getSize();
    if (width > 32) image = image.resize({ width: 32, height: 32 });
  }
  return image;
}

/** Crée l'icône de la barre système (une seule fois). */
async function ensureTray() {
  if (tray) return;
  const image = await loadTrayImage();
  if (tray) return; // deux appels concurrents (close rapide ×2)
  tray = new Tray(image);
  tray.setToolTip('Terma — sessions actives en arrière-plan');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Ouvrir Terma', click: showMainWindow },
      { type: 'separator' },
      {
        label: 'Quitter',
        click: () => {
          isQuitting = true;
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
          else app.quit();
        },
      },
    ])
  );
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);

  // Premier repli : petite notification pour que l'utilisateur sache que
  // Terma tourne encore (sinon « l'app ne se ferme pas » ressemble à un bug).
  if (!trayBalloonShown && process.platform === 'win32') {
    trayBalloonShown = true;
    try {
      tray.displayBalloon({
        title: 'Terma continue en arrière-plan',
        content:
          'Vos shells restent actifs. Cliquez sur l’icône pour reprendre, clic droit → Quitter pour fermer.',
        iconType: 'info',
      });
    } catch (err) {
      /* balloon non critique */
    }
  }
}

/* --------------------------- menu natif macOS ---------------------------- */
// Sur macOS la barre de menus système est incontournable : plutôt que de la
// laisser quasi vide, elle porte le menu de l'application — celui qui, sur
// Windows/Linux, s'ouvre en cliquant le logo Terma dans la titlebar (ce logo
// n'est donc pas rendu sur mac). Chaque item envoie une action au renderer,
// qui exécute exactement le même code que le menu custom.
//
// ⚠ Les accélérateurs déclarés ici sont enregistrés auprès de macOS : sur mac,
// c'est le menu qui POSSÈDE ces raccourcis. App.jsx ne doit donc pas les
// traiter de son côté (sinon l'action partirait deux fois) — les deux listes
// sont à garder synchronisées.

/** Envoie une action de menu au renderer (fenêtre ramenée au premier plan). */
function sendMenuAction(name) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // Fenêtre réellement fermée (mode arrière-plan désactivé) : on la recrée.
    // L'action est perdue — il n'y a pas encore de renderer pour la recevoir.
    createWindow();
    return;
  }
  if (!mainWindow.isVisible()) showMainWindow();
  mainWindow.webContents.send('menu:action', name);
}

function buildMacMenu() {
  const action = (label, name, accelerator) => ({
    label,
    ...(accelerator ? { accelerator } : {}),
    click: () => sendMenuAction(name),
  });

  return Menu.buildFromTemplate([
    {
      label: 'Terma',
      submenu: [
        { role: 'about', label: 'À propos de Terma' },
        action('Rechercher les mises à jour…', 'check-updates'),
        { type: 'separator' },
        action('Réglages…', 'settings', 'Command+,'),
        action('Thèmes…', 'themes'),
        { type: 'separator' },
        { role: 'services', label: 'Services' },
        { type: 'separator' },
        { role: 'hide', label: 'Masquer Terma' },
        { role: 'hideOthers', label: 'Masquer les autres' },
        { role: 'unhide', label: 'Tout afficher' },
        { type: 'separator' },
        { role: 'quit', label: 'Quitter Terma' },
      ],
    },
    {
      label: 'Fichier',
      submenu: [
        action('Nouvel onglet', 'new-tab', 'Command+T'),
        action("Dupliquer l'onglet", 'duplicate-tab'),
        { type: 'separator' },
        action('Diviser à droite', 'split-right', 'Shift+Command+D'),
        action('Diviser en bas', 'split-down', 'Shift+Command+B'),
        { type: 'separator' },
        action('Importer une session…', 'import-session'),
        action("Exporter la session de l'onglet…", 'export-session'),
        { type: 'separator' },
        // Pas de rôle « close » : Cmd+W ferme le panneau actif (ou l'onglet
        // s'il n'est pas divisé), jamais la fenêtre.
        action('Fermer le panneau', 'close-pane', 'Command+W'),
        action("Fermer l'onglet", 'close-tab', 'Shift+Command+W'),
      ],
    },
    {
      // Rôles natifs : ce sont eux qui donnent Cmd+C / Cmd+V dans le terminal
      // (xterm les reçoit nativement) et dans les champs texte de l'app.
      label: 'Édition',
      submenu: [
        { role: 'undo', label: 'Annuler' },
        { role: 'redo', label: 'Rétablir' },
        { type: 'separator' },
        { role: 'cut', label: 'Couper' },
        { role: 'copy', label: 'Copier' },
        { role: 'paste', label: 'Coller' },
        { role: 'selectAll', label: 'Tout sélectionner' },
      ],
    },
    {
      label: 'Affichage',
      submenu: [
        action('Rechercher…', 'search', 'Shift+Command+F'),
        // DevTools : uniquement en dev dans le menu. En prod le raccourci
        // manuel (Cmd+Alt+I, cf. before-input-event) reste disponible.
        ...(isDev
          ? [
              { type: 'separator' },
              { role: 'toggleDevTools', label: 'Outils de développement' },
            ]
          : []),
      ],
    },
    {
      label: 'Fenêtre',
      submenu: [
        { role: 'minimize', label: 'Réduire' },
        { role: 'zoom', label: 'Zoom' },
        { type: 'separator' },
        { role: 'front', label: 'Tout ramener au premier plan' },
      ],
    },
  ]);
}

/* ----------------------------- IPC : fenêtre ----------------------------- */
ipcMain.on('window:minimize', () => mainWindow?.minimize());
ipcMain.on('window:maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('window:close', () => mainWindow?.close());
ipcMain.handle('window:isMaximized', () => !!mainWindow?.isMaximized());

// Le renderer pousse le réglage « continuer en arrière-plan » (persisté chez lui)
ipcMain.on('app:setBackgroundMode', (_e, enabled) => {
  backgroundMode = !!enabled;
  // réglage désactivé pendant que la fenêtre est visible : le tray n'a plus lieu d'être
  if (!backgroundMode && tray && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    tray.destroy();
    tray = null;
  }
});

/* ------------------------------- IPC : pty ------------------------------- */
ipcMain.handle('pty:create', (_e, opts) => ptyManager.create(opts));
ipcMain.on('pty:write', (_e, { id, data }) => ptyManager.write(id, data));
ipcMain.on('pty:resize', (_e, { id, cols, rows }) => ptyManager.resize(id, cols, rows));
ipcMain.on('pty:kill', (_e, { id }) => ptyManager.kill(id));
ipcMain.handle('pty:defaultShell', () => ptyManager.defaultShellInfo());

/* ----------------------------- IPC : session ----------------------------- */
ipcMain.handle('session:load', () => {
  try {
    return JSON.parse(fs.readFileSync(sessionFile(), 'utf8'));
  } catch (err) {
    return null; // pas de session précédente
  }
});
ipcMain.handle('session:save', (_e, data) => {
  try {
    fs.writeFileSync(sessionFile(), JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[session] échec sauvegarde:', err);
    return false;
  }
});
ipcMain.handle('session:clear', () => {
  try {
    fs.unlinkSync(sessionFile());
  } catch (err) {
    /* déjà absent */
  }
  return true;
});

/* ------------------------ IPC : dossiers récents ------------------------- */
// Liste MRU des dossiers visités (alimentée par les cwd OSC 7), affichée sur
// la page d'accueil. Fichier séparé de session.json : elle survit à
// « Effacer la session enregistrée ».
const RECENTS_MAX = 12;
let recentsCache = null;
let recentsWriteTimer = null;

function readRecents() {
  if (recentsCache) return recentsCache;
  try {
    const data = JSON.parse(fs.readFileSync(recentsFile(), 'utf8'));
    recentsCache = (Array.isArray(data?.items) ? data.items : [])
      .filter((it) => it && typeof it.path === 'string' && path.isAbsolute(it.path))
      .map((it) => ({ path: it.path, at: Number(it.at) || 0 }))
      .slice(0, RECENTS_MAX);
  } catch (err) {
    recentsCache = []; // pas encore de fichier
  }
  return recentsCache;
}

/** Écriture regroupée : un `cd` en rafale ne réécrit le fichier qu'une fois. */
function scheduleRecentsWrite() {
  if (recentsWriteTimer) clearTimeout(recentsWriteTimer);
  recentsWriteTimer = setTimeout(flushRecents, 1000);
}
function flushRecents() {
  if (recentsWriteTimer) clearTimeout(recentsWriteTimer);
  recentsWriteTimer = null;
  if (!recentsCache) return;
  try {
    fs.writeFileSync(recentsFile(), JSON.stringify({ items: recentsCache }, null, 2), 'utf8');
  } catch (err) {
    console.error('[recents] échec sauvegarde:', err);
  }
}

/** Même dossier ? (insensible à la casse sur Windows / macOS par défaut). */
function samePath(a, b) {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'linux' ? norm(a) === norm(b) : norm(a).toLowerCase() === norm(b).toLowerCase();
}

ipcMain.handle('recents:list', () => {
  const home = os.homedir();
  // un dossier supprimé / un disque débranché disparaît simplement de la liste
  const items = readRecents().filter((it) => {
    try {
      return fs.statSync(it.path).isDirectory();
    } catch (err) {
      return false;
    }
  });
  return { home, items };
});

ipcMain.on('recents:add', (_e, cwd) => {
  if (typeof cwd !== 'string' || !cwd || cwd.length > 4096 || !path.isAbsolute(cwd)) return;
  // le dossier personnel a déjà son bouton « Nouveau terminal »
  if (samePath(cwd, os.homedir())) return;
  const list = readRecents();
  if (list[0] && samePath(list[0].path, cwd)) {
    list[0].at = Date.now();
  } else {
    recentsCache = [{ path: cwd, at: Date.now() }, ...list.filter((it) => !samePath(it.path, cwd))].slice(
      0,
      RECENTS_MAX
    );
  }
  scheduleRecentsWrite();
});

ipcMain.handle('recents:remove', (_e, target) => {
  if (typeof target !== 'string') return false;
  recentsCache = readRecents().filter((it) => !samePath(it.path, target));
  flushRecents();
  return true;
});

/* ------------------- IPC : export/import d'onglet (.termasession) -------- */
ipcMain.handle('session:exportTab', async (_e, { payload, suggestedName }) => {
  if (!mainWindow) return false;
  const base = path
    .basename(String(suggestedName || 'session.termasession'))
    .replace(/[^a-z0-9 ._()-]/gi, '_');
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Exporter la session',
    defaultPath: base,
    filters: [{ name: 'Session Terma', extensions: ['termasession'] }],
  });
  if (canceled || !filePath) return false;
  try {
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[session] export impossible:', err);
    return false;
  }
});

ipcMain.handle('session:importTab', async () => {
  if (!mainWindow) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Importer une session',
    properties: ['openFile'],
    filters: [
      { name: 'Session Terma', extensions: ['termasession', 'json'] },
      { name: 'Tous les fichiers', extensions: ['*'] },
    ],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };
  try {
    return { data: JSON.parse(fs.readFileSync(filePaths[0], 'utf8')) };
  } catch (err) {
    return { error: 'Fichier illisible ou JSON invalide' };
  }
});

/* ------------------------------ IPC : thèmes ----------------------------- */
// Les thèmes sont des DONNÉES (JSON), jamais du code : le main se contente de
// lire/écrire le dossier userData/themes ; la validation fine (whitelist des
// clés/valeurs) est faite côté renderer (src/themes/themeHost.js).
ipcMain.handle('themes:list', () => {
  try {
    return fs
      .readdirSync(themesDir())
      .filter((f) => f.endsWith('.termatheme') || f.endsWith('.json'))
      .map((fileName) => {
        try {
          const data = JSON.parse(
            fs.readFileSync(path.join(themesDir(), fileName), 'utf8')
          );
          return { fileName, data };
        } catch (err) {
          return null; // fichier corrompu : ignoré
        }
      })
      .filter(Boolean);
  } catch (err) {
    return [];
  }
});

ipcMain.handle('themes:save', (_e, { fileName, data }) => {
  const safe = safeThemeFileName(fileName);
  if (!safe || !data || typeof data !== 'object') return false;
  try {
    fs.writeFileSync(
      path.join(themesDir(), safe),
      JSON.stringify(data, null, 2),
      'utf8'
    );
    return true;
  } catch (err) {
    console.error('[themes] écriture impossible:', err);
    return false;
  }
});

ipcMain.handle('themes:delete', (_e, { fileName }) => {
  const safe = safeThemeFileName(fileName);
  if (!safe) return false;
  try {
    fs.unlinkSync(path.join(themesDir(), safe));
    return true;
  } catch (err) {
    return false;
  }
});

ipcMain.handle('themes:import', async () => {
  if (!mainWindow) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Importer un thème',
    properties: ['openFile'],
    filters: [
      { name: 'Thème Terma', extensions: ['termatheme', 'json'] },
      { name: 'Tous les fichiers', extensions: ['*'] },
    ],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };
  try {
    return {
      fileName: path.basename(filePaths[0]),
      data: JSON.parse(fs.readFileSync(filePaths[0], 'utf8')),
    };
  } catch (err) {
    return { error: 'Fichier illisible ou JSON invalide' };
  }
});

ipcMain.handle('themes:export', async (_e, { fileName, data }) => {
  if (!mainWindow || !data || typeof data !== 'object') return false;
  const base = path
    .basename(String(fileName || 'theme.termatheme'))
    .replace(/[^a-z0-9 ._()-]/gi, '_');
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Exporter le thème',
    defaultPath: base,
    filters: [{ name: 'Thème Terma', extensions: ['termatheme'] }],
  });
  if (canceled || !filePath) return false;
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[themes] export impossible:', err);
    return false;
  }
});

ipcMain.on('themes:openFolder', () => {
  shell.openPath(themesDir());
});

/* --------------------------- IPC : fond d'écran -------------------------- */
// L'image choisie reste chez l'utilisateur : on stocke son CHEMIN dans les
// réglages et on la relit à chaque lancement, convertie en data URL (le
// renderer n'a pas accès au filesystem). Extension whitelistée + taille bornée.
const BG_IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};
const BG_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

function readImageAsDataUrl(filePath) {
  const mime = BG_IMAGE_MIMES[path.extname(String(filePath)).toLowerCase()];
  if (!mime) return null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > BG_IMAGE_MAX_BYTES) return null;
    return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
  } catch (err) {
    return null;
  }
}

ipcMain.handle('background:pick', async () => {
  if (!mainWindow) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: "Choisir une image d'arrière-plan",
    properties: ['openFile'],
    filters: [
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'] },
    ],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };
  const dataUrl = readImageAsDataUrl(filePaths[0]);
  if (!dataUrl) return { error: 'Image illisible ou trop lourde (25 Mo max)' };
  return { path: filePaths[0], dataUrl };
});

ipcMain.handle('background:load', (_e, filePath) =>
  typeof filePath === 'string' ? readImageAsDataUrl(filePath) : null
);

/* ---------------------------- IPC : presse-papier ------------------------ */
ipcMain.on('clipboard:write', (_e, text) => clipboard.writeText(text == null ? '' : String(text)));
ipcMain.handle('clipboard:read', () => clipboard.readText());

/* --------------------------- IPC : intégrations -------------------------- */
// L'état activé/config vient du renderer (persisté dans ses réglages) ; le
// main se contente d'appliquer. Payloads validés : ils pilotent des modules.
ipcMain.on('integrations:setState', (_e, payload) => {
  if (!payload || typeof payload.id !== 'string') return;
  const config =
    payload.config && typeof payload.config === 'object' ? payload.config : {};
  integrations?.setState(payload.id, !!payload.enabled, config);
});

ipcMain.on('presence:update', (_e, payload) => {
  integrations?.setPresence({
    title: typeof payload?.title === 'string' ? payload.title : null,
  });
});

/* ---------------------------- IPC : Code Mode ---------------------------- */
// Même logique que les intégrations : le renderer pousse l'état (persisté
// chez lui), le main applique. Seule la fenêtre principale est écoutée, et
// la charge utile est réassainie par le registre (features et options
// booléennes connues uniquement).
function isFromMainWindow(e) {
  return !!mainWindow && !mainWindow.isDestroyed() && e.sender === mainWindow.webContents;
}

ipcMain.on('codeMode:setState', (e, payload) => {
  if (!isFromMainWindow(e) || !payload || typeof payload !== 'object') return;
  codeMode?.setState(payload);
});
// l'utilisateur est revenu sur un panneau (focus ou frappe) : id validé par le registre
ipcMain.on('codeMode:ack', (e, paneId) => {
  if (!isFromMainWindow(e) || typeof paneId !== 'string') return;
  codeMode?.ack(paneId);
});
// panneau actif + nom d'onglet et dossier par panneau (texte des notifications)
ipcMain.on('codeMode:context', (e, payload) => {
  if (!isFromMainWindow(e) || !payload || typeof payload !== 'object') return;
  codeMode?.setUiContext(payload);
});

/* ----------------- IPC : projets et mémoire (Code Mode) ------------------ */
// Le renderer ne désigne jamais un chemin : un projet se nomme par son id, un
// dossier s'ajoute par la boîte de dialogue du système. Rien ne répond tant que
// la fonctionnalité est éteinte. Réponse : { ok } ou { error, code }.
function handleProjects(name, fn) {
  ipcMain.handle(`projects:${name}`, async (e, ...args) => {
    if (!isFromMainWindow(e)) return { error: 'Refusé.' };
    const projects = codeMode?.active('claude-projects');
    if (!projects) return { error: 'Les projets sont désactivés (Paramètres › Code Mode).' };
    try {
      return { ok: (await fn(projects, ...args)) ?? null };
    } catch (err) {
      if (err?.name !== 'MemoryError') console.error(`[projects] ${name}:`, err);
      return { error: err?.message || 'Erreur inconnue.', code: err?.code || null };
    }
  });
}

// dossier choisi dans la boîte de dialogue, en attente de confirmation
let pendingFolder = null;

handleProjects('list', (projects) => ({ ...projects.list(), home: os.homedir() }));
handleProjects('create', (projects, name) => projects.create(name));
handleProjects('pick', async (projects) => {
  pendingFolder = null;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Ajouter un dossier comme projet',
    properties: ['openDirectory'],
  });
  if (canceled || filePaths.length === 0) return null;
  const info = projects.inspect(filePaths[0]);
  pendingFolder = info.path;
  return info;
});
handleProjects('confirmPick', (projects, options) => {
  const folder = pendingFolder;
  pendingFolder = null;
  if (!folder) throw new Error('Choisis d’abord un dossier.');
  return projects.add(folder, { importClaude: options?.importClaude === true });
});
handleProjects('remove', (projects, id) => projects.remove(id));
handleProjects('open', (projects, id) => projects.open(id));
handleProjects('reveal', (projects, scope) => shell.openPath(projects.folderOf(scope)));
handleProjects('notes', (projects, scope) => projects.notes(scope));
handleProjects('readNote', (projects, scope, name) => projects.readNote(scope, name));
handleProjects('writeNote', (projects, scope, change) =>
  projects.writeNote(scope, {
    name: change?.name,
    content: String(change?.content ?? ''),
    summary: String(change?.summary ?? ''),
    revision: typeof change?.revision === 'string' ? change.revision : null,
  })
);
handleProjects('removeNote', (projects, scope, name) => projects.removeNote(scope, name));
handleProjects('watch', (projects, scope) => projects.watch(scope));
handleProjects('unwatch', (projects) => projects.unwatch());

// image glissée sans fichier durable : copie privée, chemin renvoyé au renderer
ipcMain.handle('drop:saveImage', (e, bytes) => {
  if (!isFromMainWindow(e)) return null;
  try {
    return codeMode?.active('image-drop')?.save(bytes) || null;
  } catch (err) {
    console.error('[drop] copie impossible:', err);
    return null;
  }
});

/* ------------------------------- IPC : shell ----------------------------- */
ipcMain.on('shell:openExternal', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

/* --------------------------- IPC : mises à jour -------------------------- */
// Le renderer ne peut pas lire package.json (contextIsolation) : c'est la
// seule source de vérité pour la version affichée dans les Réglages.
ipcMain.handle('app:getVersion', () => app.getVersion());

// Ne rejette jamais : checkForUpdate renvoie { status: 'error' } en cas de
// réseau coupé ou de manifeste illisible.
ipcMain.handle('update:check', () => checkForUpdate());

/* ------------------------------ App lifecycle ---------------------------- */
app.whenReady().then(() => {
  // Windows associe l'icône de la barre des tâches / du tray et les
  // notifications à l'AppUserModelID. Version installée : l'appId
  // d'electron-builder (electron-builder.yml → appId), que l'installateur NSIS
  // pose sur le raccourci du menu Démarrer. En dev, aucun raccourci ne porte
  // cet id : Windows n'affiche les notifications que pour l'exe d'Electron
  // épinglé au menu Démarrer (cf. README, Code Mode), d'où process.execPath.
  if (process.platform === 'win32') {
    app.setAppUserModelId(isDev ? process.execPath : 'com.terma.app');
  }

  // Aucun menu OS natif sur Windows/Linux (contrainte : zéro élément natif
  // visible), où le menu de l'app s'ouvre depuis le logo de la titlebar.
  // Sur macOS la barre de menus système existe de toute façon : c'est elle
  // qui porte ce menu, à la place du logo (cf. buildMacMenu).
  Menu.setApplicationMenu(isMac ? buildMacMenu() : null);

  // En dev, l'icône du Dock est celle d'Electron : on pose la nôtre.
  // (En prod elle vient du bundle .app.)
  if (isMac && isDev) {
    try {
      app.dock.setIcon(path.join(__dirname, '..', 'build', 'icon.png'));
    } catch (err) {
      /* cosmétique */
    }
  }

  ensureUserDirs();
  ptyManager = new PtyManager(
    () => mainWindow,
    path.join(userData(), 'shell-integration')
  );
  integrations = new IntegrationManager((id, status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('integrations:status', { id, status });
    }
  });
  // Opt-in : le registre est créé ici mais aucun module ne démarre tant que
  // le renderer n'a pas poussé codeMode.enabled = true.
  codeMode = new CodeModeManager({
    getWindow: () => mainWindow,
    baseDir: path.join(userData(), 'code-mode'),
    dataDir: userData(),
    projectsDir: path.join(app.getPath('documents'), 'Terma'),
    // dernier filtre des événements reçus : le panneau doit avoir un pty vivant
    isKnownPane: (paneId) => !!ptyManager?.has(paneId),
    // traces en dev uniquement (id de panneau abrégé + type d'événement)
    log: isDev ? (...args) => console.info('[code-mode]', ...args) : undefined,
    notifier: new SystemNotifier({
      Notification,
      app,
      getWindow: () => mainWindow,
      showWindow: showMainWindow,
    }),
    onStatus: (id, status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('codeMode:status', { id, status });
      }
    },
  });
  // Variables TERMA_* des nouveaux shells : {} tant que le Code Mode est éteint
  ptyManager.setEnvProvider((paneId) => codeMode.getPtyEnv(paneId));
  // retour du prompt du shell (Claude quitté) et fin d'un pty
  ptyManager.setActivityListener({
    onPrompt: (paneId) => codeMode?.shellPrompt(paneId),
    onClosed: (paneId) => codeMode?.paneClosed(paneId),
  });

  createWindow();

  // macOS : clic sur l'icône du Dock — rouvre la fenêtre repliée (mode
  // arrière-plan) ou en recrée une si tout a été fermé.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showMainWindow();
  });

  // Deuxième lancement de l'exe pendant que Terma tourne (souvent caché dans
  // le tray) : on rouvre la fenêtre existante au lieu de créer une instance.
  app.on('second-instance', () => showMainWindow());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // quit système (arrêt de session, installeur…) : ne pas intercepter le close
  isQuitting = true;
  flushRecents();
  ptyManager?.killAll();
  integrations?.disposeAll();
  codeMode?.disposeAll();
  tray?.destroy();
  tray = null;
});
