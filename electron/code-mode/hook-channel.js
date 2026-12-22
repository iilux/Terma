'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

const isWindows = process.platform === 'win32';

/**
 * Canal hook → Terma : strictement local, jamais de port TCP.
 *   macOS/Linux : socket Unix dans le dossier Code Mode (0700)
 *   Windows     : named pipe au nom aléatoire, tiré à chaque lancement
 *
 * Les hooks Claude Code appellent un petit client natif (sh + nc, ou
 * PowerShell) qui envoie UNE ligne :  TERMA1 <jeton> <id panneau> <événement>
 * Seul l'événement `quota` (voir ./claude-quota.js) porte des données, quatre
 * nombres :  … quota <% 5 h> <reset 5 h> <% 7 j> <reset 7 j>   (« - » = absent)
 * Le jeton (32 octets aléatoires) ne vit qu'en mémoire et n'est transmis aux
 * shells que par variable d'environnement. Ce qui arrive sur le canal est de
 * la donnée, jamais une commande : seuls un panneau connu et un événement de
 * la liste fermée (HOOK_EVENTS ou `quota`) sont acceptés. Rien n'est jamais
 * exécuté à partir d'un message reçu ; tout message non conforme est ignoré en
 * silence.
 */

/** Événements sans données acceptés (liste fermée). */
const HOOK_EVENTS = Object.freeze(['stop', 'notification', 'prompt']);
/** Seul événement avec données : quota de l'abonnement Claude. */
const QUOTA_EVENT = 'quota';
const PERCENT_RE = /^[0-9]{1,3}(\.[0-9]{1,2})?$/;
const EPOCH_RE = /^[0-9]{10}$/; // secondes
const PROTOCOL = 'TERMA1';
const PANE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
// macOS : sun_path fait 104 octets, NUL final compris
const SUN_PATH_MAX = 103;

// Limites du serveur : une ligne valide fait au plus ~180 octets.
const MAX_LINE_BYTES = 256;
const CONNECTION_TIMEOUT_MS = 2000;
const MAX_CONNECTIONS = 16;
// garde-fou contre un client qui inonderait le canal (bien au-delà d'un usage réel)
const RATE_WINDOW_MS = 1000;
const RATE_MAX_EVENTS = 50;

/**
 * Une fenêtre de quota : { used: 0-100, resetsAt: ms | null }, null si elle
 * est absente (« - »), undefined si elle n'est pas conforme.
 */
function parseQuotaWindow(used, reset) {
  if (reset !== '-' && !EPOCH_RE.test(reset)) return undefined;
  if (used === '-') return null;
  if (!PERCENT_RE.test(used)) return undefined;
  return {
    used: Math.min(100, Number(used)),
    resetsAt: reset === '-' ? null : Number(reset) * 1000,
  };
}

/**
 * Analyse une ligne reçue. Renvoie { paneId, event } si elle est conforme
 * (plus `data: { fiveHour, sevenDay }` pour un quota), null sinon. Le jeton
 * est comparé en temps constant.
 * @param {string} line ligne sans le \n final
 * @param {string} token jeton attendu
 */
function parseLine(line, token) {
  const parts = line.split(' ');
  const [proto, sentToken, paneId, event, ...args] = parts;
  if (args.length !== (event === QUOTA_EVENT ? 4 : 0)) return null;
  if (proto !== PROTOCOL) return null;
  if (!TOKEN_RE.test(sentToken) || !TOKEN_RE.test(token)) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sentToken, 'ascii'), Buffer.from(token, 'ascii'))) {
    return null;
  }
  if (!PANE_ID_RE.test(paneId)) return null;
  if (event === QUOTA_EVENT) {
    const fiveHour = parseQuotaWindow(args[0], args[1]);
    const sevenDay = parseQuotaWindow(args[2], args[3]);
    if (fiveHour === undefined || sevenDay === undefined) return null;
    if (!fiveHour && !sevenDay) return null;
    return { paneId, event, data: { fiveHour, sevenDay } };
  }
  if (!HOOK_EVENTS.includes(event)) return null;
  return { paneId, event };
}

/** Échappement shell POSIX : tout entre apostrophes. */
function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/** Dossier privé (0700) ; resserre les droits s'il existait déjà. */
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isWindows) fs.chmodSync(dir, 0o700);
}

