'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const pty = require('node-pty');

const isWindows = process.platform === 'win32';

const ESC = String.fromCharCode(27); // ESC \x1b
const BEL = String.fromCharCode(7);  // BEL \x07

/*
 * Code Mode (opt-in) : wrapper `claude` qui ajoute les hooks générés par
 * Terma via `--settings`, sans toucher aux réglages Claude de l'utilisateur
 * (Claude cumule les hooks de toutes les sources). Ces blocs sont présents
 * dans les intégrations mais INERTES tant que TERMA_CLAUDE_SETTINGS,
 * TERMA_CLAUDE_REOPEN et TERMA_CLAUDE_PROJECTS sont absents, c'est-à-dire tant que le Code Mode est
 * éteint : aucune fonction n'est alors définie. Ils ne remplacent jamais un
 * alias ou une fonction `claude` de l'utilisateur, et s'effacent devant un
 * `--settings` explicite ou un fichier de hooks disparu (Code Mode désactivé
 * depuis).
 *
 * Avec TERMA_CLAUDE_REOPEN, le wrapper émet aussi une séquence OSC privée
 * (7717, lue par TerminalView.jsx) : « Claude est lancé dans ce panneau ».
 *
 * Avec TERMA_CLAUDE_PROJECTS (dossier écrit par code-mode/claude-projects.js),
 * il cherche le dossier courant dans `index` (« <id> <dossier> » par ligne, le
 * plus précis gagne). Dans un projet, Claude reçoit les outils de mémoire de
 * Terma à la place de sa mémoire automatique. `--opt=valeur` et non
 * `--opt valeur` : ces options acceptent plusieurs valeurs et avaleraient le
 * prompt passé en argument.
 */
const POWERSHELL_CLAUDE_WRAPPER = [
  '  # Code Mode (opt-in) : wrapper `claude` (voir pty-manager.js de Terma).',
  '  if (($env:TERMA_CLAUDE_SETTINGS -or $env:TERMA_CLAUDE_REOPEN -or $env:TERMA_CLAUDE_PROJECTS) -and -not (Test-Path Alias:claude) -and -not (Test-Path Function:claude)) {',
  '    function global:claude {',
  '      $real = Get-Command -Name claude -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1',
  '      if (-not $real) {',
  '        Write-Error "claude : commande introuvable dans le PATH"',
  '        return',
  '      }',
  '      if ($env:TERMA_CLAUDE_REOPEN) { [Console]::Write("$([char]27)]7717;claude$([char]27)\\") }',
  '      $extra = @()',
  "      $own = @($args | Where-Object { \"$_\" -eq '--settings' -or \"$_\" -like '--settings=*' }).Count -gt 0",
  '      $file = $env:TERMA_CLAUDE_SETTINGS',
  "      if (-not $own -and $file -and (Test-Path -LiteralPath $file)) { $extra += @('--settings', $file) }",
  '      $mcp = $null',
  "      if ($env:TERMA_CLAUDE_PROJECTS) { $index = Join-Path $env:TERMA_CLAUDE_PROJECTS 'index' } else { $index = $null }",
  '      if ($index -and (Test-Path -LiteralPath $index)) {',
  "        $here = (Get-Location).ProviderPath.TrimEnd('\\') + '\\'",
  '        $best = 0',
  '        foreach ($line in [System.IO.File]::ReadAllLines($index)) {',
  "          $id, $root = $line -split ' ', 2",
  "          if ($root -and $root.Length -gt $best -and $here.StartsWith($root.TrimEnd('\\') + '\\', [System.StringComparison]::OrdinalIgnoreCase)) {",
  '            $best = $root.Length',
  '            $mcp = Join-Path $env:TERMA_CLAUDE_PROJECTS "$id.mcp.json"',
  '          }',
  '        }',
  '      }',
  '      if ($mcp -and (Test-Path -LiteralPath $mcp)) {',
  '        $extra += @("--mcp-config=$mcp", "--allowedTools=mcp__terma")',
  '        $before = $env:CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  "        $env:CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'",
  '        try { & $real.Source @extra @args } finally { $env:CLAUDE_CODE_DISABLE_AUTO_MEMORY = $before }',
  '      } else {',
  '        & $real.Source @extra @args',
  '      }',
  '    }',
  '  }',
];

