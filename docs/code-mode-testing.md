# Code Mode — manual test procedure

How to check the Claude Code integration (`claude-notify`, `claude-quota` and `claude-reopen`) by hand on macOS and Windows. The protocol, the hook clients and the main-process logic are also covered by automated scripts; this procedure checks what only a real machine can: shells, Claude Code itself, the UI and the OS notifications.

Data folder (`<data>` below):

- macOS: `~/Library/Application Support/terma`
- Windows: `%APPDATA%\terma`

## 0. Setup (both OS)

1. `npm run dev`. The `[code-mode]` lines below appear in that terminal (dev only).
2. Settings → **Code Mode** → enable. Default sub-options: notification ON, tab name ON, sound OFF, notify when focused OFF, indicator ON, quota bars ON, reopen Claude ON.
3. Open a **new** tab: shells opened before enabling Code Mode do not get the integration.
4. Check the shell side:
   - zsh / bash: `type claude` → "claude is a shell function"; `echo $TERMA_PANE_ID` → a UUID.
   - PowerShell: `Get-Command claude` → CommandType `Function`; `$env:TERMA_PANE_ID` → a UUID.
5. Run `claude`, then `/hooks`: Terma's hooks are listed under `Stop`, `Notification`, `PreToolUse` (matcher `AskUserQuestion`) and `UserPromptSubmit`, next to your own hooks, which are left untouched.

## 1. States and indicator (both OS)

| # | Action | Expected |
|---|---|---|
| 1.1 | Ask Claude something, switch to another tab while it works | Console: `prompt → running`. Claude's tab shows a small hollow ring. |
| 1.2 | Wait for the answer, still on the other tab | Console: `stop → done`. The ring becomes a filled dot (theme accent). |
| 1.3 | Go back to Claude's tab | The dot disappears. |
| 1.4 | Ask: "Use the AskUserQuestion tool to ask me to pick a color", switch tab | Console: `notification → waiting`. Pulsing dot, clearly different from 1.2. |
| 1.5 | Go back and answer | Ring (Claude resumes), then `done` when it finishes. |
| 1.6 | `claude --permission-mode manual`, ask "run `touch /tmp/terma-test`" (Windows: `New-Item $env:TEMP\terma-test`), switch tab, do not answer | After a few seconds (Claude Code sends this notification itself): `notification → waiting`. Answer, then delete the file. |
| 1.7 | Split a tab, run Claude in one pane, click the other pane, ask from Claude's pane then click away | Dot in the corner of Claude's pane and on the tab; clicking or typing in that pane clears it. |
| 1.8 | Ask something long, press Esc, then quit Claude (`/exit` or Ctrl+C twice) | Esc does not fire `Stop` (known): the ring stays until the shell prompt comes back, then disappears. |
| 1.9 | macOS: System Settings → Accessibility → Display → Reduce motion ON | The waiting dot stops pulsing but keeps a static halo. |
| 1.10 | Settings: indicator OFF | No dot anywhere; notifications still work. |

## 2. Notifications (both OS)

| # | Action | Expected |
|---|---|---|
| 2.1 | Ask Claude something short, click another application before it answers | Notification "Claude a terminé", body `<tab name> — <folder>` (`~` for home). Console: `notification « Claude a terminé » (1 panneau(x))`. |
| 2.2 | Click the notification | Terma comes back (even if minimized or hidden in the tray) on that tab and pane; its dot clears. The notification leaves the notification center. |
| 2.3 | Same as 2.1, with Terma in front but Claude in another tab | No notification (option OFF), only the tab dot. |
| 2.4 | Option "Notifier même si Terma est au premier plan" ON, redo 2.3 | Notification. Never for the pane you are looking at. |
| 2.5 | Two tabs with Claude, send a short prompt to both, quickly click another app | A single notification: "Dans 2 terminaux : A, B". |
| 2.6 | Permission prompt (1.6) with Terma in the background | "Claude attend ta réponse". |
| 2.7 | Option "Nom de l’onglet et dossier" OFF | Body "Dans un terminal Terma" (or "Dans N terminaux"): no tab name, no folder. |
| 2.8 | Option "Son" ON | The notification plays the system sound (silent otherwise). |
| 2.9 | Notifications OFF | Nothing is sent; the indicator keeps working. |
| 2.10 | macOS, Terma in the background | Dock badge with the number of panes waiting; cleared when Terma gets focus. |
| 2.11 | Windows, Terma in the background | The taskbar button flashes; stops when Terma gets focus. |

## 2b. Claude quota (both OS)

Needs a claude.ai subscription and no `statusLine` in `~/.claude/settings.json`.

