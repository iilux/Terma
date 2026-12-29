import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  Copy,
  ClipboardPaste,
  TextSelect,
  Eraser,
  XCircle,
  X,
  Palette,
  Search,
  Settings,
  Download,
  Upload,
  Pencil,
  Columns2,
  Rows2,
  SquareStack,
  RefreshCw,
} from 'lucide-react';

import TitleBar from './components/TitleBar.jsx';
import TabBar from './components/TabBar.jsx';
import PaneArea from './components/PaneArea.jsx';
import ContextMenu from './components/ContextMenu.jsx';
import SettingsPopover from './components/SettingsPopover.jsx';
import ThemesPanel from './components/ThemesPanel.jsx';
import SearchBar from './components/SearchBar.jsx';
import UpdateBanner from './components/UpdateBanner.jsx';
import StartPage from './components/StartPage.jsx';
import ProjectsView from './components/projects/ProjectsView.jsx';
import { useTabs, newId } from './hooks/useTabs.js';
import { useSession } from './hooks/useSession.js';
import { useUpdate } from './hooks/useUpdate.js';
import { useBlockStrayDrops } from './hooks/useFileDrop.js';
import { deserializeNode, leavesOf, makeLeaf, findLeaf } from './hooks/paneTree.js';
import { useThemes } from './themes/useThemes.js';
import { normalizeTheme } from './themes/themeHost.js';
import {
  DEFAULT_CODE_MODE,
  normalizeCodeMode,
  codeModePayload,
  codeModeContext,
  codeModeIndicatorOn,
  codeModeQuotaOn,
  codeModeReopenOn,
  codeModeProjectsOn,
  codeModeDropOn,
  needsAck,
  strongestState,
} from './codeMode.js';
import { DEFAULT_THEME } from './themes/builtins.js';
import { platform, isMac, isMod, shortcut } from './platform.js';

/** Au lancement : page d'accueil (choix), restauration directe, ou terminal vierge. */
const STARTUP_MODES = ['startPage', 'restore', 'blank'];

const DEFAULT_SETTINGS = {
  startupMode: 'startPage',
  // fermer la fenêtre replie Terma dans la barre système (shells toujours vivants)
  keepInBackground: true,
  themeId: DEFAULT_THEME.id,
  fontFamily:
    "'JetBrains Mono', 'Cascadia Code', 'Consolas', 'Menlo', 'Monaco', 'Courier New', monospace",
  fontSize: 14,
  cursorStyle: 'bar',
  cursorBlink: true,
  backgroundImage: null, // chemin de l'image de fond (optionnelle)
  backgroundBlur: 8, // flou en px (0 = net)
  // Vérification de mise à jour : un GET anonyme sur un fichier public du
  // dépôt, au plus une fois par 24 h. Aucune donnée envoyée, rien n'est
  // installé automatiquement — d'où l'activation par défaut, contrairement
  // aux intégrations ci-dessous qui, elles, publient quelque chose.
  checkUpdates: true,
  lastUpdateCheck: 0, // horodatage de la dernière vérification
  dismissedUpdate: null, // version écartée via « Plus tard »
  // Intégrations optionnelles : TOUJOURS désactivées par défaut (opt-in).
  integrations: {
    discordRpc: { enabled: false, showTabName: false },
  },
  // Code Mode (fonctions IA) : désactivé par défaut, rien ne tourne tant
  // qu'il est éteint. Structure dérivée de src/codeMode.js.
  codeMode: DEFAULT_CODE_MODE,
};

/** Dernier segment d'un chemin (pour le titre d'onglet). */
function baseName(p) {
  if (!p) return null;
  const cleaned = p.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  const last = parts[parts.length - 1];
  return last || cleaned || null;
}

/**
 * Réglages lus depuis session.json. Migre l'ancien booléen `restoreSession`
 * (désactivé → terminal vierge ; activé → page d'accueil, le nouveau défaut).
 */
function mergeSettings(savedSettings) {
  const raw = savedSettings && typeof savedSettings === 'object' ? savedSettings : {};
  const { restoreSession, ...rest } = raw;
  const merged = { ...DEFAULT_SETTINGS, ...rest };
  if (!STARTUP_MODES.includes(merged.startupMode)) {
    merged.startupMode = restoreSession === false ? 'blank' : DEFAULT_SETTINGS.startupMode;
  }
  merged.codeMode = normalizeCodeMode(rest.codeMode);
  return merged;
}

/** Une sauvegarde contient-elle des onglets à restaurer ? */
function hasSavedTabs(saved) {
  return !!saved && Array.isArray(saved.tabs) && saved.tabs.length > 0;
}

/**
 * Onglet vivant depuis une sauvegarde (session.json v1/v2 ou .termasession).
 * `reopenClaude` : seulement pour session.json, jamais pour un fichier importé.
 */
function tabFromSaved(saved, version, { reopenClaude = false } = {}) {
  const layout =
    version >= 2
      ? deserializeNode(saved.layout, { reopenClaude })
      : deserializeNode({
          type: 'leaf',
          cwd: saved.cwd,
          scrollback: saved.scrollback,
          history: saved.history,
        });
  const finalLayout = layout || makeLeaf({});
  return {
    id: newId(),
    title: saved.title || 'Terminal',
    customTitle: !!saved.customTitle,
    layout: finalLayout,
    activePaneId: leavesOf(finalLayout)[0].paneId,
  };
}