// zsh et bash (y compris le bash 3.2 de macOS) : même syntaxe.
const POSIX_CLAUDE_WRAPPER = [
  '',
  '# Code Mode (opt-in) : wrapper `claude` (voir pty-manager.js de Terma).',
  'if [ -n "${TERMA_CLAUDE_SETTINGS:-}${TERMA_CLAUDE_REOPEN:-}${TERMA_CLAUDE_PROJECTS:-}" ] && ! alias claude >/dev/null 2>&1 && ! typeset -f claude >/dev/null 2>&1; then',
  '  function claude {',
  '    local _terma_arg _terma_own="" _terma_line _terma_root _terma_best="" _terma_mcp="" _terma_here',
  '    if [ -n "${TERMA_CLAUDE_REOPEN:-}" ] && [ -t 1 ]; then',
  "      printf '\\033]7717;claude\\033\\\\'",
  '    fi',
  '    for _terma_arg in "$@"; do',
  '      case "$_terma_arg" in',
  '        --settings|--settings=*) _terma_own=1 ;;',
  '      esac',
  '    done',
  '    if [ -z "$_terma_own" ] && [ -f "${TERMA_CLAUDE_SETTINGS:-}" ]; then',
  '      set -- --settings "$TERMA_CLAUDE_SETTINGS" "$@"',
  '    fi',
  '    if [ -f "${TERMA_CLAUDE_PROJECTS:-}/index" ]; then',
  '      _terma_here="$(pwd -P)/"',
  '      while IFS= read -r _terma_line; do',
  '        _terma_root="${_terma_line#* }"',
  '        case "$_terma_here" in',
  '          "$_terma_root"/*)',
  '            if [ "${#_terma_root}" -gt "${#_terma_best}" ]; then',
  '              _terma_best="$_terma_root"',
  '              _terma_mcp="$TERMA_CLAUDE_PROJECTS/${_terma_line%% *}.mcp.json"',
  '            fi ;;',
  '        esac',
  '      done < "$TERMA_CLAUDE_PROJECTS/index"',
  '    fi',
  '    if [ -n "$_terma_mcp" ] && [ -f "$_terma_mcp" ]; then',
  '      CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 command claude "--mcp-config=$_terma_mcp" --allowedTools=mcp__terma "$@"',
  '    else',
  '      command claude "$@"',
  '    fi',
  '  }',
  'fi',
  '',
].join('\n');

/**
 * Intégration shell PowerShell : on injecte une fonction `prompt` qui émet une
 * séquence OSC 7 (file://<cwd>) à chaque affichage du prompt. C'est ainsi que
 * l'on connaît le répertoire courant pour la persistance (Phase 3), sans modifier
 * l'apparence du prompt de l'utilisateur (on préserve son prompt d'origine).
 */
const POWERSHELL_INTEGRATION = [
  'if (-not $global:__termaIntegrated) {',
  '  $global:__termaIntegrated = $true',
  '  $global:__termaOrigPrompt = $function:prompt',
  '  function global:prompt {',
  '    $loc = (Get-Location).ProviderPath',
  '    if ($loc) {',
  '      $uri = ($loc -replace "\\\\", "/")',
  '      [Console]::Write("$([char]27)]7;file:///$uri$([char]27)\\")',
  '    }',
  '    if ($global:__termaOrigPrompt) { & $global:__termaOrigPrompt } else { "PS $((Get-Location).Path)> " }',
  '  }',
  ...POWERSHELL_CLAUDE_WRAPPER,
  '}',
].join('\n');