| # | Action | Expected |
|---|---|---|
| Q.1 | Enable Code Mode, before running `claude` | Two empty grey bars left of the Settings button; hovering says there is no data yet. |
| Q.2 | New tab, run `claude` (send a prompt if nothing shows) | The bars fill in. Hovering shows "5 heures" and "Hebdomadaire" with the same percentages as `/usage`, and the reset times. |
| Q.3 | Quit Claude, wait a few minutes, hover | Same values, "Mis à jour il y a N min". |
| Q.4 | Option "Barres de quota dans la barre de titre" OFF | The bars disappear; notifications and the indicator still work. |
| Q.5 | Add your own `statusLine` to `~/.claude/settings.json`, open a new tab | The bars disappear, Settings explains why, and `claude` shows your status line. Remove it and open a new tab: the bars come back. |
| Q.6 | Windows: Q.2 with Git for Windows installed, then without it | Same result through Git Bash and through PowerShell. |

## 2c. Reopening Claude (both OS)

Quit Terma completely each time (not just the window, if it stays in the background).

| # | Action | Expected |
|---|---|---|
| O.1 | New tab, `cd` into a project, run `claude`, quit Terma, reopen it and restore the session | `claude` is typed by itself in the same folder and a new conversation opens. |
| O.2 | Same, but quit Claude (`/exit`) before quitting Terma | Only the shell is restored. |
| O.3 | Claude open in two tabs and in one pane of a split tab, quit, restore | The visible tab reopens Claude right away, in the right pane only; the other tab does when you open it. |
| O.4 | Option "Rouvrir Claude à la restauration" OFF, redo O.1 | Only the shell is restored. |
| O.5 | Export a tab where Claude is open, then import the file | Claude is not started. |
| O.6 | Windows: O.1 and O.2 with PowerShell | Same results. |

## 2d. Projects and memory (both OS)

`npm test` covers the storage, the memory server and the zsh/bash wrappers. By hand:

| # | Action | Expected |
|---|---|---|
| P.1 | Projects button → `+`, type a name, Create | The folder exists in `Documents/Terma`, with `.terma/memory/` inside. |
| P.2 | Launch Claude, accept the folder trust question | A tab opens in that folder and `claude` starts. `/mcp` lists `terma` as connected. |
| P.3 | Tell Claude a decision about this project, and a preference that applies to all your projects | It writes the first in the project and the second in the global memory. Both maps update live. |
| P.4 | Open another project, launch Claude and ask what it knows | It knows the global note, not the first project's notes. |
| P.5 | Edit a note while Claude changes the same one, then save | Terma says the note has changed and asks which version to keep. |
| P.6 | Add an existing Git repository, add a note, run `git status` | Nothing new to commit. |
| P.7 | `cd` outside any project, run `claude`, then `/mcp` | No `terma` server. |
| P.8 | Remove a project from the list | It leaves the list; its folder and notes are still there. |
| P.9 | Windows: P.1 to P.4 with PowerShell, then with Git Bash | Same results. |

## 2e. Dropping images (both OS)

| # | Action | Expected |
|---|---|---|
| D.1 | Drop an image file whose name has spaces and an apostrophe on a pane running `claude` | The pane is outlined during the drag, then Claude attaches the image. Nothing is submitted. |
| D.2 | Drag an image from a web page | Same result. |
| D.3 | Drop a file on the title bar or on the Projects page | Nothing happens. |
| D.4 | Turn the option (or Code Mode) off, redo D.1 | No outline, nothing is pasted. |

## 3. Robustness and cleanup (both OS)

| # | Action | Expected |
|---|---|---|
| 3.1 | Turn Code Mode OFF | Dots disappear, open notifications and the badge are removed, `<data>/code-mode` no longer exists. The Projects button is gone; the notes are still on disk. |
| 3.2 | In a tab opened *before* 3.1, run `claude` and ask something | Claude works normally: no error, nothing printed by the hooks (the wrapper sees the settings file is gone and does not pass it). |
| 3.3 | New tab after 3.1 | `type claude` / `Get-Command claude` → the real binary, no `TERMA_*` variable. |
| 3.4 | Re-enable Code Mode, new tab | Everything works again (sections 1 and 2). |
| 3.5 | Your own `claude` alias (e.g. `alias claude='claude --verbose'` in your rc), new tab | Terma does not override it: `type claude` shows your alias and no Terma hooks run. Remove the alias afterwards. |

## 4. macOS specifics

