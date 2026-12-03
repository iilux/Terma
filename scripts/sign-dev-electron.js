'use strict';

/**
 * macOS, développement uniquement : signature ad-hoc complète de l'Electron
 * de node_modules.
 *
 * Le paquet npm `electron` n'a qu'une signature minimale posée par l'éditeur
 * de liens (« adhoc,linker-signed »). macOS refuse alors toute notification
 * de l'app (UNErrorDomain error 1), donc celles du Code Mode. Une vraie
 * signature ad-hoc (`codesign --sign -`) suffit.
 *
 * - Ne fait rien hors macOS, ni si la signature est déjà complète : en
 *   pratique une seule fois, puis à nouveau seulement si npm réinstalle
 *   Electron.
 * - Ne touche qu'à node_modules/electron du projet, sans réseau :
 *   /usr/bin/codesign est fourni par macOS.
 * - Jamais pendant qu'une instance de dev tourne : re-signer le binaire d'un
 *   process en cours pourrait le faire planter.
 * - Un échec n'empêche pas le lancement : seules les notifications manquent.
 *
 * Appelé par scripts/dev.js ; lançable seul : `node scripts/sign-dev-electron.js`.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CODESIGN = '/usr/bin/codesign';
const PGREP = '/usr/bin/pgrep';

/** @returns {'skipped' | 'already-signed' | 'busy' | 'signed' | 'failed'} */
function ensureDevElectronSigned(root = path.join(__dirname, '..')) {
  if (process.platform !== 'darwin') return 'skipped';

  let bin;
  try {
    bin = require(require.resolve('electron', { paths: [root] })); // chemin du binaire
  } catch (err) {
    return 'skipped';
  }
  const app = path.resolve(bin, '..', '..', '..'); // …/Electron.app
  const nodeModules = path.join(root, 'node_modules') + path.sep;
  // garde-fou : uniquement l'Electron.app de ce projet
  if (!app.endsWith('.app') || !app.startsWith(nodeModules) || !fs.existsSync(app)) {
    return 'skipped';
  }

  // `codesign -dv` décrit la signature sur stderr (code ≠ 0 si aucune)
  const info = spawnSync(CODESIGN, ['-dv', app], { encoding: 'utf8' });
  const details = `${info.stderr || ''}${info.stdout || ''}`;
  const complete = info.status === 0 && /Signature=adhoc/.test(details) && !/linker-signed/.test(details);
  if (complete || (info.status === 0 && !/Signature=adhoc/.test(details))) {
    // ad-hoc complète, ou vraie identité (Developer ID) : on n'y touche pas
    return 'already-signed';
  }

  if (spawnSync(PGREP, ['-f', bin]).status === 0) {
    console.warn(
      '[dev] Electron de dev déjà lancé : signature ad-hoc reportée au prochain démarrage ' +
        '(sans elle, macOS bloque les notifications du Code Mode).'
    );
    return 'busy';
  }

  const res = spawnSync(CODESIGN, ['--force', '--deep', '--sign', '-', app], { encoding: 'utf8' });
  if (res.status !== 0) {
    console.warn('[dev] signature ad-hoc de l’Electron de dev impossible :', (res.stderr || '').trim());
    return 'failed';
  }
  console.log('[dev] Electron de dev signé ad-hoc (macOS : nécessaire aux notifications du Code Mode).');
  return 'signed';
}

if (require.main === module) {
  console.log(ensureDevElectronSigned());
}

module.exports = { ensureDevElectronSigned };