export default function App() {
  const {
    tabs,
    activeId,
    setActiveId,
    setTabs,
    openTab,
    closeTab,
    setAutoTitle,
    renameTab,
    splitPane,
    closePane,
    setActivePane,
    setPaneCwd,
    setPaneRatio,
    moveTab,
    goToIndex,
    nextTab,
    prevTab,
  } = useTabs();

  const handlesRef = useRef(new Map());
  const { save, saveDebounced, load, clear, exportTab, importTab } = useSession(handlesRef);

  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [isMaximized, setIsMaximized] = useState(false);
  const [booted, setBooted] = useState(false);
  const [menu, setMenu] = useState(null); // { kind:'terminal'|'tab'|'app', x, y, targetId?, paneId? }
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [themesOpen, setThemesOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false); // Code Mode : page Projets
  const [renamingId, setRenamingId] = useState(null);
  const [previewTheme, setPreviewTheme] = useState(null);
  const [toast, setToast] = useState(null);
  // data URL de l'image de fond (relue depuis son chemin à chaque lancement)
  const [bgImageUrl, setBgImageUrl] = useState(null);
  // statut des intégrations, remonté par le main ({ 'discord-rpc': 'connected', … })
  const [integrationStatus, setIntegrationStatus] = useState({});
  // statut des fonctionnalités Code Mode, remonté par le main ({ 'claude-notify': 'ready', … })
  const [codeModeStatus, setCodeModeStatus] = useState({});
  // page d'accueil : { saved, recents, home } tant que l'utilisateur n'a pas choisi
  const [startPage, setStartPage] = useState(null);

  const {
    themes,
    activeTheme,
    termTheme,
    importTheme,
    saveCustomTheme,
    deleteTheme,
    exportTheme,
    openThemesFolder,
  } = useThemes(settings.themeId, previewTheme);

  // refs « toujours à jour » pour les handlers globaux et beforeunload
  const tabsRef = useRef(tabs);
  const activeIdRef = useRef(activeId);
  const settingsRef = useRef(settings);
  const startPageRef = useRef(startPage);
  tabsRef.current = tabs;
  activeIdRef.current = activeId;
  settingsRef.current = settings;
  startPageRef.current = startPage;

  const registerHandle = useCallback((id, h) => {
    handlesRef.current.set(id, h);
  }, []);
  const unregisterHandle = useCallback((id) => {
    handlesRef.current.delete(id);
  }, []);

  const activeTab = tabs.find((t) => t.id === activeId) || null;

  /** Handle xterm du panneau actif de l'onglet actif (via refs, safe partout). */
  const activeHandle = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    return tab ? handlesRef.current.get(tab.activePaneId) : null;
  }, []);

  const showToast = useCallback((text) => setToast(text), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  useBlockStrayDrops();

  /* ---------------------------- mises à jour ------------------------------ */
  const patchSettings = useCallback((patch) => setSettings((s) => ({ ...s, ...patch })), []);
  const update = useUpdate({ booted, settings, patchSettings, showToast });

  /* ------------------------- restauration de session ---------------------- */
  const restoreSaved = useCallback(
    (saved, codeMode) => {
      const version = Number(saved.version) || 1;
      const reopenClaude = codeModeReopenOn(codeMode);
      const restored = saved.tabs.map((t) => tabFromSaved(t, version, { reopenClaude }));
      setTabs(restored);
      // les ids sont régénérés : on retrouve l'onglet actif par son index
      const idx = saved.tabs.findIndex((t) => t.id === saved.activeId);
      setActiveId(restored[idx >= 0 ? idx : 0].id);
    },
    [setTabs, setActiveId]
  );

  /**
   * Sauvegarde immédiate. Tant que la page d'accueil est affichée, la session
   * précédente est conservée telle quelle (seuls les réglages sont mis à jour)
   * pour ne pas l'écraser avant que l'utilisateur ait choisi.
   */
  const persistNow = useCallback(() => {
    const pending = startPageRef.current?.saved;
    if (pending) {
      return window.terma?.session.save({ ...pending, settings: settingsRef.current });
    }
    return save(tabsRef.current, activeIdRef.current, settingsRef.current);
  }, [save]);

  /* ----------------------------- démarrage ------------------------------- */
  useEffect(() => {
    let cancelled = false;

    (async () => {
      // état maximisé initial
      try {
        const max = await window.terma?.window.isMaximized();
        if (!cancelled) setIsMaximized(!!max);
      } catch (err) {
        /* ignore */
      }

      const saved = await load();
      if (cancelled) return;

      const mergedSettings = mergeSettings(saved?.settings);
      setSettings(mergedSettings);

      // Code Mode poussé AVANT d'ouvrir le moindre onglet : les messages IPC
      // d'un renderer arrivent dans l'ordre, donc le main connaît l'état avant
      // le premier pty:create (sinon les shells restaurés au lancement
      // n'auraient pas l'intégration). L'effet plus bas suit les changements.
      window.terma?.codeMode?.setState(codeModePayload(mergedSettings.codeMode));

      // image de fond : relue depuis son chemin (null si le fichier a disparu)
      if (mergedSettings.backgroundImage && window.terma?.background) {
        window.terma.background.load(mergedSettings.backgroundImage).then((url) => {
          if (!cancelled && url) setBgImageUrl(url);
        });
      }

      const mode = mergedSettings.startupMode;
      const hasSession = hasSavedTabs(saved);

      if (mode === 'restore' && hasSession) {
        restoreSaved(saved, mergedSettings.codeMode);
      } else if (mode === 'startPage') {
        let recents = { home: null, items: [] };
        try {
          recents = (await window.terma?.recents?.list()) || recents;
        } catch (err) {
          /* pas de récents : on montre quand même la session */
        }
        if (cancelled) return;
        // rien à proposer (premier lancement) → directement un terminal
        if (hasSession || recents.items.length > 0) {
          setStartPage({
            saved: hasSession ? saved : null,
            recents: recents.items,
            home: recents.home,
          });
        } else {
          openTab();
        }
      } else {
        openTab();
      }

      setBooted(true);
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ----------------------- suivi de l'état maximisé ----------------------- */
  useEffect(() => {
    const off = window.terma?.window.onMaximizeChange((m) => setIsMaximized(!!m));
    return () => off?.();
  }, []);

  /* ----------------------------- intégrations ----------------------------- */
  useEffect(() => {
    const off = window.terma?.integrations?.onStatus(({ id, status }) =>
      setIntegrationStatus((prev) => ({ ...prev, [id]: status }))
    );
    return () => off?.();
  }, []);

  // pousse le mode arrière-plan vers le main (qui intercepte ou non le close)
  useEffect(() => {
    if (!booted) return;
    window.terma?.app?.setBackgroundMode(settings.keepInBackground !== false);
  }, [booted, settings.keepInBackground]);

  // le main demande un instantané de session (juste avant le repli en tray)
  useEffect(() => {
    if (!booted) return;
    const off = window.terma?.session?.onSaveRequest?.(() => {
      persistNow();
    });
    return () => off?.();
  }, [booted, persistNow]);

  // pousse l'état activé/config vers le main (qui active/désactive le module)
  useEffect(() => {
    if (!booted) return;
    const discord = settings.integrations?.discordRpc || {};
    window.terma?.integrations?.setState('discord-rpc', !!discord.enabled, {
      showTabName: !!discord.showTabName,
    });
  }, [booted, settings.integrations]);

  /* ------------------------------ Code Mode ------------------------------- */
  useEffect(() => {
    const off = window.terma?.codeMode?.onStatus(({ id, status }) =>
      setCodeModeStatus((prev) => ({ ...prev, [id]: status }))
    );
    return () => off?.();
  }, []);

  // quota Claude : { available, quota } — abonné avant le push des réglages
  // ci-dessous, auquel le main répond par la dernière valeur connue
  const [claudeQuota, setClaudeQuota] = useState(null);
  useEffect(() => {
    const off = window.terma?.codeMode?.onQuota((msg) => {
      if (msg?.id === 'claude-quota') setClaudeQuota(msg);
    });
    return () => off?.();
  }, []);

  // pousse l'état activé/config vers le main (qui démarre/arrête les modules)
  useEffect(() => {
    if (!booted) return;
    window.terma?.codeMode?.setState(codeModePayload(settings.codeMode));
  }, [booted, settings.codeMode]);

  // presence : le nom de l'onglet actif (le main décide de l'afficher ou non)
  const activeTitle = activeTab?.title || null;
  useEffect(() => {
    if (!booted) return;
    window.terma?.integrations?.updatePresence({ title: activeTitle });
  }, [booted, activeTitle]);

  /* --------------------- toujours au moins un onglet ---------------------- */
  // (sauf sur la page d'accueil, qui attend le choix de l'utilisateur)
  // Fermer le dernier onglet ramène à la page d'accueil (mode « page d'accueil »)
  // s'il y a quelque chose à proposer ; sinon on rouvre un terminal.
  useEffect(() => {
    if (!booted || tabs.length > 0 || startPage) return;
    if (settings.startupMode !== 'startPage') {
      openTab();
      return;
    }
    let cancelled = false;
    (async () => {
      let recents = { home: null, items: [] };
      try {
        recents = (await window.terma?.recents?.list()) || recents;
      } catch (err) {
        /* ignore */
      }
      if (cancelled) return;
      if (recents.items.length > 0) {
        setStartPage({ saved: null, recents: recents.items, home: recents.home });
      } else {
        openTab();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [booted, tabs.length, startPage, settings.startupMode, openTab]);

  // un onglet ouvert par un autre chemin (raccourci, menu, import…) vaut choix
  useEffect(() => {
    if (startPage && tabs.length > 0) setStartPage(null);
  }, [startPage, tabs.length]);

  /* ----------------------- sauvegarde automatique ------------------------- */
  // déclenchée par les changements d'onglets / actif / réglages
  useEffect(() => {
    if (!booted) return;
    if (startPage?.saved) {
      persistNow(); // ne touche qu'aux réglages (voir persistNow)
      return;
    }
    saveDebounced(tabs, activeId, settings);
  }, [booted, tabs, activeId, settings, startPage, saveDebounced, persistNow]);

  // filet de sécurité : autosave périodique + à la fermeture
  useEffect(() => {
    if (!booted) return;
    const interval = setInterval(persistNow, 15000);
    const onBeforeUnload = () => {
      persistNow();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      clearInterval(interval);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [booted, persistNow]);

  /* ------------------------------ handlers -------------------------------- */

  const handleCwd = useCallback(
    (tabId, paneId, cwd) => {
      setPaneCwd(tabId, paneId, cwd);
      // alimente les « Dossiers récents » de la page d'accueil
      window.terma?.recents?.add(cwd);
      // le titre suit le dossier courant du panneau actif (sauf renommage manuel)
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (tab && tab.activePaneId === paneId) {
        const name = baseName(cwd);
        if (name) setAutoTitle(tabId, name);
      }
    },
    [setPaneCwd, setAutoTitle]
  );

  const handleFocusPane = useCallback(
    (tabId, paneId) => {
      setActivePane(tabId, paneId);
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const leaf = tab ? findLeaf(tab.layout, paneId) : null;
      const name = baseName(leaf?.cwd);
      if (name) setAutoTitle(tabId, name);
    },
    [setActivePane, setAutoTitle]
  );

  const handleNewTab = useCallback(() => openTab(), [openTab]);

  /* ------------------- Code Mode : état des panneaux ---------------------- */
  // { [paneId]: 'running' | 'waiting' | 'done' } — le main fait foi, on affiche
  const [paneStates, setPaneStates] = useState({});
  const paneStatesRef = useRef(paneStates);
  paneStatesRef.current = paneStates;
  const [windowFocused, setWindowFocused] = useState(() => document.hasFocus());
  const codeModeOn = !!settings.codeMode?.enabled;
  const indicatorOn = codeModeIndicatorOn(settings.codeMode);

  useEffect(() => {
    const offState = window.terma?.codeMode?.onPaneState((msg) => {
      if (!msg || msg.id !== 'claude-notify') return;
      if (msg.reset) {
        setPaneStates({});
        return;
      }
      const { paneId, state } = msg;
      if (typeof paneId !== 'string') return;
      setPaneStates((prev) => {
        const known = state === 'running' || state === 'waiting' || state === 'done';
        if (!known) {
          if (!Object.prototype.hasOwnProperty.call(prev, paneId)) return prev;
          const next = { ...prev };
          delete next[paneId];
          return next;
        }
        return prev[paneId] === state ? prev : { ...prev, [paneId]: state };
      });
    });
    // clic sur une notification : on active l'onglet et le panneau concernés
    const offFocus = window.terma?.codeMode?.onFocusPane((msg) => {
      const paneId = msg?.paneId;
      const tab = tabsRef.current.find((t) =>
        leavesOf(t.layout).some((l) => l.paneId === paneId)
      );
      if (!tab) return;
      setActiveId(tab.id);
      handleFocusPane(tab.id, paneId);
    });
    return () => {
      offState?.();
      offFocus?.();
    };
  }, [setActiveId, handleFocusPane]);

  useEffect(() => {
    const onFocus = () => setWindowFocused(true);
    const onBlur = () => setWindowFocused(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // Code Mode éteint : plus aucun indicateur
  useEffect(() => {
    if (!codeModeOn) setPaneStates({});
  }, [codeModeOn]);

  // nom d'onglet et dossier de chaque panneau, pour le texte des notifications
  // (après le push de setState plus haut : l'ordre des IPC est conservé)
  const lastContextRef = useRef('');
  useEffect(() => {
    if (!booted || !codeModeOn) {
      lastContextRef.current = '';
      return;
    }
    const payload = codeModeContext(tabs, activeId);
    const key = JSON.stringify(payload);
    if (key === lastContextRef.current) return;
    lastContextRef.current = key;
    window.terma?.codeMode?.setContext(payload);
  }, [booted, codeModeOn, tabs, activeId]);

  // le panneau affiché et actif, fenêtre au premier plan : l'utilisateur le
  // voit, son état « terminé » / « attend » est acquitté
  const activePaneId = activeTab?.activePaneId || null;
  const activePaneState = activePaneId ? paneStates[activePaneId] : undefined;
  useEffect(() => {
    if (windowFocused && activePaneId && needsAck(activePaneState)) {
      window.terma?.codeMode?.ack(activePaneId);
    }
  }, [windowFocused, activePaneId, activePaneState]);

  // frappe dans un panneau : il est revu aussi
  const handlePaneInput = useCallback((paneId) => {
    if (needsAck(paneStatesRef.current[paneId])) window.terma?.codeMode?.ack(paneId);
  }, []);

  // état affiché par chaque onglet : le plus important de ses panneaux
  const tabStates = useMemo(() => {
    if (!indicatorOn) return null;
    const out = {};
    for (const tab of tabs) {
      const state = strongestState(leavesOf(tab.layout).map((l) => paneStates[l.paneId]));
      if (state) out[tab.id] = state;
    }
    return out;
  }, [indicatorOn, tabs, paneStates]);

  /* --------------------------- page d'accueil ----------------------------- */
  const handleStartResume = useCallback(() => {
    const saved = startPageRef.current?.saved;
    if (hasSavedTabs(saved)) restoreSaved(saved, settingsRef.current.codeMode);
    setStartPage(null);
  }, [restoreSaved]);

  const handleStartOpenFolder = useCallback(
    (cwd) => {
      openTab({ cwd, title: baseName(cwd) || 'Terminal' });
      setStartPage(null);
    },
    [openTab]
  );

  const handleStartNew = useCallback(() => {
    openTab();
    setStartPage(null);
  }, [openTab]);

  const handleRemoveRecent = useCallback((cwd) => {
    window.terma?.recents?.remove(cwd);
    setStartPage((sp) => (sp ? { ...sp, recents: sp.recents.filter((r) => r.path !== cwd) } : sp));
  }, []);

  /* ----------------------- Code Mode : projets ---------------------------- */
  const projectsOn = codeModeProjectsOn(settings.codeMode);
  useEffect(() => {
    if (!projectsOn) setProjectsOpen(false);
  }, [projectsOn]);

  // refuse de fermer tant qu'une note est en cours d'écriture (voir ProjectsView)
  const projectsGuardRef = useRef(null);
  const projectsOpenRef = useRef(projectsOpen);
  projectsOpenRef.current = projectsOpen;
  const closeProjects = useCallback(() => {
    if (!projectsOpenRef.current) return;
    if (projectsGuardRef.current && !projectsGuardRef.current()) return;
    setProjectsOpen(false);
    // une fois la page retirée, le clavier revient au terminal
    requestAnimationFrame(() => activeHandle()?.focus());
  }, [activeHandle]);
  // onglet ouvert ou activé autrement (raccourci, notification) : on le montre
  useEffect(() => {
    closeProjects();
  }, [activeId, closeProjects]);

  // projets proposés sur la page d'accueil, relus à chaque fois qu'elle s'affiche
  const [startProjects, setStartProjects] = useState([]);
  const onStartPage = !!startPage;
  useEffect(() => {
    if (!booted || !projectsOn || !onStartPage) {
      setStartProjects([]);
      return undefined;
    }
    let cancelled = false;
    window.terma?.projects?.list().then((res) => {
      if (!cancelled && res?.ok) setStartProjects(res.ok.projects.filter((p) => p.exists));
    });
    return () => {
      cancelled = true;
    };
  }, [booted, projectsOn, onStartPage]);

  /** Nouvel onglet dans le dossier du projet ; `claude` y est tapé au premier prompt. */
  const openProjectTab = useCallback(
    (project, { claude }) => {
      openTab({
        cwd: project.path,
        title: project.name,
        restore: claude ? { claude: true } : null,
      });
      setStartPage(null);
      setProjectsOpen(false);
    },
    [openTab]
  );
  const handleLaunchProject = useCallback(
    (project) => openProjectTab(project, { claude: true }),
    [openProjectTab]
  );
  const handleProjectTerminal = useCallback(
    (project) => openProjectTab(project, { claude: false }),
    [openProjectTab]
  );
  const handleStartProject = useCallback(
    async (project) => {
      const res = await window.terma.projects.open(project.id);
      if (res.error) showToast(res.error);
      else handleLaunchProject(res.ok);
    },
    [handleLaunchProject, showToast]
  );

  /** Nouvel onglet dans le même dossier que le panneau actif de `tabId`. */
  const duplicateTab = useCallback(
    (tabId) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const leaf = tab ? findLeaf(tab.layout, tab.activePaneId) : null;
      openTab({ cwd: leaf?.cwd || null });
    },
    [openTab]
  );

  const closeOthers = useCallback(
    (id) => {
      setTabs((prev) => prev.filter((t) => t.id === id));
      setActiveId(id);
    },
    [setTabs, setActiveId]
  );

  const splitActive = useCallback(
    (dir) => {
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (tab) splitPane(tab.id, tab.activePaneId, dir);
    },
    [splitPane]
  );

  /** Ctrl+W : ferme le panneau actif (l'onglet entier s'il n'est pas divisé). */
  const closeActivePane = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (tab) closePane(tab.id, tab.activePaneId);
  }, [closePane]);

  const handleExportTab = useCallback(
    async (tabId) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) return;
      const ok = await exportTab(tab);
      if (ok) showToast('Session exportée.');
    },
    [exportTab, showToast]
  );

  const handleImportTab = useCallback(async () => {
    const res = await importTab();
    if (!res || res.canceled) return;
    if (res.error || res.data?.format !== 'terma-session' || !res.data.tab) {
      showToast(res?.error || 'Ce fichier n’est pas une session Terma valide.');
      return;
    }
    const tab = tabFromSaved(res.data.tab, Number(res.data.version) || 2);
    openTab({
      id: tab.id,
      title: tab.title,
      customTitle: tab.customTitle,
      layout: tab.layout,
    });
  }, [importTab, openTab, showToast]);

  const handleSearchClose = useCallback(() => {
    setSearchOpen(false);
    const h = activeHandle();
    h?.clearSearch();
    h?.focus();
  }, [activeHandle]);

  const handlePreviewTheme = useCallback((draft) => {
    if (!draft) {
      setPreviewTheme(null);
      return;
    }
    const res = normalizeTheme(draft, {});
    setPreviewTheme(res.ok ? res.theme : null);
  }, []);

  const handleDeleteTheme = useCallback(
    async (theme) => {
      await deleteTheme(theme);
      if (settingsRef.current.themeId === theme.id) {
        setSettings((s) => ({ ...s, themeId: DEFAULT_THEME.id }));
      }
    },
    [deleteTheme]
  );

  const handleClearSession = useCallback(async () => {
    // la page d'accueil ne doit plus proposer (ni réécrire) la session effacée
    setStartPage((sp) => {
      if (!sp) return sp;
      return sp.recents.length > 0 ? { ...sp, saved: null } : null;
    });
    await clear();
    setSettingsOpen(false);
  }, [clear]);

  /* ------------------------- image d'arrière-plan ------------------------- */
  const handlePickBackground = useCallback(async () => {
    const res = await window.terma?.background.pick();
    if (!res || res.canceled) return;
    if (res.error || !res.dataUrl) {
      showToast(res?.error || "Impossible de charger l'image.");
      return;
    }
    setBgImageUrl(res.dataUrl);
    setSettings((s) => ({ ...s, backgroundImage: res.path }));
  }, [showToast]);

  const handleClearBackground = useCallback(() => {
    setBgImageUrl(null);
    setSettings((s) => ({ ...s, backgroundImage: null }));
  }, []);

  /* -------------------------- raccourcis clavier -------------------------- */
  useEffect(() => {
    const onKey = (e) => {
      const k = e.key.toLowerCase();

      // Ctrl+Tab / Ctrl+Shift+Tab : cycle des onglets — Ctrl sur TOUTES les
      // plateformes (convention onglets, y compris sur mac).
      if (e.ctrlKey && k === 'tab') {
        e.preventDefault();
        if (e.shiftKey) prevTab();
        else nextTab();
        return;
      }

      // Autres raccourcis : touche de commande de la plateforme (Cmd/Ctrl)
      if (!isMod(e)) return;

      // Cmd/Ctrl+1..9 : aller à l'onglet N — jamais dans le menu natif macOS,
      // donc traité ici sur toutes les plateformes.
      if (!e.shiftKey && /^[1-9]$/.test(k)) {
        e.preventDefault();
        const n = parseInt(k, 10);
        if (n === 9) goToIndex(tabsRef.current.length - 1);
        else goToIndex(n - 1);
        return;
      }

      // Sur macOS, les raccourcis qui suivent appartiennent au menu natif
      // (electron/main.js) : c'est lui qui possède l'accélérateur et déclenche
      // l'action via `menu:action`. Les traiter aussi ici les exécuterait deux
      // fois.
      if (isMac) return;

      if (!e.shiftKey && k === 't') {
        e.preventDefault();
        openTab();
      } else if (!e.shiftKey && k === 'w') {
        e.preventDefault();
        closeActivePane();
      } else if (e.shiftKey && k === 'w') {
        e.preventDefault();
        if (activeIdRef.current) closeTab(activeIdRef.current);
      } else if (e.shiftKey && k === 'd') {
        e.preventDefault();
        splitActive('row');
      } else if (e.shiftKey && k === 'b') {
        e.preventDefault();
        splitActive('col');
      } else if (e.shiftKey && k === 'f') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openTab, closeTab, closeActivePane, splitActive, nextTab, prevTab, goToIndex]);

  // fermeture de la recherche : nettoyer le surlignage si on ferme via Ctrl+Shift+F
  useEffect(() => {
    if (!searchOpen) activeHandle()?.clearSearch();
  }, [searchOpen, activeHandle]);

  /* ---------------------- menu natif (barre macOS) ------------------------ */
  // Sur macOS le menu de l'app vit dans la barre de menus système : ses items
  // (et leurs raccourcis, cf. electron/main.js) arrivent ici sous forme
  // d'actions et déclenchent exactement le même code que le menu custom.
  useEffect(() => {
    const off = window.terma?.menu?.onAction((name) => {
      switch (name) {
        case 'new-tab':
          openTab();
          break;
        case 'duplicate-tab':
          if (activeIdRef.current) duplicateTab(activeIdRef.current);
          break;
        case 'split-right':
          splitActive('row');
          break;
        case 'split-down':
          splitActive('col');
          break;
        case 'close-pane':
          closeActivePane();
          break;
        case 'close-tab':
          if (activeIdRef.current) closeTab(activeIdRef.current);
          break;
        case 'search':
          setSearchOpen(true);
          break;
        case 'themes':
          setThemesOpen(true);
          break;
        case 'settings':
          setSettingsOpen(true);
          break;
        case 'check-updates':
          update.check({ silent: false });
          break;
        case 'import-session':
          handleImportTab();
          break;
        case 'export-session':
          if (activeIdRef.current) handleExportTab(activeIdRef.current);
          break;
        default:
          break;
      }
    });
    return () => off?.();
  }, [
    openTab,
    duplicateTab,
    splitActive,
    closeActivePane,
    closeTab,
    handleImportTab,
    handleExportTab,
    update.check,
  ]);

  /* ------------------------------- menus ---------------------------------- */

  const openTerminalMenu = useCallback(({ x, y, paneId }) => {
    setMenu({ kind: 'terminal', x, y, paneId });
  }, []);

  const openTabMenu = useCallback((e, id) => {
    setMenu({ kind: 'tab', x: e.clientX, y: e.clientY, targetId: id });
  }, []);

  const openAppMenu = useCallback(({ x, y }) => {
    setMenu({ kind: 'app', x, y });
  }, []);

  const closeMenu = useCallback(() => setMenu(null), []);

  const menuItems = (() => {
    if (!menu) return [];

    if (menu.kind === 'app') {
      return [
        {
          label: 'Nouvel onglet',
          shortcut: shortcut('Ctrl+T'),
          icon: <Plus size={14} strokeWidth={1.5} />,
          onClick: () => openTab(),
        },
        {
          label: "Dupliquer l'onglet",
          icon: <SquareStack size={14} strokeWidth={1.5} />,
          disabled: !activeTab,
          onClick: () => activeTab && duplicateTab(activeTab.id),
        },
        { separator: true },
        {
          label: 'Diviser à droite',
          shortcut: shortcut('Ctrl+Shift+D'),
          icon: <Columns2 size={14} strokeWidth={1.5} />,
          onClick: () => splitActive('row'),
        },
        {
          label: 'Diviser en bas',
          shortcut: shortcut('Ctrl+Shift+B'),
          icon: <Rows2 size={14} strokeWidth={1.5} />,
          onClick: () => splitActive('col'),
        },
        { separator: true },
        {
          label: 'Rechercher',
          shortcut: shortcut('Ctrl+Shift+F'),
          icon: <Search size={14} strokeWidth={1.5} />,
          onClick: () => setSearchOpen(true),
        },
        { separator: true },
        {
          label: 'Thèmes…',
          icon: <Palette size={14} strokeWidth={1.5} />,
          onClick: () => setThemesOpen(true),
        },
        {
          label: 'Importer une session…',
          icon: <Download size={14} strokeWidth={1.5} />,
          onClick: () => handleImportTab(),
        },
        {
          label: "Exporter la session de l'onglet…",
          icon: <Upload size={14} strokeWidth={1.5} />,
          disabled: !activeTab,
          onClick: () => activeTab && handleExportTab(activeTab.id),
        },
        { separator: true },
        {
          label: 'Rechercher les mises à jour…',
          icon: <RefreshCw size={14} strokeWidth={1.5} />,
          onClick: () => update.check({ silent: false }),
        },
        {
          label: 'Paramètres',
          icon: <Settings size={14} strokeWidth={1.5} />,
          onClick: () => setSettingsOpen(true),
        },
      ];
    }

    if (menu.kind === 'terminal') {
      const h = handlesRef.current.get(menu.paneId);
      const tab = tabs.find((t) => leavesOf(t.layout).some((l) => l.paneId === menu.paneId));
      const isSplit = tab ? leavesOf(tab.layout).length > 1 : false;
      return [
        {
          label: 'Copier',
          shortcut: shortcut('Ctrl+Shift+C', '⌘C'),
          icon: <Copy size={14} strokeWidth={1.5} />,
          onClick: () => h?.copy(),
        },
        {
          label: 'Coller',
          shortcut: shortcut('Ctrl+Shift+V', '⌘V'),
          icon: <ClipboardPaste size={14} strokeWidth={1.5} />,
          onClick: () => h?.paste(),
        },
        { separator: true },
        {
          label: 'Tout sélectionner',
          icon: <TextSelect size={14} strokeWidth={1.5} />,
          onClick: () => h?.selectAll(),
        },
        {
          label: 'Effacer le terminal',
          icon: <Eraser size={14} strokeWidth={1.5} />,
          onClick: () => h?.clear(),
        },
        { separator: true },
        {
          label: 'Diviser à droite',
          shortcut: shortcut('Ctrl+Shift+D'),
          icon: <Columns2 size={14} strokeWidth={1.5} />,
          disabled: !tab,
          onClick: () => tab && splitPane(tab.id, menu.paneId, 'row'),
        },
        {
          label: 'Diviser en bas',
          shortcut: shortcut('Ctrl+Shift+B'),
          icon: <Rows2 size={14} strokeWidth={1.5} />,
          disabled: !tab,
          onClick: () => tab && splitPane(tab.id, menu.paneId, 'col'),
        },
        {
          label: isSplit ? 'Fermer le panneau' : "Fermer l'onglet",
          shortcut: shortcut('Ctrl+W'),
          icon: <X size={14} strokeWidth={1.5} />,
          disabled: !tab,
          onClick: () => tab && closePane(tab.id, menu.paneId),
        },
        { separator: true },
        {
          label: 'Rechercher',
          shortcut: shortcut('Ctrl+Shift+F'),
          icon: <Search size={14} strokeWidth={1.5} />,
          onClick: () => setSearchOpen(true),
        },
        {
          label: 'Nouvel onglet',
          shortcut: shortcut('Ctrl+T'),
          icon: <Plus size={14} strokeWidth={1.5} />,
          onClick: () => openTab(),
        },
      ];
    }

    // menu d'onglet
    return [
      {
        label: 'Nouvel onglet',
        shortcut: shortcut('Ctrl+T'),
        icon: <Plus size={14} strokeWidth={1.5} />,
        onClick: () => openTab(),
      },
      {
        label: 'Dupliquer',
        icon: <SquareStack size={14} strokeWidth={1.5} />,
        onClick: () => duplicateTab(menu.targetId),
      },
      {
        label: 'Renommer',
        icon: <Pencil size={14} strokeWidth={1.5} />,
        onClick: () => setRenamingId(menu.targetId),
      },
      { separator: true },
      {
        label: 'Exporter la session…',
        icon: <Upload size={14} strokeWidth={1.5} />,
        onClick: () => handleExportTab(menu.targetId),
      },
      { separator: true },
      {
        label: "Fermer l'onglet",
        shortcut: shortcut('Ctrl+Shift+W'),
        icon: <X size={14} strokeWidth={1.5} />,
        onClick: () => closeTab(menu.targetId),
      },
      {
        label: 'Fermer les autres',
        icon: <XCircle size={14} strokeWidth={1.5} />,
        disabled: tabs.length < 2,
        onClick: () => closeOthers(menu.targetId),
      },
    ];
  })();

  const termSettings = {
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
    cursorStyle: settings.cursorStyle,
    cursorBlink: settings.cursorBlink,
  };

  // Image active : le fond d'xterm devient transparent pour laisser voir
  // l'image (la lisibilité est assurée par le voile teinté en CSS, .has-bg).
  const hasBgImage = !!bgImageUrl;
  const effectiveTermTheme = hasBgImage
    ? { ...termTheme, background: '#00000000' }
    : termTheme;

  return (
    <div
      className={'app platform-' + platform + (hasBgImage ? ' has-bg' : '')}
      style={hasBgImage ? { '--bg-blur': `${settings.backgroundBlur || 0}px` } : undefined}
    >
      {hasBgImage && (
        <div
          className="app-bg"
          style={{ backgroundImage: `url("${bgImageUrl}")` }}
          aria-hidden="true"
        />
      )}
      <TitleBar
        isMaximized={isMaximized}
        onMinimize={() => window.terma?.window.minimize()}
        onToggleMaximize={() => window.terma?.window.toggleMaximize()}
        onClose={() => window.terma?.window.close()}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenAppMenu={openAppMenu}
        quotaVisible={codeModeQuotaOn(settings.codeMode) && !!claudeQuota?.available}
        quota={claudeQuota?.quota || null}
        projectsVisible={projectsOn}
        projectsOpen={projectsOpen}
        onToggleProjects={() => (projectsOpen ? closeProjects() : setProjectsOpen(true))}
      >
        <TabBar
          tabs={tabs}
          activeId={activeId}
          renamingId={renamingId}
          onActivate={(id) => {
            setActiveId(id);
            closeProjects();
          }}
          onClose={closeTab}
          onNewTab={handleNewTab}
          onMoveTab={moveTab}
          tabStates={tabStates}
          onTabContextMenu={openTabMenu}
          onStartRename={setRenamingId}
          onCommitRename={(id, value) => {
            renameTab(id, value);
            setRenamingId(null);
          }}
          onCancelRename={() => setRenamingId(null)}
        />
      </TitleBar>

      <div className="terminal-stack">
        {tabs.map((tab) => (
          <PaneArea
            key={tab.id}
            tab={tab}
            visible={tab.id === activeId}
            inert={projectsOpen}
            termSettings={termSettings}
            termTheme={effectiveTermTheme}
            onCwd={(paneId, cwd) => handleCwd(tab.id, paneId, cwd)}
            onContextMenu={openTerminalMenu}
            onFocusPane={handleFocusPane}
            onPaneInput={handlePaneInput}
            paneStates={indicatorOn ? paneStates : null}
            dropEnabled={codeModeDropOn(settings.codeMode)}
            onDropError={showToast}
            onRatioChange={setPaneRatio}
            registerHandle={registerHandle}
            unregisterHandle={unregisterHandle}
          />
        ))}
        {tabs.length === 0 &&
          (startPage ? (
            <StartPage
              saved={startPage.saved}
              recents={startPage.recents}
              projects={startProjects}
              home={startPage.home}
              onResume={handleStartResume}
              onOpenProject={handleStartProject}
              onOpenFolder={handleStartOpenFolder}
              onRemoveRecent={handleRemoveRecent}
              onNewTerminal={handleStartNew}
            />
          ) : (
            <div className="empty-stack" />
          ))}

        {projectsOpen && (
          <ProjectsView
            theme={termTheme}
            guardRef={projectsGuardRef}
            escapeOff={settingsOpen || themesOpen || !!menu}
            onLaunch={handleLaunchProject}
            onOpenTerminal={handleProjectTerminal}
            onClose={closeProjects}
            showToast={showToast}
          />
        )}

        {searchOpen && (
          <SearchBar
            onFindNext={(q) => activeHandle()?.findNext(q)}
            onFindPrevious={(q) => activeHandle()?.findPrevious(q)}
            onClose={handleSearchClose}
          />
        )}
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={closeMenu} />
      )}

      {settingsOpen && (
        <SettingsPopover
          settings={settings}
          integrationStatus={integrationStatus}
          codeModeStatus={codeModeStatus}
          appVersion={update.currentVersion}
          updateChecking={update.checking}
          onCheckUpdates={() => update.check({ silent: false })}
          onChange={setSettings}
          onClearSession={handleClearSession}
          onPickBackground={handlePickBackground}
          onClearBackground={handleClearBackground}
          onOpenThemes={() => {
            setSettingsOpen(false);
            setThemesOpen(true);
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {themesOpen && (
        <ThemesPanel
          themes={themes}
          activeTheme={activeTheme}
          onSelect={(id) => setSettings((s) => ({ ...s, themeId: id }))}
          onImport={importTheme}
          onDelete={handleDeleteTheme}
          onExport={exportTheme}
          onSaveCustom={saveCustomTheme}
          onOpenFolder={openThemesFolder}
          onPreview={handlePreviewTheme}
          onClose={() => {
            setPreviewTheme(null);
            setThemesOpen(false);
          }}
        />
      )}

      {update.available && (
        <UpdateBanner
          version={update.available.latestVersion}
          onDownload={update.download}
          onDismiss={update.dismiss}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