1. **Signature and permission**: macOS refuses every notification from an app that only has the minimal linker signature of the npm Electron (`UNErrorDomain error 1`). The first `npm run dev` signs it ad-hoc and prints `[dev] Electron de dev signé ad-hoc…`. If a dev instance was already running, it prints that the signature is postponed: quit Terma and run `npm run dev` again. Check with `codesign -dv node_modules/electron/dist/Electron.app` → `flags=0x2(adhoc)`, without `linker-signed`. macOS asks for permission with a **banner**, not a dialog, at the first notification ("Electron souhaite vous envoyer des notifications" → Options → Autoriser). It is easy to miss, and it may not appear at all in dev if macOS already knows "Electron" (the name is shared by every Electron app run in development). If the console says `notification acceptée par le système` but nothing shows, open System Settings → Notifications → **Electron** ("Terma" for the packaged app): allow notifications, Banners or Alerts style, and check that no Focus mode is on. If the system refuses outright, Settings → Code Mode shows "Le système a refusé la notification".
2. **Crash leftovers**: with Code Mode ON, kill the dev app hard:
   `pkill -9 -f "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"`
   The socket `<data>/code-mode/hook.sock` is left behind. In any terminal:
   ```sh
   TERMA_PANE_ID=test TERMA_CODE_MODE_TOKEN=$(printf '0%.0s' $(seq 64)) \
     /bin/sh ~/Library/Application\ Support/terma/code-mode/hook-client.sh stop; echo "exit=$?"
   ```
   → `exit=0`, nothing else, immediately. Then `npm run dev` again: the stale socket is removed and Code Mode works (section 1).
3. **Packaged build**: `npm run dist`, install the arm64 DMG, check `codesign -dv /Applications/Terma.app` → `flags=0x10002(adhoc,runtime)`, then redo 0, 2.1 and 2.2. The first notification asks for permission for "Terma". Then run **`npm run rebuild`**, otherwise `npm run dev` fails with `posix_spawnp failed` (dist rebuilds node-pty for x64).
4. **x64 build**: same ad-hoc signature. On an Intel Mac, or under Rosetta, check `codesign -dv` as above, then redo 0 and 2.1.

## 5. Windows specifics

Run sections 0 to 3 in the default PowerShell tab. Then check that the hook command works **both through Git Bash and through PowerShell**. Claude Code runs hooks with Git Bash when Git for Windows is installed, and with PowerShell otherwise.

1. **Toasts in dev**: Windows only shows toasts for a known AppUserModelID. In dev, Terma uses the Electron exe: right-click `node_modules\electron\dist\electron.exe` → *Pin to Start*, then restart `npm run dev`. The installed app (NSIS) works without this step.
2. **PowerShell**: in a Terma tab opened after enabling Code Mode:
   ```powershell
   $cmd = node -p "require(process.env.TERMA_CLAUDE_SETTINGS).hooks.Stop[0].hooks[0].command"
   $cmd                                    # C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile ... "try { ... } catch {}; exit 0"
   Invoke-Expression $cmd; "exit=$LASTEXITCODE"
   ```
   → `exit=0`, nothing else printed; console: `stop → done (panneau xxxxxxxx…)`.
3. **Git Bash**: from that same tab (so the `TERMA_*` variables are inherited):
   ```powershell
   & "$env:ProgramFiles\Git\bin\bash.exe"
   ```
   then, in bash:
   ```sh
   cmd="$(node -p 'require(process.env.TERMA_CLAUDE_SETTINGS).hooks.Stop[0].hooks[0].command')"
   bash -c "$cmd"; echo "exit=$?"
   TERMA_CODE_MODE_TOKEN=bad bash -c "$cmd"; echo "exit=$?"
   exit
   ```
   → `exit=0` twice, nothing else printed; the console shows `stop → done` for the first call only (wrong token ignored).
4. **End to end**: run `claude` in a Terma tab and redo 1.1, 1.2 and 2.1. Do it once with Git for Windows installed (hooks through Git Bash), and once on a machine or account without it if you have one (hooks through PowerShell).
5. **Crash leftovers**: with Code Mode ON, end Terma (dev: the `electron.exe` processes) from Task Manager. The client script stays but the pipe is gone. In a normal PowerShell window:
   ```powershell
   $env:TERMA_PANE_ID = 'test'; $env:TERMA_CODE_MODE_TOKEN = '0' * 64
   Measure-Command { powershell -NoProfile -ExecutionPolicy Bypass -File "$env:APPDATA\terma\code-mode\hook-client.ps1" stop } | Select-Object TotalSeconds
   "exit=$LASTEXITCODE"
   ```
   → about 2 s at most, `exit=0`, nothing else printed. Relaunch Terma: a new random pipe name, everything works.
6. **Packaged build**: `npm run dist`, install `release\Terma Setup x.y.z.exe`, redo 0, 2.1, 2.2 and 2.11 (no pinning needed: the installer creates the Start menu shortcut with the `com.terma.app` id).
