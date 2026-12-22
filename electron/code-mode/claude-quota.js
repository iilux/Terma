'use strict';

const path = require('path');
const {
  PROTOCOL,
  QUOTA_EVENT,
  shQuote,
  writePrivateFile,
  removeQuietly,
} = require('./hook-channel');
const { userHasStatusLine } = require('./claude-settings');

const isWindows = process.platform === 'win32';

/**
 * Code Mode : quota de l'abonnement Claude (fenêtres de 5 heures et de
 * 7 jours), affiché dans la barre de titre.
 *
 * Respecte le contrat du registre (voir ./index.js).
 *
 * Source : la `statusLine` officielle de Claude Code, qui reçoit en JSON les
 * champs `rate_limits.five_hour` et `rate_limits.seven_day`. Terma ne lit ni
 * le jeton ni les identifiants Claude et n'appelle aucune API.
 *
 * Ce JSON contient aussi des données privées (dossier, chemin de la
 * conversation…). Le script client n'en extrait que QUATRE NOMBRES, les
 * seules valeurs qui passent par le canal. Il n'écrit rien sur stdout ; Claude
 * réserve quand même une ligne, vide, à la barre d'état sous sa zone de saisie.
 *
 * Si l'utilisateur a déjà sa propre barre d'état, elle est respectée : la
 * fonctionnalité s'efface (statut `own-statusline`).
 */

/** Client macOS/Linux : sh + sed + nc, fournis avec le système. */
function posixQuotaScript(socketPath) {
  return [
    '#!/bin/sh',
    '# Généré par Terma (Code Mode) : ne pas éditer, supprimé quand le Code Mode',
    '# est désactivé. Barre d’état Claude Code d’un panneau Terma.',
    '#',
    '# - Claude transmet un JSON sur l’entrée standard. Seuls quatre nombres en',
    '#   sont extraits (pourcentage et date de remise à zéro des quotas 5 h et',
    '#   7 jours) ; tout le reste est ignoré, jamais stocké ni transmis.',
    '# - N’écrit rien et sort TOUJOURS avec le code 0.',
    'exec >/dev/null 2>&1',
    'export LC_ALL=C',
    'case "${TERMA_PANE_ID:-}" in \'\'|*[!A-Za-z0-9-]*) exit 0 ;; esac',
    'case "${TERMA_CODE_MODE_TOKEN:-}" in \'\'|*[!0-9a-f]*) exit 0 ;; esac',
    `sock=${shQuote(socketPath)}`,
    '[ -S "$sock" ] || exit 0',
    '[ -x /usr/bin/nc ] || exit 0',
    '# Dans une chaîne JSON les guillemets sont échappés : un nom de dossier ne',
    '# peut donc pas imiter la clé "rate_limits":{',
    `limits=$(/usr/bin/tr -d ' \\t\\r\\n' | /usr/bin/sed -n 's/.*"rate_limits":{//p')`,
    '[ -n "$limits" ] || exit 0',
    '# $1 = fenêtre, $2 = champ, $3 = motif du nombre ; « - » si absent',
    'field() {',
    `  v=$(printf '%s\\n' "$limits" | /usr/bin/sed -n "s/.*\\"$1\\":{\\([^{}]*\\)}.*/,\\1/p" | /usr/bin/sed -n "s/.*,\\"$2\\":\\($3\\).*/\\1/p")`,
    `  printf '%s' "\${v:--}"`,
    '}',
    `pct='[0-9]\\{1,3\\}\\(\\.[0-9]\\{1,2\\}\\)\\{0,1\\}'`,
    `epoch='[0-9]\\{10\\}'`,
    'h=$(field five_hour used_percentage "$pct")',
    'hr=$(field five_hour resets_at "$epoch")',
    'd=$(field seven_day used_percentage "$pct")',
    'dr=$(field seven_day resets_at "$epoch")',
    '[ "$h$d" = "--" ] && exit 0',
    `printf '${PROTOCOL} %s %s ${QUOTA_EVENT} %s %s %s %s\\n' "$TERMA_CODE_MODE_TOKEN" "$TERMA_PANE_ID" "$h" "$hr" "$d" "$dr" | /usr/bin/nc -U -w 2 "$sock"`,
    'exit 0',
    '',
  ].join('\n');
}