/** Écriture atomique d'un fichier privé (0600) : jamais lu à moitié écrit. */
function writePrivateFile(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  if (!isWindows) fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    /* déjà absent */
  }
}

/** Client macOS/Linux : /bin/sh + nc -U (fournis avec macOS). */
function posixClientScript(socketPath) {
  return [
    '#!/bin/sh',
    '# Généré par Terma (Code Mode) : ne pas éditer, supprimé quand le Code Mode',
    '# est désactivé. Appelé par les hooks Claude Code d’un panneau Terma.',
    '#',
    '# - Ne lit JAMAIS ce que Claude transmet sur l’entrée standard (prompt,',
    '#   réponse…) : elle est fermée d’emblée.',
    '# - N’écrit rien sur stdout/stderr et sort TOUJOURS avec le code 0 : un',
    '#   hook ne doit jamais pouvoir bloquer un prompt ou un outil.',
    '# - Envoie une ligne au canal local de Terma : protocole, jeton, id du',
    '#   panneau, type d’événement. Délai dur de 2 s (nc -w 2).',
    'exec </dev/null >/dev/null 2>&1',
    'case "$1" in stop|notification|prompt) ;; *) exit 0 ;; esac',
    'case "${TERMA_PANE_ID:-}" in \'\'|*[!A-Za-z0-9-]*) exit 0 ;; esac',
    'case "${TERMA_CODE_MODE_TOKEN:-}" in \'\'|*[!0-9a-f]*) exit 0 ;; esac',
    `sock=${shQuote(socketPath)}`,
    '[ -S "$sock" ] || exit 0',
    '[ -x /usr/bin/nc ] || exit 0',
    `printf '${PROTOCOL} %s %s %s\\n' "$TERMA_CODE_MODE_TOKEN" "$TERMA_PANE_ID" "$1" | /usr/bin/nc -U -w 2 "$sock"`,
    'exit 0',
    '',
  ].join('\n');
}

/** Client Windows : PowerShell 5.1 (présent sur tout Windows), named pipe. */
function powershellClientScript(pipeName) {
  return [
    '# Généré par Terma (Code Mode) : ne pas éditer, supprimé quand le Code Mode',
    '# est désactivé. Appelé par les hooks Claude Code d’un panneau Terma.',
    '#',
    '# - Ne lit JAMAIS ce que Claude transmet sur l’entrée standard (prompt,',
    '#   réponse…).',
    '# - N’écrit rien et sort TOUJOURS avec le code 0 : un hook ne doit jamais',
    '#   pouvoir bloquer un prompt ou un outil.',
    '# - Envoie une ligne au named pipe de Terma ; délai dur de 2 s (Connect).',
    "param([string]$Kind = '')",
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    'try {',
    "  if (@('stop', 'notification', 'prompt') -cnotcontains $Kind) { exit 0 }",
    '  $pane = [string]$env:TERMA_PANE_ID',
    '  $token = [string]$env:TERMA_CODE_MODE_TOKEN',
    "  if ($pane -cnotmatch '^[A-Za-z0-9-]{1,64}$') { exit 0 }",
    "  if ($token -cnotmatch '^[0-9a-f]{64}$') { exit 0 }",
    `  $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${pipeName}', [System.IO.Pipes.PipeDirection]::Out)`,
    '  try {',
    '    $pipe.Connect(2000)',
    `    $bytes = [System.Text.Encoding]::ASCII.GetBytes("${PROTOCOL} $token $pane $Kind\`n")`,
    '    $pipe.Write($bytes, 0, $bytes.Length)',
    '    $pipe.Flush()',
    '  } finally {',
    '    $pipe.Dispose()',
    '  }',
    '} catch {}',
    'exit 0',
    '',
  ].join('\r\n');
}

/** Chemin du socket Unix ; repli dans le TMPDIR (privé par utilisateur sur macOS) si trop long. */
function unixSocketPath(baseDir) {
  const preferred = path.join(baseDir, 'hook.sock');
  if (Buffer.byteLength(preferred) <= SUN_PATH_MAX) return preferred;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.join(os.tmpdir(), `terma-code-mode-${uid}.sock`);
}

