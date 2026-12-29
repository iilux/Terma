/**
 * Code Mode : fonctions IA optionnelles, côté renderer.
 *
 * Tout est opt-in : `codeMode.enabled` vaut false par défaut et, tant qu'il
 * reste à false, le main ne démarre rien (pas de hook, pas de canal local,
 * aucune variable d'environnement injectée dans les shells).
 *
 * Une fonctionnalité = un module dans electron/code-mode/ + une entrée dans
 * CODE_MODE_FEATURES ci-dessous. Le panneau de réglages, les valeurs par
 * défaut et la normalisation de session.json sont tous dérivés de ce tableau.
 *
 * ⚠ Les valeurs `default` doivent refléter `defaults` du module main
 * correspondant (le main revalide tout ce qu'il reçoit et retombe sur ses
 * propres défauts).
 */

import { leavesOf } from './hooks/paneTree.js';

/**
 * @typedef {{ key: string, label: string, default: boolean, parent?: string }} FeatureOption
 * `parent` : l'option n'a de sens que si l'option `parent` est active (elle
 * est alors affichée en retrait et masquée sinon).
 */
export const CODE_MODE_FEATURES = [
  {
    id: 'claude-notify',
    label: 'Claude Code',
    hint: 'Savoir quand Claude a fini de répondre ou attend ta réponse.',
    options: [
      {
        key: 'notifications',
        label: 'Notification système quand Claude a répondu',
        default: true,
      },
      {
        key: 'showTabName',
        label: 'Nom de l’onglet et dossier dans la notification',
        default: true,
        parent: 'notifications',
      },
      { key: 'sound', label: 'Son', default: false, parent: 'notifications' },
      {
        key: 'notifyWhenFocused',
        label: 'Notifier même si Terma est au premier plan',
        default: false,
        parent: 'notifications',
      },
      {
        key: 'indicator',
        label: 'Indicateur sur l’onglet / le panneau',
        default: true,
      },
    ],
    // statuts remontés par le module main → message affiché sous la feature
    statusLabels: {
      error:
        'Impossible de préparer l’intégration Claude Code (détails dans la console de Terma).',
      'unsupported-path':
        'Le dossier de données de Terma contient un caractère non pris en charge ($, ` ou ") : intégration Claude désactivée.',
      'channel-error':
        'Canal local indisponible : Terma ne peut pas recevoir les événements de Claude (détails dans la console). Désactive puis réactive le Code Mode pour réessayer.',
      'notify-failed':
        'Le système a refusé la notification. macOS : l’app doit être signée (npm run dev s’en charge en développement) et autorisée dans Réglages Système › Notifications. Windows en développement : épingle electron.exe au menu Démarrer. Détails : README › Code Mode.',
      'notify-unsupported':
        'Notifications système indisponibles sur ce système. L’indicateur dans les onglets reste actif.',
    },
  },
  {
    id: 'claude-quota',
    label: 'Quota Claude',
    hint: 'Quota 5 heures et hebdomadaire de ton abonnement Claude Pro ou Max, mis à jour quand Claude tourne dans Terma.',
    options: [
      {
        key: 'bars',
        label: 'Barres de quota dans la barre de titre',
        default: true,
      },
    ],
    statusLabels: {
      error:
        'Impossible de préparer le suivi du quota (détails dans la console de Terma).',
      'own-statusline':
        'Tu as déjà ta propre barre d’état Claude Code (statusLine) : Terma ne la remplace pas, les barres de quota restent masquées.',
      'unsupported-path':
        'Le dossier de données de Terma contient un caractère non pris en charge ($, ` ou ") : suivi du quota désactivé.',
      'channel-error':
        'Canal local indisponible : Terma ne peut pas recevoir le quota. Désactive puis réactive le Code Mode pour réessayer.',
    },
  },
  {
    id: 'claude-reopen',
    label: 'Réouverture de Claude',
    hint: 'Si Claude était ouvert dans un panneau à la fermeture de Terma, il y est relancé quand tu restaures la session (nouvelle conversation).',
    options: [
      {
        key: 'reopen',
        label: 'Rouvrir Claude à la restauration',
        default: true,
      },
    ],
    statusLabels: {},
  },
  {
    id: 'claude-projects',
    label: 'Projets et mémoire',
    hint: 'Lance Claude directement dans un projet. Il y note lui-même ce qui est important, dans une mémoire que tu vois sous forme de carte.',
    options: [
      {
        key: 'projects',
        label: 'Bouton Projets dans la barre de titre',
        default: true,
      },
    ],
    statusLabels: {
      error:
        'Impossible de préparer les projets (détails dans la console de Terma) : Claude n’aura pas accès à leur mémoire.',
    },
  },
  {
    id: 'image-drop',
    label: 'Images',
    hint: 'Glisse une image sur un terminal pour la joindre à ton message à Claude.',
    options: [
      {
        key: 'drop',
        label: 'Glisser-déposer dans les terminaux',
        default: true,
      },
    ],
    statusLabels: {},
  },
];

