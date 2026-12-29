import { useEffect, useState } from 'react';
import { isWindows } from '../platform.js';

const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');

// dossiers que le système vide tout seul (vignette d'une capture d'écran…)
const TEMP_RE = /^(\/private)?\/var\/folders\/|\\AppData\\Local\\Temp\\/i;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Chemin tel qu'un terminal l'attend : signes spéciaux précédés d'une barre
 * oblique inverse, ou chemin entre guillemets sous Windows.
 */
export function escapePath(p, windows = isWindows) {
  if (windows) return /[^\p{L}\p{N}\p{M}\\/._\-+:~]/u.test(p) ? `"${p}"` : p;
  return p.replace(/[^\p{L}\p{N}\p{M}/._\-+:,@%=]/gu, '\\$&');
}

/** Chemin durable d'un fichier déposé, ou null s'il ne peut pas être joint. */
async function droppedPath(file) {
  let filePath = window.terma?.drop?.pathOf(file) || '';
  if (file.type.startsWith('image/') && (!filePath || TEMP_RE.test(filePath))) {
    filePath = await window.terma?.drop?.saveImage(new Uint8Array(await file.arrayBuffer()));
  }
  if (!filePath || CONTROL_RE.test(filePath)) return null;
  // PowerShell interprète $ et ` même entre guillemets : un nom de fichier ne
  // doit pas pouvoir devenir une commande
  if (isWindows && /[$`]/.test(filePath)) return null;
  return filePath;
}

/**
 * Code Mode : glisser des fichiers sur un terminal. Leur chemin est collé dans
 * la zone de saisie, SANS valider ; Claude Code en fait une image jointe.
 * @param {React.RefObject<HTMLElement>} ref zone de dépôt
 * @param {boolean} enabled
 * @param {{ paste: (text: string) => void, onError: (text: string) => void }} actions
 * @returns {boolean} des fichiers survolent la zone
 */
export function useFileDrop(ref, enabled, { paste, onError }) {
  const [over, setOver] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return undefined;
    const onOver = (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setOver(true);
    };
    const onLeave = (e) => {
      if (!el.contains(e.relatedTarget)) setOver(false);
    };
    const onDrop = async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setOver(false);
      // la liste se vide dès que l'événement est fini
      const files = Array.from(e.dataTransfer.files);
      for (const file of files) {
        let filePath = null;
        try {
          filePath = await droppedPath(file);
        } catch (err) {
          console.error('[drop]', err);
        }
        if (filePath) paste(`${escapePath(filePath)} `);
        else onError(`Impossible de joindre « ${file.name} ».`);
      }
    };
    el.addEventListener('dragover', onOver);
    el.addEventListener('dragleave', onLeave);
    el.addEventListener('drop', onDrop);
    return () => {
      el.removeEventListener('dragover', onOver);
      el.removeEventListener('dragleave', onLeave);
      el.removeEventListener('drop', onDrop);
      setOver(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  return over;
}

/** Un fichier lâché hors d'un terminal ne doit pas remplacer la page de l'app. */
export function useBlockStrayDrops() {
  useEffect(() => {
    const block = (e) => {
      if (!hasFiles(e) || e.defaultPrevented) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', block);
    window.addEventListener('drop', block);
    return () => {
      window.removeEventListener('dragover', block);
      window.removeEventListener('drop', block);
    };
  }, []);
}
