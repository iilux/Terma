import React, { useEffect } from 'react';
import {
  X,
  RotateCcw,
  Trash2,
  Palette,
  Image as ImageIcon,
  Droplets,
  Gamepad2,
  Moon,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { isMac } from '../platform.js';
import { CODE_MODE_FEATURES, normalizeCodeMode } from '../codeMode.js';

/** Dernier segment d'un chemin (affichage du nom de l'image de fond). */
function fileNameOf(p) {
  if (!p) return '';
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** Libellé humain du statut d'une intégration (remonté par le main). */
const INTEGRATION_STATUS_LABELS = {
  unconfigured: "ID d'application Discord non configuré",
  connecting: 'Connexion à Discord…',
  connected: 'Connecté à Discord',
  unavailable: 'Discord introuvable — vérifie qu’il est lancé',
};

/** Choix « Au démarrage » (settings.startupMode). */
const STARTUP_OPTIONS = [
  {
    id: 'startPage',
    label: 'Accueil',
    hint: 'Une page propose de reprendre la session ou d’ouvrir un dossier récent.',
  },
  {
    id: 'restore',
    label: 'Restaurer',
    hint: 'Les onglets de la dernière session se rouvrent directement.',
  },
  {
    id: 'blank',
    label: 'Vierge',
    hint: 'Un nouveau terminal dans le dossier personnel.',
  },
];

/** Interrupteur on/off au style de l'app. */
function Toggle({ on, onToggle, label }) {
  return (
    <button
      className={'toggle' + (on ? ' on' : '')}
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onToggle}
    >
      <span className="toggle-knob" />
    </button>
  );
}

/**
 * Section Code Mode, générée depuis CODE_MODE_FEATURES (src/codeMode.js) :
 * ajouter une fonctionnalité n'exige aucun JSX ici.
 */
function CodeModeSection({ settings, status, onChange }) {
  const codeMode = normalizeCodeMode(settings.codeMode);
  const update = (next) => onChange({ ...settings, codeMode: next });
  const setOption = (featureId, key, value) =>
    update({
      ...codeMode,
      features: {
        ...codeMode.features,
        [featureId]: { ...codeMode.features[featureId], [key]: value },
      },
    });

  return (
    <div className="settings-section">
      <div className="settings-section-label">Code Mode</div>

      <label className="settings-row">
        <span className="settings-row-text">
          <Sparkles size={14} strokeWidth={1.5} />
          Activer le Code Mode
        </span>
        <Toggle
          on={codeMode.enabled}
          label="Activer le Code Mode"
          onToggle={() => update({ ...codeMode, enabled: !codeMode.enabled })}
        />
      </label>
      <div className="settings-hint">
        {codeMode.enabled
          ? 'Prend effet dans les terminaux ouverts après l’activation. Tes fichiers de configuration ne sont jamais modifiés.'
          : 'Fonctions IA optionnelles. Tant que c’est désactivé, rien ne tourne et rien n’est ajouté à tes shells.'}
      </div>

      {codeMode.enabled &&
        CODE_MODE_FEATURES.map((feature) => {
          const config = codeMode.features[feature.id];
          const statusLabel = feature.statusLabels[status?.[feature.id]] || null;
          return (
            <div className="settings-feature" key={feature.id}>
              <div className="settings-feature-head">{feature.label}</div>
              <div className="settings-hint">{feature.hint}</div>
              {feature.options
                .filter((opt) => !opt.parent || config[opt.parent])
                .map((opt) => (
                  <label className="settings-row" key={opt.key}>
                    <span className={'settings-row-text sub' + (opt.parent ? ' nested' : '')}>
                      {opt.label}
                    </span>
                    <Toggle
                      on={config[opt.key]}
                      label={opt.label}
                      onToggle={() => setOption(feature.id, opt.key, !config[opt.key])}
                    />
                  </label>
                ))}
              {statusLabel && <div className="settings-hint">{statusLabel}</div>}
            </div>
          );
        })}
    </div>
  );
}

/**
 * Réglages essentiels de la session (le panneau complet arrive en Phase 6).
 * Pour l'instant : thèmes, image d'arrière-plan (optionnelle, flou réglable),
 * (dé)activer la restauration de session + effacer la session enregistrée.
 * Les réglages sont persistés dans session.json.
 */
export default function SettingsPopover({
  settings,
  integrationStatus,
  codeModeStatus,
  appVersion,
  updateChecking,
  onChange,
  onClearSession,
  onOpenThemes,
  onPickBackground,
  onClearBackground,
  onCheckUpdates,
  onClose,
}) {
  const discord = settings.integrations?.discordRpc || {
    enabled: false,
    showTabName: false,
  };
  const setDiscord = (patch) =>
    onChange({
      ...settings,
      integrations: {
        ...settings.integrations,
        discordRpc: { ...discord, ...patch },
      },
    });
  const discordStatusLabel =
    INTEGRATION_STATUS_LABELS[integrationStatus?.['discord-rpc']] || null;

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="popover-backdrop" onMouseDown={onClose}>
      <div className="settings-popover" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <span className="settings-title">Paramètres</span>
          <button className="icon-btn" onClick={onClose} aria-label="Fermer">
            <X size={15} strokeWidth={1.5} />
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-label">Apparence</div>
          <button className="settings-action" onClick={onOpenThemes}>
            <Palette size={14} strokeWidth={1.5} />
            Gérer les thèmes…
          </button>

          <button className="settings-action" onClick={onPickBackground}>
            <ImageIcon size={14} strokeWidth={1.5} />
            {settings.backgroundImage
              ? "Changer l'image d'arrière-plan…"
              : "Image d'arrière-plan… (optionnelle)"}
          </button>

          {settings.backgroundImage && (
            <>
              <div className="settings-bg-row">
                <span className="settings-bg-name" title={settings.backgroundImage}>
                  {fileNameOf(settings.backgroundImage)}
                </span>
                <button
                  className="icon-btn small danger"
                  onClick={onClearBackground}
                  aria-label="Retirer l'image d'arrière-plan"
                  title="Retirer l'image"
                >
                  <X size={13} strokeWidth={1.5} />
                </button>
              </div>

              <label className="settings-row">
                <span className="settings-row-text">
                  <Droplets size={14} strokeWidth={1.5} />
                  Flou
                </span>
                <span className="slider-wrap">
                  <input
                    type="range"
                    className="slider"
                    min="0"
                    max="24"
                    step="1"
                    value={settings.backgroundBlur || 0}
                    onChange={(e) =>
                      onChange({ ...settings, backgroundBlur: Number(e.target.value) })
                    }
                  />
                  <span className="slider-value">{settings.backgroundBlur || 0}px</span>
                </span>
              </label>
            </>
          )}
        </div>

        <div className="settings-section">
          <div className="settings-section-label">Intégrations</div>

          <label className="settings-row">
            <span className="settings-row-text">
              <Gamepad2 size={14} strokeWidth={1.5} />
              Discord Rich Presence
            </span>
            <button
              className={'toggle' + (discord.enabled ? ' on' : '')}
              role="switch"
              aria-checked={discord.enabled}
              onClick={() => setDiscord({ enabled: !discord.enabled })}
            >
              <span className="toggle-knob" />
            </button>
          </label>

          {discord.enabled && (
            <>
              <label className="settings-row">
                <span className="settings-row-text sub">
                  Afficher le nom de l’onglet actif
                </span>
                <button
                  className={'toggle' + (discord.showTabName ? ' on' : '')}
                  role="switch"
                  aria-checked={discord.showTabName}
                  onClick={() => setDiscord({ showTabName: !discord.showTabName })}
                >
                  <span className="toggle-knob" />
                </button>
              </label>
              {discordStatusLabel && (
                <div className="settings-hint">{discordStatusLabel}</div>
              )}
            </>
          )}
        </div>

        <CodeModeSection settings={settings} status={codeModeStatus} onChange={onChange} />

        <div className="settings-section">
          <div className="settings-section-label">Session</div>

          <div className="settings-row">
            <span className="settings-row-text">
              <RotateCcw size={14} strokeWidth={1.5} />
              Au démarrage
            </span>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Au démarrage">
            {STARTUP_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                role="radio"
                aria-checked={settings.startupMode === opt.id}
                className={'segmented-item' + (settings.startupMode === opt.id ? ' on' : '')}
                onClick={() => onChange({ ...settings, startupMode: opt.id })}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="settings-hint flush">
            {STARTUP_OPTIONS.find((o) => o.id === settings.startupMode)?.hint}
          </div>

          <label className="settings-row">
            <span className="settings-row-text">
              <Moon size={14} strokeWidth={1.5} />
              Continuer en arrière-plan à la fermeture
            </span>
            <button
              className={'toggle' + (settings.keepInBackground !== false ? ' on' : '')}
              role="switch"
              aria-checked={settings.keepInBackground !== false}
              onClick={() =>
                onChange({
                  ...settings,
                  keepInBackground: settings.keepInBackground === false,
                })
              }
            >
              <span className="toggle-knob" />
            </button>
          </label>
          <div className="settings-hint">
            {isMac
              ? 'Fermer la fenêtre garde les shells actifs — Terma reste dans le Dock et rouvrir reprend exactement où vous en étiez.'
              : 'Fermer la fenêtre garde les shells actifs dans la barre système — rouvrir Terma reprend exactement où vous en étiez.'}
          </div>

          <button className="settings-action danger" onClick={onClearSession}>
            <Trash2 size={14} strokeWidth={1.5} />
            Effacer la session enregistrée
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-label">Application</div>

          <label className="settings-row">
            <span className="settings-row-text">
              <RefreshCw size={14} strokeWidth={1.5} />
              Vérifier les mises à jour au démarrage
            </span>
            <button
              className={'toggle' + (settings.checkUpdates !== false ? ' on' : '')}
              role="switch"
              aria-checked={settings.checkUpdates !== false}
              onClick={() =>
                onChange({ ...settings, checkUpdates: settings.checkUpdates === false })
              }
            >
              <span className="toggle-knob" />
            </button>
          </label>
          <div className="settings-hint">
            Au plus une fois par jour, Terma lit le numéro de la dernière version
            publiée sur GitHub. Rien n’est envoyé et rien n’est installé : une mise à
            jour se télécharge toujours à la main, depuis votre navigateur.
          </div>

          <button className="settings-action" onClick={onCheckUpdates} disabled={updateChecking}>
            <RefreshCw size={14} strokeWidth={1.5} />
            {updateChecking ? 'Vérification…' : 'Vérifier maintenant'}
          </button>
        </div>

        {/* Version remontée par le main (app.getVersion) : une chaîne codée en dur
            ici finit toujours par mentir après un bump de version. */}
        <div className="settings-footer">Terma{appVersion ? ` — v${appVersion}` : ''}</div>
      </div>
    </div>
  );
}
