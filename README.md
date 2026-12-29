<div align="center">

<img src="build/icon.svg" width="72" alt="" />

# Terma

**A modern desktop terminal emulator for Windows and macOS.**

Built with Electron · React · Vite · xterm.js · node-pty

</div>

---

Terma is a minimal, customizable terminal emulator: tabs, split panes, declarative themes, blurred background image, persistent sessions. Fully custom-drawn UI (title bar included), WebGL-accelerated rendering.

## Features

- **Tabs** — open, rename, duplicate, reorder, keyboard navigation.
- **Split panes** — horizontal or vertical splits, resizable binary tree, each pane runs its own shell.
- **Themes** — 6 built-in themes (Terma, Clair, Nord, Dracula, Gruvbox Dark, Solarized Dark), built-in editor, import/export as `.termatheme`. The UI re-tints itself based on the active theme's accent color; the monochrome logo follows the theme's text color.
- **Custom background** — optional image with adjustable blur (0–24 px) and terminal transparency.
- **Persistent sessions** — a start page offers to resume the previous session (tabs, splits, folders) or reopen a recent folder; startup can also restore directly or open a blank terminal. Per-tab export/import as `.termasession`.
- **Search** in the scrollback buffer (`Ctrl+Shift+F`), clickable links, copy/paste.
- **WebGL rendering** via xterm.js for smooth scrolling.
- **Integrations (opt-in)** — optional modules, all disabled by default. First one: Discord Rich Presence (see below).
- **Code Mode (opt-in)** — optional features for AI coding agents, off by default. Know when Claude Code has finished or is waiting for you, with a tab indicator and a native notification, keep an eye on your Claude subscription quota, get Claude reopened when you restore a session, organise your work in projects where Claude keeps its own memory (shown as a map of linked notes), and drop images into the conversation (see below).
- **Update check** — once a day at most, Terma reads the latest published version from its own `main` branch and offers a download link. It never downloads or installs anything by itself, and the check can be turned off in Settings.

## Integrations

Integrations live in `electron/integrations/`, one self-contained module per file, registered in `electron/integrations/index.js`. They are **always opt-in**: nothing runs until the user enables it in Settings → Intégrations.

### Discord Rich Presence

Shows "playing Terma" on your Discord profile, optionally with the active tab name (separate toggle, off by default since tab names can reveal project/host names). Implemented as a dependency-free local IPC client (`electron/integrations/discord-rpc.js`) — no data leaves your machine except what Discord itself publishes on your profile.

To make it work on your build:

1. Create an application on the [Discord Developer Portal](https://discord.com/developers/applications) named `Terma`.
2. Copy its **Application ID** into `DISCORD_APP_ID` in `electron/integrations/discord-rpc.js` (this ID is public by design, safe to commit).
3. Optional: upload an art asset named `terma` (Rich Presence → Art Assets) to display the logo.

## Code Mode

Code Mode groups optional features for working with AI coding agents. Each feature is one self-contained module in `electron/code-mode/`, registered in `electron/code-mode/index.js`, plus one entry in `src/codeMode.js` that drives the settings UI. It is **off by default**: until you enable it in Settings → Code Mode, nothing runs, no local channel is opened and nothing is added to your shells.

### Claude Code: finished / waiting for you

- **Indicator**: a dot on the tab, and in the pane's corner when the tab is split. A filled dot means Claude has finished, a pulsing halo means it is waiting for you (permission or question), a small ring means it is working. It clears as soon as you come back to the pane.
- **Native notification**: "Claude a terminé" or "Claude attend ta réponse", with the tab name and folder (this can be hidden). Sent only while Terma is in the background unless you ask otherwise, and at most one per pane until you come back to it. Simultaneous events are grouped. Clicking it brings Terma back on that tab and pane. Optional sound; Dock badge on macOS, taskbar flash on Windows.

How it works (your own configuration files are never modified):

1. Terma writes `claude-hooks.json` in `<data>/code-mode/` (`<data>` is Terma's user data folder: `%APPDATA%\terma` on Windows, `~/Library/Application Support/terma` on macOS) with Claude Code hooks for `Stop`, `Notification` (permission and input dialogs only), `PreToolUse` (`AskUserQuestion` only) and `UserPromptSubmit`. They run asynchronously, always exit 0 and print nothing, so they can never block a prompt or a tool.
2. Shells opened by Terma (zsh, bash, PowerShell) get a `claude` wrapper function that adds `--settings <that file>`; Claude Code merges it with your own settings. The wrapper steps aside if you already have a `claude` alias or function, or pass `--settings` yourself.
3. Each new shell gets `TERMA_PANE_ID`, `TERMA_CODE_MODE_TOKEN` and `TERMA_CLAUDE_SETTINGS`.
4. A hook sends a single line over a strictly local channel: protocol version, a random per-launch token, the pane id, and the event (`stop`, `notification` or `prompt`). **No prompt or response content is ever sent.**
   - macOS: Unix socket (mode 0600, in a 0700 folder), client `/bin/sh` + `nc`.
   - Windows: named pipe with a random name per launch, client Windows PowerShell.
   - No TCP port is opened, and the client has a hard 2 s timeout.
5. Terma checks the token in constant time and accepts only those three events (plus `quota`, see below), for panes it owns. Message size and rate are capped, and nothing received is ever executed.

### Claude quota

Two small bars next to the Settings button show how much of your Claude subscription is used: the 5-hour window on top, the weekly one below. They are green, orange from 80% and red from 95%. Hover them for the exact percentages, the reset times and the age of the data. They can be turned off in Settings → Code Mode.

- The numbers come from Claude Code itself: Terma adds a [`statusLine`](https://code.claude.com/docs/en/statusline) command to the same `claude-hooks.json`, and Claude Code passes it the `rate_limits` fields. Terma never reads your Claude credentials and calls no API.
- That input also contains private data (folder, transcript path…). The generated script (`quota-client.sh` / `quota-client.ps1`) extracts **four numbers only**, the percentage and reset time of each window, and sends them over the same local channel (`quota` event). It prints nothing, but Claude Code still reserves one empty line for the status line below its input box while the bars are on.
- If your user settings (`~/.claude/settings.json`) already define a `statusLine`, Terma leaves it alone and hides the bars; Settings says so. This is checked again each time a shell opens.

### Reopening Claude

If Claude Code was open in a pane when Terma was closed, restoring the session (automatically or from the start page) runs `claude` again in that pane, in the same folder. It can be turned off in Settings → Code Mode.

- It is a **new conversation**, started without the flags you may have used (`--model`, `--dangerously-skip-permissions`…). Use `/resume` in Claude to get a previous conversation back.
- The `claude` wrapper prints a private escape sequence (OSC 7717) when it starts, and the shell prompt coming back means Claude was closed. Terma saves one boolean per pane in `session.json`: nothing is read from Claude's output or from your command history.
- `claude` is typed once, at the first prompt, when the pane is first displayed: a background tab gets it when you open that tab. Pressing a key before that cancels it, and nothing is run if the folder no longer exists.
- Exported `.termasession` files never start anything when imported.

### Projects and memory

The **Projects** button in the title bar (and the start page) lists your projects. Create one (a folder is made in `Documents/Terma`) or add an existing folder, then **Launch Claude**: a tab opens in the right folder with `claude` running, aware of the project's memory. It can be turned off in Settings → Code Mode.

- **Project memory** lives in the project itself, in `.terma/memory/`. **Global memory**, shared by all your projects, lives in `<data>/memory/`. Both are plain Markdown files linked with `[[note name]]`, so any editor (or Obsidian) can open them.
- **The map** shows one dot per note and one line per link, and updates live while Claude writes. Click a note to read, edit or delete it. A hollow dot is a global note, a dashed one is a note that is linked but not written yet.
- **Claude takes the notes itself.** In a registered project, the `claude` wrapper adds a small local [MCP](https://modelcontextprotocol.io) server (`memory-server.js`, run by Terma's own executable, no network) with five tools: overview, read, search, write and delete. Claude writes to the project by default, and to the global memory only for what applies everywhere. These tools are pre-approved; nothing else is.
- Claude Code's built-in auto memory is turned off for those sessions only, so that there is a single memory. When you add a folder that already has one, Terma offers to copy it.
- The last 20 versions of each note are kept in `.history/`, including deleted notes. If Claude changed a note while you were editing it, Terma asks which version to keep.

Privacy and safety:

- `.terma/` contains its own `.gitignore`, so **your notes are not committed**, and none of the project's files are modified. `git add -f` bypasses this, and `git clean -fdx` deletes the notes.
- Only folders you registered in Terma get a memory. A `.terma/` folder that comes with a cloned repository is ignored until you add that folder, and Terma warns you that it already contains notes.
- Note names cannot leave the memory folder, symbolic links are refused, and Claude's tools refuse text that looks like a key or token. This is a safety net: do not store secrets in notes.
- What Claude reads from the notes is sent to Anthropic like the rest of your conversation.

### Dropping images

Drop an image (or any file) on a terminal: its escaped path is pasted at the cursor, and Claude Code attaches the image. Nothing is run. An image dragged from a web page has no path, so Terma saves a copy in `<data>/code-mode/drops/` (real images only, 20 MB at most), deleted when Terma quits.

### Cleanup and limitations

Turning Code Mode off deletes `<data>/code-mode/`, closes the channel, the notifications and the badge, and hides the projects. Your projects and all the notes are kept. A socket left behind by a crash is removed at the next start.

Limitations:

- Only `claude` started from a shell that Terma opened *after* Code Mode was enabled is covered. Not covered: cmd.exe, SSH sessions, scripts, or the binary called by its full path.
- Your own `claude` alias or function takes precedence: Terma never overrides it.
- Managed policies that restrict hooks (`disableAllHooks`, `allowManagedHooksOnly`) also disable this feature.
- Interrupting Claude with Esc does not fire `Stop`: the "working" ring stays until your next prompt, or until you quit Claude and the shell prompt comes back.
- Quota: only for claude.ai subscriptions (not API keys), and only updated while `claude` runs in a Terma pane. Claude Code may only provide the numbers after its first response in a session. Otherwise the bars keep the last known value until its reset time. A `statusLine` defined in a *project's* `.claude/settings.json` is not detected: Terma's takes precedence there while the bars are on.
- Projects: Claude Code only, from zsh, bash or PowerShell. Removing a project from the list never deletes its folder or its notes.
- There is no fallback on the terminal bell (BEL) for other tools yet.
- macOS: notifications need a properly signed app. Builds are signed ad-hoc (see Build), and in development `npm run dev` takes care of it (see Development). macOS asks for permission with a banner at the first notification (for "Terma", or "Electron" in development), not with a dialog: it is easy to miss, and in development it may not show at all if macOS already knows "Electron". If no notification appears, allow them in System Settings → Notifications. If the system refuses notifications, Settings → Code Mode says so.
- Windows, development only: toasts show once `node_modules\electron\dist\electron.exe` is pinned to Start. The installed app works out of the box.

Manual test procedure (macOS, and Windows with both Git Bash and PowerShell): [docs/code-mode-testing.md](docs/code-mode-testing.md).

## Tech stack

| Layer | Technology |
|---|---|
| Desktop runtime | Electron 43 |
| Main process | Unbundled CommonJS (`electron/`) |
| Renderer | React 19 + Vite 8 |
| Terminal | xterm.js 6 (+ fit, search, serialize, web-links, webgl addons) |
| Pseudo-terminal | node-pty 1.1 (native module) |
| Packaging | electron-builder (NSIS x64 on Windows, DMG arm64/x64 on macOS) |

The architecture enforces strict isolation: `contextIsolation: true`, `nodeIntegration: false`, IPC exposed through `window.terma` (contextBridge in `electron/preload.js`).

## Requirements

- **Node.js** 18+ and npm
- **Windows**: native build tools (Visual Studio Build Tools + Python) to compile node-pty
- **macOS**: Xcode Command Line Tools (`xcode-select --install`) to compile node-pty, and Xcode 26+ for `npm run dist` (its `actool` compiles the Liquid Glass icon `build/icon.icon`)

## Installation

```bash
npm install
```

The `postinstall` step automatically applies the node-pty patches (`patch-package`) and rebuilds the native module for Electron (`electron-rebuild`).

## Development

```bash
npm run dev
```

A custom launcher (`scripts/dev.js`) starts Vite then Electron and guarantees a clean shutdown: closing the window kills Vite and frees the port. DevTools: `F12` or `Ctrl+Shift+I`.

On macOS, the launcher also signs `node_modules/electron/dist/Electron.app` ad-hoc (`codesign --force --deep --sign -`, local, no network) when it only carries the minimal linker signature the npm package ships with. Without it, macOS refuses every notification from the app (`UNErrorDomain error 1`). This happens once, and again only if npm reinstalls Electron; it is skipped while a development instance is running (restart `npm run dev`).

## Build

```bash
npm run build      # build the renderer (Vite)
npm run icons      # generate build/icon.png + build/icon.ico from build/icon.svg (the macOS icon is build/icon.icon, editable in Icon Composer)
npm run dist       # build the installer for the current OS in release/
```

On Windows this produces an x64 NSIS `.exe` with installation-directory selection and desktop / Start-menu shortcuts. On macOS it produces a `.dmg` (Apple Silicon + Intel). The app is only signed ad-hoc (`identity: "-"`): there is no Apple Developer account, so it is not notarized and the first launch requires right-click → Open to get past Gatekeeper. The ad-hoc signature is still required: without it, macOS refuses the app's notifications (Code Mode).

### Releasing

Terma checks for updates by reading `latest.json` from the `main` branch — so **the order of
these steps matters**. Committing the manifest first would tell every user about a version whose
binaries do not exist yet.

1. Bump `version` in `package.json`.
2. Build on both operating systems (`npm run dist`) — there is no cross-build and no CI.
3. Create the GitHub release, tag `vX.Y.Z`, and upload all the artifacts:
   `Terma Setup X.Y.Z.exe`, `Terma-X.Y.Z-arm64.dmg`, `Terma-X.Y.Z-x64.dmg`.
4. **Then** update `latest.json` on `main` — `version`, `releaseUrl` and every `downloads` URL —
   and commit it. Existing installs pick it up within a day.

The update check itself never downloads or installs anything: it compares version numbers and,
if a newer one exists, offers a button that opens the release in the user's browser. Auto-update
is deliberately not implemented — Squirrel.Mac only updates apps signed with a Developer ID, and
the macOS build is only signed ad-hoc, so it would only ever work on Windows.

## Keyboard shortcuts

On macOS, `Cmd` replaces `Ctrl` for app shortcuts (`Cmd+T`, `Cmd+W`, `Cmd+Shift+D`…) and copy/paste is also available as `Cmd+C` / `Cmd+V`; tab cycling stays on `Ctrl+Tab`.

The app menu also differs per platform: on Windows/Linux it opens from the Terma logo in the title bar, while on macOS it lives in the system menu bar (Terma / File / Edit / View / Window), with `Cmd+,` for settings — so the title bar starts directly with the tabs, right after the traffic lights.

| Shortcut | Action |
|---|---|
| `Ctrl+T` | New tab |
| `Ctrl+W` | Close active pane |
| `Ctrl+Shift+W` | Close tab |
| `Ctrl+Shift+D` | Split horizontally |
| `Ctrl+Shift+B` | Split vertically |
| `Ctrl+Shift+F` | Search in terminal |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | Copy / Paste |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |
| `Ctrl+1`…`Ctrl+9` | Go to tab _n_ (9 = last) |

## Project structure

```
electron/          Main process (main, preload, pty-manager, updater)
  code-mode/       Code Mode registry, local hook channel, Claude Code notifications, quota, reopening, projects, memory and image drop
  integrations/    Opt-in integrations (Discord Rich Presence)
src/
  components/      React components (TitleBar, TabBar, PaneArea, TerminalView…), projects/ for the Projects page
  hooks/           useTabs, useSession, useUpdate, paneTree
  projects/        Layout of the notes map
  themes/          Built-in themes + theme host (whitelist)
  styles/          global.css
scripts/           dev.js (launcher), generate-icons.js
tests/             Automated tests (npm test, no dependency)
docs/              Manual test procedures
build/             icon.svg → icon.png / icon.ico
latest.json        Update manifest read from the main branch (see Releasing)
```

User data (session, themes, extensions) is stored in `%APPDATA%\terma` on Windows and `~/Library/Application Support/terma` on macOS. On macOS, shell integration (current-directory tracking via OSC 7) is injected through generated zsh/bash shims in that folder — your own shell config files are never modified.

## License

MIT