/**
 * Intégration shell POSIX (macOS/Linux) : même principe que PowerShell — un
 * hook de prompt émet OSC 7 à chaque affichage du prompt. AUCUN fichier de
 * l'utilisateur n'est modifié : tout vit dans userData/shell-integration.
 *
 * zsh : on ne peut pas passer un rc en argument, mais zsh lit ses fichiers de
 * démarrage dans $ZDOTDIR. On pointe donc ZDOTDIR vers un dossier de « shims »
 * (.zshenv/.zprofile/.zshrc) qui sourcent chacun le fichier homonyme de
 * l'utilisateur (via _TERMA_USER_ZDOTDIR) puis, dans .zshrc, ajoutent le hook
 * precmd et RESTAURENT le ZDOTDIR d'origine — .zlogin et tout shell zsh
 * imbriqué relisent ensuite la config utilisateur normale. C'est l'approche
 * de VS Code et kitty.
 */
const ZSH_SHIM_SOURCE_USER = (file) =>
  [
    '# Généré par Terma (intégration shell) — ne pas éditer.',
    '_terma_zdotdir="$ZDOTDIR"',
    `if [[ -f "$_TERMA_USER_ZDOTDIR/${file}" ]]; then`,
    '  ZDOTDIR="$_TERMA_USER_ZDOTDIR"',
    `  . "$_TERMA_USER_ZDOTDIR/${file}"`,
    // l'utilisateur peut déplacer sa config en changeant ZDOTDIR (ex: .zshenv)
    '  _TERMA_USER_ZDOTDIR="$ZDOTDIR"',
    '  ZDOTDIR="$_terma_zdotdir"',
    'fi',
  ].join('\n') + '\n';

const ZSH_SHIM_ZSHRC_HOOK = [
  '',
  '# Hook de prompt : signale le répertoire courant à Terma via OSC 7.',
  'autoload -Uz add-zsh-hook',
  '__terma_report_cwd() { printf \'\\033]7;file://%s%s\\033\\\\\' "${HOST:-}" "$PWD" }',
  'add-zsh-hook precmd __terma_report_cwd',
  '__terma_report_cwd',
  '',
  '# /etc/zshrc (macOS) fixe HISTFILE d’après ZDOTDIR avant nos shims : si',
  '# l’utilisateur ne l’a pas redéfini, on le ramène vers SON historique.',
  'if [[ "$HISTFILE" == "$_terma_zdotdir/.zsh_history" ]]; then',
  '  HISTFILE="${_TERMA_USER_ZDOTDIR:-$HOME}/.zsh_history"',
  'fi',
  // après le .zshrc de l'utilisateur : ses alias/fonctions `claude` sont connus
  POSIX_CLAUDE_WRAPPER,
  '# Fin du démarrage piloté par Terma : on rend son ZDOTDIR à l’utilisateur.',
  'if [[ -n "$_TERMA_USER_ZDOTDIR" && "$_TERMA_USER_ZDOTDIR" != "$HOME" ]]; then',
  '  ZDOTDIR="$_TERMA_USER_ZDOTDIR"',
  'else',
  '  unset ZDOTDIR',
  'fi',
  'unset _terma_zdotdir _TERMA_USER_ZDOTDIR',
  '',
].join('\n');

// bash : --rcfile remplace ~/.bashrc, donc notre fichier rejoue d'abord la
// chaîne de démarrage login classique (profile) puis ajoute le hook de prompt.
const BASH_INTEGRATION = [
  '# Généré par Terma (intégration shell) — ne pas éditer.',
  '[ -f /etc/profile ] && . /etc/profile',
  'for _terma_f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do',
  '  if [ -f "$_terma_f" ]; then . "$_terma_f"; break; fi',
  'done',
  'unset _terma_f',
  '',
  '# Hook de prompt : signale le répertoire courant à Terma via OSC 7.',
  '__terma_report_cwd() { printf \'\\033]7;file://%s%s\\033\\\\\' "${HOSTNAME:-}" "$PWD"; }',
  'PROMPT_COMMAND="__terma_report_cwd${PROMPT_COMMAND:+; $PROMPT_COMMAND}"',
  '__terma_report_cwd',
  POSIX_CLAUDE_WRAPPER,
].join('\n');

