import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { QUOTA_WINDOWS, quotaView, formatAgo } from '../claudeQuota.js';

// rafraîchit les durées affichées et vide une barre dont la fenêtre a expiré
const TICK_MS = 30 * 1000;

/**
 * Code Mode : quota de l'abonnement Claude dans la barre de titre. Deux
 * barres superposées (5 heures en haut, 7 jours en bas) ; le détail est dans
 * une infobulle, au survol ou au focus clavier.
 *
 * L'infobulle est rendue dans <body> : la zone du terminal passerait sinon
 * par-dessus quand une image d'arrière-plan est active.
 */
export default function QuotaBars({ quota }) {
  const ref = useRef(null);
  const [now, setNow] = useState(() => Date.now());
  const [anchor, setAnchor] = useState(null); // position de l'infobulle, ou null

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [quota]);

  const show = () => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    setNow(Date.now());
    setAnchor({ top: rect.bottom + 8, right: Math.max(8, window.innerWidth - rect.right) });
  };
  const hide = () => setAnchor(null);

  const views = QUOTA_WINDOWS.map((w) => ({ ...w, ...quotaView(quota?.[w.key], now) }));
  const label =
    'Quota Claude. ' + views.map((v) => `${v.label} : ${v.value}, ${v.detail}`).join('. ');

  return (
    <div
      ref={ref}
      className="quota"
      role="img"
      tabIndex={0}
      aria-label={label}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      {views.map((v) => (
        <QuotaBar key={v.key} view={v} />
      ))}

      {anchor &&
        createPortal(
          <div className="quota-tip" style={anchor} aria-hidden="true">
            <div className="quota-tip-title">Quota Claude</div>
            {views.map((v) => (
              <div className="quota-tip-row" key={v.key}>
                <div className="quota-tip-head">
                  <span>{v.label}</span>
                  <span className="quota-tip-value">{v.value}</span>
                </div>
                <QuotaBar view={v} />
                <div className="quota-tip-detail">{v.detail}</div>
              </div>
            ))}
            <div className="quota-tip-foot">
              {quota
                ? `Mis à jour ${formatAgo(now - quota.receivedAt)}`
                : 'Lance claude dans un nouvel onglet : ton quota s’affiche au plus tard après sa première réponse.'}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

function QuotaBar({ view }) {
  return (
    <span className="quota-bar">
      <span className={'quota-fill ' + view.level} style={{ width: `${view.used ?? 0}%` }} />
    </span>
  );
}