/** powershell.exe en chemin absolu (pas de dépendance au PATH), barres obliques. */
function windowsPowerShellPath() {
  const root = (process.env.SystemRoot || 'C:\\Windows').replace(/\\/g, '/');
  const exe = `${root}/System32/WindowsPowerShell/v1.0/powershell.exe`;
  return /^[A-Za-z]:\/[^\s$`"']+$/.test(exe) ? exe : 'powershell.exe';
}

/**
 * Socket laissé par un Terma qui a planté : supprimé avant d'écouter. Un
 * fichier qui n'est PAS un socket n'est jamais supprimé (erreur à la place).
 * Pas de risque de couper un autre Terma vivant : l'instance unique
 * (requestSingleInstanceLock) garantit qu'il n'y en a pas.
 */
function removeStaleSocket(socketPath) {
  let stat;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (!stat.isSocket()) {
    throw new Error(`${socketPath} existe et n'est pas un socket : fichier laissé intact`);
  }
  fs.unlinkSync(socketPath);
}

class HookChannel {
  /** @param {string} baseDir dossier privé du Code Mode (userData/code-mode) */
  constructor(baseDir) {
    this.baseDir = baseDir;
    this.running = false; // fichiers prêts, variables transmissibles aux shells
    this.listening = false; // serveur effectivement à l'écoute
    this.token = null;
    this.endpoint = null;
    this.clientPath = path.join(baseDir, isWindows ? 'hook-client.ps1' : 'hook-client.sh');

    /** @type {((paneId: string, event: string, data?: object) => void) | null} posé par le manager */
    this.onEvent = null;
    /** @type {((err: Error) => void) | null} posé par le manager */
    this.onError = null;

    this._server = null;
    this._sockets = new Set();
    this._rateWindowStart = 0;
    this._rateCount = 0;
  }

  /**
   * Prépare et ouvre le canal (dossier privé, script client, serveur).
   * Idempotent. Jeton et nom de pipe sont tirés une seule fois par lancement
   * de Terma : désactiver puis réactiver le Code Mode ne casse pas les shells
   * déjà ouverts.
   * @returns {boolean} false si le canal n'a pas pu être préparé
   */
  start() {
    if (this.running) return true;
    if (!this.token) {
      this.token = crypto.randomBytes(32).toString('hex');
      this.endpoint = isWindows
        ? `\\\\.\\pipe\\terma-code-mode-${crypto.randomBytes(8).toString('hex')}`
        : unixSocketPath(this.baseDir);
    }
    try {
      ensurePrivateDir(this.baseDir);
      const script = isWindows
        ? powershellClientScript(this.endpoint.replace(/^\\\\\.\\pipe\\/, ''))
        : posixClientScript(this.endpoint);
      writePrivateFile(this.clientPath, script);
      this.running = true;
      this._listen();
      return true;
    } catch (err) {
      console.error('[code-mode] préparation du canal impossible:', err);
      this.stop();
      this.onError?.(err);
      return false;
    }
  }

  /** Ferme le canal et supprime ses fichiers. Idempotent. */
  stop() {
    this.running = false;
    this._closeServer();
    removeQuietly(this.clientPath);
  }

  /* -------------------------------- serveur ------------------------------- */

  _listen() {
    if (!isWindows) removeStaleSocket(this.endpoint);
    const server = net.createServer((sock) => this._onConnection(sock));
    server.maxConnections = MAX_CONNECTIONS;
    server.on('error', (err) => {
      if (this._server !== server) return;
      console.error('[code-mode] canal local indisponible:', err);
      // canal fermé pour de bon : plus de variables pour les nouveaux shells
      this.stop();
      this.onError?.(err);
    });
    server.listen(this.endpoint, () => {
      // stop() appelé avant la fin de l'ouverture : on referme aussitôt
      if (this._server !== server) {
        server.close();
        return;
      }
      if (!isWindows) {
        try {
          fs.chmodSync(this.endpoint, 0o600); // en plus du dossier 0700
        } catch (err) {
          /* le dossier privé reste la vraie barrière */
        }
      }
      this.listening = true;
    });
    this._server = server;
  }

  _closeServer() {
    const server = this._server;
    this._server = null;
    this.listening = false;
    if (server) {
      try {
        server.close(); // sur macOS, supprime aussi le fichier du socket
      } catch (err) {
        /* déjà fermé */
      }
    }
    for (const sock of this._sockets) sock.destroy();
    this._sockets.clear();
    if (!isWindows && this.endpoint) {
      try {
        removeStaleSocket(this.endpoint);
      } catch (err) {
        /* pas un socket : on n'y touche pas */
      }
    }
  }