/** Détecte le shell par défaut de l'OS (PowerShell sur Windows, sinon $SHELL). */
function detectDefaultShell() {
  if (isWindows) {
    const pwsh = process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe')
      : null;
    const winPwsh = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    if (pwsh && fs.existsSync(pwsh)) return pwsh;
    if (fs.existsSync(winPwsh)) return winPwsh;
    return process.env.COMSPEC || 'cmd.exe';
  }
  return process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
}

/**
 * Construit les arguments de lancement selon le shell.
 * @param {string} shellPath
 * @param {{ powershell: string|null, bashRc: string|null }} integration
 */
function buildArgs(shellPath, integration) {
  const base = path.basename(shellPath).toLowerCase();
  if (base === 'powershell.exe' || base === 'pwsh.exe' || base === 'pwsh') {
    const args = ['-NoLogo'];
    if (integration.powershell) {
      // -NoExit garde la session interactive après l'exécution du script d'intégration
      args.push('-NoExit', '-File', integration.powershell);
    }
    return args;
  }
  if (isWindows) return []; // cmd.exe et autres shells Windows
  if (base === 'bash' && integration.bashRc) {
    // pas de -l : le rcfile rejoue lui-même la chaîne login (voir BASH_INTEGRATION)
    return ['--rcfile', integration.bashRc];
  }
  // Shell login : une app GUI (macOS surtout) hérite d'un PATH minimal — le
  // login shell recharge le vrai environnement (Homebrew, nvm…). zsh reçoit
  // son intégration via ZDOTDIR (env), posé dans create().
  return ['-l'];
}

class PtyManager {
  /**
   * @param {() => Electron.BrowserWindow | null} getWindow accès paresseux à la fenêtre
   * @param {string} integrationDir dossier où écrire le script d'intégration shell
   */
  constructor(getWindow, integrationDir) {
    this.getWindow = getWindow;
    this.ptys = new Map(); // id -> { pty, cwd, carry }
    this.integrationScriptPath = null; // PowerShell (.ps1)
    this.bashRcPath = null; // bash (--rcfile)
    this.zshDotDir = null; // zsh (ZDOTDIR de shims)
    this._envProvider = null; // (paneId) => { TERMA_*: string } — Code Mode
    this._activity = null; // { onPrompt(id), onClosed(id) } — Code Mode
    this._writeIntegrationScripts(integrationDir);
  }

  /**
   * Code Mode : être prévenu quand le shell d'un panneau réaffiche son prompt
   * (séquence OSC 7, même si le dossier n'a pas changé) et quand un pty se
   * termine ou est tué.
   * @param {{ onPrompt?: (id: string) => void, onClosed?: (id: string) => void }} listener
   */
  setActivityListener(listener) {
    this._activity = listener && typeof listener === 'object' ? listener : null;
  }

  _emitActivity(kind, id) {
    const fn = this._activity?.[kind];
    if (typeof fn !== 'function') return;
    try {
      fn(id);
    } catch (err) {
      console.error('[pty] écouteur Code Mode:', err);
    }
  }

  /**
   * Variables TERMA_* à ajouter aux nouveaux ptys (Code Mode). Le fournisseur
   * renvoie {} tant que le Code Mode est éteint.
   * @param {(paneId: string) => Record<string, string>} provider
   */
  setEnvProvider(provider) {
    this._envProvider = typeof provider === 'function' ? provider : null;
  }

  /** Variables du fournisseur, revalidées : TERMA_* et chaînes sans NUL uniquement. */
  _extraEnv(id) {
    if (!this._envProvider) return {};
    let extra;
    try {
      extra = this._envProvider(id) || {};
    } catch (err) {
      console.error('[pty] variables Code Mode indisponibles:', err);
      return {};
    }
    const out = {};
    for (const [key, value] of Object.entries(extra)) {
      if (/^TERMA_[A-Z0-9_]+$/.test(key) && typeof value === 'string' && !value.includes('\0')) {
        out[key] = value;
      }
    }
    return out;
  }