/** Client Windows : PowerShell 5.1, named pipe. */
function powershellQuotaScript(pipeName) {
  return [
    '# Généré par Terma (Code Mode) : ne pas éditer, supprimé quand le Code Mode',
    '# est désactivé. Barre d’état Claude Code d’un panneau Terma.',
    '#',
    '# - Claude transmet un JSON sur l’entrée standard. Seuls quatre nombres en',
    '#   sont extraits (pourcentage et date de remise à zéro des quotas 5 h et',
    '#   7 jours) ; tout le reste est ignoré, jamais stocké ni transmis.',
    '# - N’écrit rien et sort TOUJOURS avec le code 0.',
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'try {',
    '  $pane = [string]$env:TERMA_PANE_ID',
    '  $token = [string]$env:TERMA_CODE_MODE_TOKEN',
    "  if ($pane -cnotmatch '^[A-Za-z0-9-]{1,64}$') { exit 0 }",
    "  if ($token -cnotmatch '^[0-9a-f]{64}$') { exit 0 }",
    '  $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)',
    '  $limits = ($reader.ReadToEnd() | ConvertFrom-Json).rate_limits',
    '  if (-not $limits) { exit 0 }',
    '  $inv = [System.Globalization.CultureInfo]::InvariantCulture',
    '  function Format-Window($w) {',
    "    if (-not $w -or $null -eq $w.used_percentage) { return '- -' }",
    "    $used = ([double]$w.used_percentage).ToString('0.##', $inv)",
    "    $reset = '-'",
    "    if ($w.resets_at) { $reset = ([double]$w.resets_at).ToString('0', $inv) }",
    '    return "$used $reset"',
    '  }',
    '  $h = Format-Window $limits.five_hour',
    '  $d = Format-Window $limits.seven_day',
    "  if ($h -eq '- -' -and $d -eq '- -') { exit 0 }",
    `  $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${pipeName}', [System.IO.Pipes.PipeDirection]::Out)`,
    '  try {',
    '    $pipe.Connect(2000)',
    `    $bytes = [System.Text.Encoding]::ASCII.GetBytes("${PROTOCOL} $token $pane ${QUOTA_EVENT} $h $d\`n")`,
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

class ClaudeQuotaFeature {
  constructor() {
    this.id = 'claude-quota';
    this.name = 'Claude Code : quota de l’abonnement';
    // ⚠ doit refléter CODE_MODE_FEATURES (src/codeMode.js)
    this.defaults = Object.freeze({ bars: true });
    this.hookEvents = Object.freeze([QUOTA_EVENT]);
    this.enabled = false;
    this.status = 'off';
    this.onStatus = null; // posé par le manager

    this._ctx = null;
    this._scriptPath = null;
    // { fiveHour, sevenDay, receivedAt } ; chaque fenêtre vaut null ou
    // { used: 0-100, resetsAt: ms | null }
    this._quota = null;
  }

  shouldRun(config) {
    return config.bars;
  }

  activate(config, ctx) {
    if (this.enabled) return;
    this.enabled = true;
    this._ctx = ctx;
    this._refresh();
    ctx.log(`claude-quota activé (${this.status})`);
  }

  deactivate() {
    if (!this.enabled) return;
    this.enabled = false;
    this._uninstall();
    this._quota = null;
    this._setStatus('off');
    this._push();
    this._ctx.log('claude-quota désactivé');
    this._ctx = null;
  }

  /** Aussi appelé quand une fenêtre recréée repousse ses réglages. */
  setConfig() {
    this._refresh();
  }

  /** Nouveau shell : la barre d'état de l'utilisateur a pu changer depuis. */
  getPtyEnv() {
    if (userHasStatusLine() !== (this.status === 'own-statusline')) this._refresh();
    return {};
  }

  /** Quota déjà validé par le canal. La dernière valeur reçue fait foi. */
  onHookEvent(_paneId, _event, data) {
    if (!data) return;
    const prev = this._quota;
    this._quota = {
      // Claude omet une fenêtre dont l'heure de remise à zéro est passée
      fiveHour: data.fiveHour || prev?.fiveHour || null,
      sevenDay: data.sevenDay || prev?.sevenDay || null,
      receivedAt: Date.now(),
    };
    this._push();
  }

  onChannelError() {
    this._setStatus('channel-error');
    this._push();
  }

  /* ----------------------------- installation ----------------------------- */

  _refresh() {
    const status = this._install();
    if (status !== 'ready') this._uninstall();
    this._setStatus(status);
    this._push();
  }

  /** @returns {'ready' | 'own-statusline' | 'unsupported-path' | 'channel-error' | 'error'} */
  _install() {
    const { channel, baseDir, claudeSettings } = this._ctx;
    if (!channel.running) return 'channel-error';
    if (userHasStatusLine()) return 'own-statusline';
    const script = path.join(baseDir, isWindows ? 'quota-client.ps1' : 'quota-client.sh');
    const command = channel.scriptCommand(script);
    if (!command) return 'unsupported-path';
    try {
      writePrivateFile(
        script,
        isWindows
          ? powershellQuotaScript(channel.endpoint.replace(/^\\\\\.\\pipe\\/, ''))
          : posixQuotaScript(channel.endpoint)
      );
      this._scriptPath = script;
      claudeSettings.set(this.id, { statusLine: { type: 'command', command } });
      return 'ready';
    } catch (err) {
      console.error('[code-mode] préparation du quota Claude impossible:', err);
      return 'error';
    }
  }

  _uninstall() {
    this._ctx.claudeSettings.remove(this.id);
    if (this._scriptPath) removeQuietly(this._scriptPath);
    this._scriptPath = null;
  }

  /* --------------------------------- état --------------------------------- */

  /** `available` : false = le renderer n'affiche pas les barres. */
  _push() {
    this._ctx.send('codeMode:quota', {
      id: this.id,
      available: this.status === 'ready',
      quota: this._quota,
    });
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }
}

module.exports = { ClaudeQuotaFeature, posixQuotaScript, powershellQuotaScript };