  /**
   * Une connexion = une ligne. Au-delà de MAX_LINE_BYTES sans retour à la
   * ligne, ou CONNECTION_TIMEOUT_MS après l'ouverture, la connexion est
   * coupée. Échéance absolue et non délai d'inactivité : un client qui
   * enverrait un octet à la fois ne peut pas garder la connexion ouverte.
   */
  _onConnection(sock) {
    if (!this.running) {
      sock.destroy();
      return;
    }
    this._sockets.add(sock);
    const deadline = setTimeout(() => sock.destroy(), CONNECTION_TIMEOUT_MS);
    deadline.unref?.();
    sock.on('close', () => {
      clearTimeout(deadline);
      this._sockets.delete(sock);
    });
    sock.on('error', () => {}); // 'close' suit toujours

    let buf = Buffer.alloc(0);
    let done = false;
    sock.on('data', (chunk) => {
      if (done) return; // tout ce qui suit la première ligne est ignoré
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        if (buf.length > MAX_LINE_BYTES) {
          done = true;
          sock.destroy();
        }
        return;
      }
      done = true;
      sock.end();
      if (nl > MAX_LINE_BYTES) return;
      let line = buf.subarray(0, nl).toString('latin1');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this._accept(line);
    });
  }

  /** Message conforme → transmis au manager ; tout le reste est ignoré. */
  _accept(line) {
    if (!this.running) return;
    const msg = parseLine(line, this.token);
    if (!msg || !this._rateOk()) return;
    try {
      this.onEvent?.(msg.paneId, msg.event, msg.data);
    } catch (err) {
      console.error('[code-mode] traitement d’un événement impossible:', err);
    }
  }

  _rateOk() {
    const now = Date.now();
    if (now - this._rateWindowStart >= RATE_WINDOW_MS) {
      this._rateWindowStart = now;
      this._rateCount = 0;
    }
    this._rateCount += 1;
    return this._rateCount <= RATE_MAX_EVENTS;
  }

  /**
   * Commande à déclarer dans un hook Claude Code pour signaler `event`.
   * @returns {string | null} null si `event` est inconnu ou le chemin inutilisable
   */
  hookCommand(event) {
    return HOOK_EVENTS.includes(event) ? this.scriptCommand(this.clientPath, event) : null;
  }

  /**
   * Commande, à déclarer dans les réglages Claude Code, qui lance un script
   * client généré par Terma. `arg` : mot simple, jamais échappé. Elle sort
   * toujours avec le code 0 et n'écrit rien, même si le script client a
   * disparu (Code Mode désactivé pendant que Claude tournait).
   *
   * Windows : la même chaîne doit marcher que Claude Code passe par Git Bash
   * ou par PowerShell. D'où : chemins en barres obliques, apostrophes
   * PowerShell dans des guillemets doubles, et aucun `$`, backtick ni
   * guillemet double dans les chemins (refusés plutôt que mal échappés).
   *
   * @returns {string | null} null si le chemin est inutilisable
   */
  scriptCommand(scriptPath, arg = '') {
    const suffix = arg ? ` ${arg}` : '';
    if (!isWindows) {
      if (/[\r\n]/.test(scriptPath)) return null;
      const q = shQuote(scriptPath);
      return `[ -f ${q} ] && /bin/sh ${q}${suffix} >/dev/null 2>&1; exit 0`;
    }
    const script = scriptPath.replace(/\\/g, '/');
    if (/[$`"\r\n]/.test(script)) return null;
    const ps = script.replace(/'/g, "''");
    return (
      `${windowsPowerShellPath()} -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command ` +
      `"try { if (Test-Path -LiteralPath '${ps}') { & '${ps}'${suffix} } } catch {}; exit 0"`
    );
  }
}

module.exports = {
  HookChannel,
  HOOK_EVENTS,
  QUOTA_EVENT,
  PROTOCOL,
  PANE_ID_RE,
  TOKEN_RE,
  parseLine,
  shQuote,
  ensurePrivateDir,
  writePrivateFile,
  removeQuietly,
};