function defaultFeatureConfig(feature) {
  const out = {};
  for (const opt of feature.options) out[opt.key] = opt.default;
  return out;
}

export const DEFAULT_CODE_MODE = {
  enabled: false,
  features: Object.fromEntries(
    CODE_MODE_FEATURES.map((f) => [f.id, defaultFeatureConfig(f)])
  ),
};

/**
 * Réglages Code Mode lus depuis session.json : seules les features connues
 * et les options booléennes connues sont conservées, le reste retombe sur
 * les valeurs par défaut (fusion profonde, contrairement au reste des
 * réglages, pour qu'une nouvelle option ait sa valeur par défaut).
 */
export function normalizeCodeMode(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const srcFeatures = src.features && typeof src.features === 'object' ? src.features : {};
  const features = {};
  for (const feature of CODE_MODE_FEATURES) {
    const saved = srcFeatures[feature.id];
    const config = defaultFeatureConfig(feature);
    if (saved && typeof saved === 'object') {
      for (const key of Object.keys(config)) {
        if (typeof saved[key] === 'boolean') config[key] = saved[key];
      }
    }
    features[feature.id] = config;
  }
  return { enabled: src.enabled === true, features };
}

/** Charge utile envoyée au main (window.terma.codeMode.setState). */
export function codeModePayload(codeMode) {
  const normalized = normalizeCodeMode(codeMode);
  return { enabled: normalized.enabled, features: normalized.features };
}

/* ------------------------- états des panneaux ---------------------------- */

/** Libellés (infobulles, lecteurs d'écran) des états d'un panneau. */
export const PANE_STATE_LABELS = {
  running: 'Claude travaille…',
  waiting: 'Claude attend ta réponse',
  done: 'Claude a terminé',
};

const STATE_PRIORITY = new Map([
  ['waiting', 3],
  ['done', 2],
  ['running', 1],
]);

/** État le plus important d'une liste (waiting > done > running), ou null. */
export function strongestState(states) {
  let best = null;
  for (const state of states) {
    const rank = STATE_PRIORITY.get(state);
    if (rank && (!best || rank > STATE_PRIORITY.get(best))) best = state;
  }
  return best;
}

/** États qui demandent un retour de l'utilisateur (effacés par un ack). */
export function needsAck(state) {
  return state === 'waiting' || state === 'done';
}

/** L'indicateur dans les onglets et panneaux est-il demandé ? */
export function codeModeIndicatorOn(codeMode) {
  return !!codeMode?.enabled && codeMode.features?.['claude-notify']?.indicator === true;
}

/** Les barres de quota Claude sont-elles demandées ? */
export function codeModeQuotaOn(codeMode) {
  return !!codeMode?.enabled && codeMode.features?.['claude-quota']?.bars === true;
}

/** Faut-il relancer Claude dans les panneaux restaurés où il tournait ? */
export function codeModeReopenOn(codeMode) {
  return !!codeMode?.enabled && codeMode.features?.['claude-reopen']?.reopen === true;
}

/** Les projets (page Projets, mémoire de Claude) sont-ils demandés ? */
export function codeModeProjectsOn(codeMode) {
  return !!codeMode?.enabled && codeMode.features?.['claude-projects']?.projects === true;
}

/** Peut-on glisser une image sur un terminal ? */
export function codeModeDropOn(codeMode) {
  return !!codeMode?.enabled && codeMode.features?.['image-drop']?.drop === true;
}

/**
 * Contexte poussé au main pour le texte des notifications : panneau actif de
 * l'onglet affiché et, par panneau, le nom de son onglet et son dossier.
 */
export function codeModeContext(tabs, activeId) {
  const panes = {};
  let activePaneId = null;
  for (const tab of tabs) {
    if (tab.id === activeId) activePaneId = tab.activePaneId || null;
    for (const leaf of leavesOf(tab.layout)) {
      panes[leaf.paneId] = { title: tab.title || '', cwd: leaf.cwd || '' };
    }
  }
  return { activePaneId, panes };
}
