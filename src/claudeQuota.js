/**
 * Code Mode : mise en forme du quota de l'abonnement Claude.
 *
 * Une fenêtre vient du main sous la forme { used: 0-100, resetsAt: ms | null },
 * ou null tant que Claude ne l'a pas transmise.
 */

export const QUOTA_WINDOWS = [
  { key: 'fiveHour', label: '5 heures' },
  { key: 'sevenDay', label: 'Hebdomadaire' },
];

const WARN_AT = 80;
const DANGER_AT = 95;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Ce qu'il faut afficher pour une fenêtre à l'instant `now`. */
export function quotaView(win, now) {
  if (!win) {
    return { used: null, level: 'ok', value: '—', detail: 'Pas encore de données' };
  }
  // l'heure de remise à zéro est passée : l'ancien pourcentage est périmé
  if (win.resetsAt && win.resetsAt <= now) {
    return { used: 0, level: 'ok', value: '0 %', detail: 'Remis à zéro depuis la dernière mise à jour' };
  }
  const level = win.used >= DANGER_AT ? 'danger' : win.used >= WARN_AT ? 'warn' : 'ok';
  return {
    used: win.used,
    level,
    value: `${Math.round(win.used)} % utilisés`,
    detail: win.resetsAt
      ? `Remise à zéro dans ${formatDuration(win.resetsAt - now)} (${formatDate(win.resetsAt, now)})`
      : 'Heure de remise à zéro inconnue',
  };
}

/** « 12 min », « 2 h 05 », « 3 j 4 h » (arrondi à la minute supérieure). */
export function formatDuration(ms) {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours} h ${String(rest).padStart(2, '0')}` : `${hours} h`;
  }
  const rest = hours % 24;
  return rest ? `${Math.floor(hours / 24)} j ${rest} h` : `${hours / 24} j`;
}

/** « à l’instant », « il y a 5 min »… */
export function formatAgo(ms) {
  if (ms < MINUTE) return 'à l’instant';
  if (ms < HOUR) return `il y a ${Math.floor(ms / MINUTE)} min`;
  if (ms < DAY) return `il y a ${Math.floor(ms / HOUR)} h`;
  return `il y a ${Math.floor(ms / DAY)} j`;
}

/** « 14:30 » le jour même, « sam. 26 déc., 05:00 » sinon. */
function formatDate(ts, now) {
  const date = new Date(ts);
  const time = { hour: '2-digit', minute: '2-digit' };
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString('fr-FR', time)
    : date.toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', ...time });
}