  _writeIntegrationScripts(dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const p = path.join(dir, 'powershell-integration.ps1');
      fs.writeFileSync(p, POWERSHELL_INTEGRATION, 'utf8');
      this.integrationScriptPath = p;
    } catch (err) {
      console.error("[pty] impossible d'écrire le script d'intégration:", err);
      this.integrationScriptPath = null;
    }

    if (isWindows) return;

    // Shims POSIX — uniquement dans userData, jamais dans le HOME de l'utilisateur.
    try {
      const bashRc = path.join(dir, 'bash-integration.bash');
      fs.writeFileSync(bashRc, BASH_INTEGRATION, 'utf8');
      this.bashRcPath = bashRc;
    } catch (err) {
      console.error("[pty] intégration bash impossible:", err);
      this.bashRcPath = null;
    }
    try {
      const zshDir = path.join(dir, 'zsh');
      fs.mkdirSync(zshDir, { recursive: true });
      fs.writeFileSync(path.join(zshDir, '.zshenv'), ZSH_SHIM_SOURCE_USER('.zshenv'), 'utf8');
      fs.writeFileSync(path.join(zshDir, '.zprofile'), ZSH_SHIM_SOURCE_USER('.zprofile'), 'utf8');
      fs.writeFileSync(
        path.join(zshDir, '.zshrc'),
        ZSH_SHIM_SOURCE_USER('.zshrc') + ZSH_SHIM_ZSHRC_HOOK,
        'utf8'
      );
      this.zshDotDir = zshDir;
    } catch (err) {
      console.error("[pty] intégration zsh impossible:", err);
      this.zshDotDir = null;
    }
  }

  defaultShellInfo() {
    const shellPath = detectDefaultShell();
    return { path: shellPath, name: path.basename(shellPath) };
  }

  /**
   * Crée une session pty.
   * `inheritCursor` : ConPTY démarre à la position actuelle du curseur au lieu
   * de repeindre l'écran depuis le haut — indispensable quand le renderer vient
   * de réinjecter un scrollback restauré (sinon le clear initial l'efface).
   * @param {{id:string, cwd?:string, shell?:string, cols?:number, rows?:number, inheritCursor?:boolean}} opts
   */
  create(opts = {}) {
    const id = opts.id;
    if (!id) throw new Error('pty.create: id requis');
    if (this.ptys.has(id)) return { id }; // déjà créé

    const shellPath = opts.shell || detectDefaultShell();
    const base = path.basename(shellPath).toLowerCase();
    const args = buildArgs(shellPath, {
      powershell: this.integrationScriptPath,
      bashRc: this.bashRcPath,
    });

    const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();

    const env = { ...process.env, TERM: 'xterm-256color' };
    // Terma lancé depuis un terminal Terma (ex. `npm run dev`) : ne jamais
    // propager les variables Code Mode du Terma parent (autre panneau, autre
    // jeton, et injectées même Code Mode éteint).
    for (const key of Object.keys(env)) {
      // (insensible à la casse : les noms de variables le sont sous Windows)
      if (/^TERMA_/i.test(key)) delete env[key];
    }
    Object.assign(env, this._extraEnv(id));
    if (!isWindows) {
      // Une app GUI n'hérite pas toujours d'une locale : sans LANG, vim/less &
      // co retombent en ASCII. On ne touche pas à une valeur existante.
      if (!env.LANG) env.LANG = 'en_US.UTF-8';
      // Intégration zsh : les shims (voir plus haut) sourcent la config de
      // l'utilisateur depuis _TERMA_USER_ZDOTDIR puis restaurent son ZDOTDIR.
      if (base === 'zsh' && this.zshDotDir) {
        env._TERMA_USER_ZDOTDIR = process.env.ZDOTDIR || os.homedir();
        env.ZDOTDIR = this.zshDotDir;
      }
    }

    const child = pty.spawn(shellPath, args, {
      name: 'xterm-256color',
      cols: opts.cols || 80,
      rows: opts.rows || 24,
      cwd,
      env,
      useConpty: isWindows, // ConPTY = rendu ANSI correct sur Windows 10+
      conptyInheritCursor: isWindows && !!opts.inheritCursor,
    });

    const entry = { pty: child, cwd, carry: '' };
    this.ptys.set(id, entry);

    child.onData((data) => {
      this._scanCwd(id, data);
      const win = this.getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('pty:data', { id, data });
      }
    });

    child.onExit(({ exitCode, signal }) => {
      this.ptys.delete(id);
      this._emitActivity('onClosed', id);
      const win = this.getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('pty:exit', { id, exitCode, signal });
      }
    });

    return { id, shell: shellPath, cwd };
  }

  write(id, data) {
    const entry = this.ptys.get(id);
    if (entry) entry.pty.write(data);
  }

  resize(id, cols, rows) {
    const entry = this.ptys.get(id);
    if (entry && cols > 0 && rows > 0) {
      try {
        entry.pty.resize(cols, rows);
      } catch (err) {
        // resize peut échouer si le process vient de mourir — ignorable
      }
    }
  }

  kill(id) {
    const entry = this.ptys.get(id);
    if (entry) {
      try {
        entry.pty.kill();
      } catch (err) {
        /* ignore */
      }
      this.ptys.delete(id);
      this._emitActivity('onClosed', id);
    }
  }

  /** Ce panneau a-t-il un pty vivant ? (Code Mode : filtre des événements reçus) */
  has(id) {
    return typeof id === 'string' && this.ptys.has(id);
  }

  killAll() {
    for (const id of Array.from(this.ptys.keys())) this.kill(id);
  }

  /**
   * Cherche une séquence OSC 7 (file://...) dans le flux pour mettre à jour le cwd.
   * On garde un petit reliquat (`carry`) au cas où la séquence est coupée entre 2 chunks.
   */
  _scanCwd(id, data) {
    const entry = this.ptys.get(id);
    if (!entry) return;

    const buf = entry.carry + data;
    // OSC 7 : ESC ] 7 ; file://<host>/<path> ST   (ST = BEL ou ESC \)
    const re = new RegExp(
      ESC + '\\]7;file://([^' + ESC + BEL + ']*)(?:' + BEL + '|' + ESC + '\\\\)',
      'g'
    );
    let match;
    let lastCwd = null;
    let lastEnd = 0;
    let sawPrompt = false;
    while ((match = re.exec(buf)) !== null) {
      lastCwd = this._parseFileUri(match[1]);
      lastEnd = re.lastIndex;
      sawPrompt = true;
    }
    // conserver la fin du buffer (séquence potentiellement incomplète), mais
    // jamais une séquence déjà lue : elle serait recomptée au bloc suivant
    const rest = buf.slice(lastEnd);
    entry.carry = rest.length > 256 ? rest.slice(-256) : rest;

    // le hook de prompt émet OSC 7 à chaque affichage : le programme lancé
    // depuis ce shell (Claude, par exemple) s'est terminé
    if (sawPrompt) this._emitActivity('onPrompt', id);

    if (lastCwd && lastCwd !== entry.cwd) {
      entry.cwd = lastCwd;
      const win = this.getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('pty:cwd', { id, cwd: lastCwd });
      }
    }
  }

  _parseFileUri(raw) {
    try {
      // raw = "<host>/C:/Users/..." (host vide pour file:///)
      let p = raw.replace(/^[^/]*/, ''); // retire l'éventuel host
      p = decodeURIComponent(p);
      if (isWindows) {
        p = p.replace(/^\//, '').replace(/\//g, '\\'); // /C:/x -> C:\x
      }
      return p || null;
    } catch (err) {
      return null;
    }
  }
}

module.exports = { PtyManager, detectDefaultShell };
