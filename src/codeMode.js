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
    },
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
