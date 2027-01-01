# OMP Code

A VS Code sidebar for [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`), the terminal coding agent.

<img src="media/screenshot.png" alt="The OMP sidebar: usage meters for Claude and Codex, and the session list grouped by Open, Today, and Yesterday" width="340">

- **Usage limits.** Shows the output of `omp usage`: a meter for each limit, how far usage is under or over an even pace or when the limit runs out, and the time of the reset. With two or more accounts of one provider, the meter counts them together and each account has a row under it with its own pace; click a limit to fold it to one line. Lists saved resets and when they expire. Optional status bar item and a warning when a limit gets close.
- **Session history.** Lists your omp sessions for the current workspace, or all of them, grouped by date or folder. Groups collapse, and a folder group's `+` starts a new session there. Click a session to resume it in a terminal. Sessions whose first prompt matches `omp.sessions.hidePrompts` stay out unless they are open.
- **Session groups.** Keep related sessions together under a name and colour: choose **Move Session to Group...** on a row's context menu, or drag it onto a group. A group's sessions open in one shared editor group and stay together in the list. Drag group headers to reorder them.
- **Live status.** Each open session's dot says what it is doing: green and pulsing while it processes a prompt or runs a tool call, blue and pulsing while it waits on your answer or approval, orange and pulsing while it waits on subagents it spawned, and steady green when idle. Notifies you, in VS Code or through the OS, when a background session finishes or asks a question.
- **Startup progress.** The sidebar shows queued sessions while their terminals open and agents start in parallel. Each starting row shows elapsed time and lets you cancel that terminal. Saved conversations stay in your history.
- **Restore on startup.** Reopens the omp sessions that were open when VS Code closed, in the editor groups and tab positions they had. Can ask first.
- **Session details and cleanup.** See how much memory, disk and context a session uses, and compact, trim or restart it from the same place. A warning icon marks sessions that have grown too large.
- **Context menu.** Open in editor or panel, copy the session id or file path, reveal the session file, delete a closed session, show its details.
- **Launch requests.** Another program on the same machine, such as omp-remote, can start omp in the window that has the project open, or in a new window.
- **Focus requests.** Another program on the same machine, such as a dashboard of your sessions, can bring a session's terminal to the front: the window that runs it shows the terminal and raises itself.

## Requirements

- VS Code 1.90 or later.
- `omp` on your `PATH`, or its absolute path in `omp.executable`.

## Install

Install **OMP Code** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=DeadCrewEnterprises.omp-code) or [Open VSX](https://open-vsx.org/extension/DeadCrewEnterprises/omp-code), or download the `.vsix` from the latest [GitHub release](https://github.com/DeadCrew-Enterprises/omp-code/releases) and install it with `code --install-extension omp-code-<version>.vsix`.

If you used the older OMP Session Manager extension, uninstall it first: both extensions run omp sessions and would restore them twice. OMP Code is a different extension to VS Code, so it starts without the old one's open-session list and groups. See [Credits](#credits) for the old extension id.

## How it works

The extension launches every omp with `-e <extension>/out/hook/vscode-session-restore.js`. That omp extension is built on our local `@deadcrew/omp-session-core` fork in [packages/omp-session-core](packages/omp-session-core), which follows the session and reports when the agent starts working, stops, asks a question, waits on a tool approval or opens a plan review. It writes a small record to `<agentDir>/vscode-terminals/`; the sidebar reads those records to map terminals to sessions and to show status. Usage rules live in our local `@deadcrew/omp-usage` fork in [packages/omp-usage](packages/omp-usage).

While a window is open it touches a heartbeat beside each record. A window that crashes or is reopened leaves its omp processes running under VS Code's pty host, which stops reading their output, so they hang. Every window ends omp whose heartbeat went stale, at startup and every ten seconds after, and then restores the sessions they held, so those resume instead of forking. Opening such a session from the sidebar ends its orphan first instead of offering a fork. A session another live window runs is left to that window. Time the machine spends asleep does not count: after a wake, every window and omp gives the heartbeats ten seconds to resume before it judges one stale, so closing the lid does not end any session.

To get status and restore for omp started by hand in a VS Code shell terminal, copy `out/hook/vscode-session-restore.js` from the extension's folder (`~/.vscode/extensions/deadcrewenterprises.omp-code-<version>/`) into your omp extensions directory (`~/.omp/agent/extensions/`). Copy it again after you update the extension. Loading it twice is harmless.

OMP sets the terminal title to its session name, prefixed with `π >`. VS Code shows a terminal's title only when `terminal.integrated.tabs.title` includes `${sequence}`, so `omp.terminalSessionTitle`, off by default, writes `${sequence}` to the workspace settings and gives newly launched sessions the OMP icon. The icon replaces the prefix, so those tabs show the bare session name. `omp.terminalTabDescription` (on by default) controls the working-folder subtitle, and `omp.terminalTitleCollapse` shortens unfocused tab titles (`none`, `ellipsis`, or `initials`); `omp.terminalTabGroup` picks the editor group a session opens in. Both templates cover every terminal in the workspace. Turning a setting off restores the workspace value it replaced, and a template you set yourself is never claimed. Terminals already running keep their old title until you restart them. With the session title off, add `${sequence}` to the template yourself to see titles.

The `OMP` output channel logs each launch with timings: terminal created, process started, and omp's first report. Check it when a session is slow to open.

### Copying terminal text

Use `Cmd+C` on macOS or `Ctrl+Shift+C` on Windows and Linux to copy selected text from an OMP terminal. OMP Code recovers line breaks when the selection matches recent saved assistant output, including visible thinking and inline code. On macOS, `Cmd+Shift+C` copies the terminal rows as displayed. The terminal context menu offers **Copy Unwrapped** and the standard **Copy**. Inside omp, `/copy` lets you pick original messages and code blocks, and `/copy code` copies the latest code block.

## Session groups

A group keeps related sessions together, whether they are open or closed. Choose **Move Session to Group...** on a session row's context menu to pick a group or create one. Hover a group header for its actions button (open or close all its sessions, rename, colour, delete); the header's context menu has the same actions. **Open All Sessions** opens the group's closed sessions one after another, in the group's order. **Close All Sessions** asks first when any of them is working or waiting for input. You can also drag a session row onto a group header, and drag a header onto another header to reorder the list; dropping a row below the last group takes it out of its group. A group with no sessions left disappears.

Groups belong to the workspace, and each grouped session also remembers its group. A session you resume, or one omp moves to a new file, goes back into its group with its colour and place, and missing groups come back in their old order. This covers a window that gets new workspace storage, such as an untitled workspace saved to a `.code-workspace` file when VS Code quits. Taking a session out of its group forgets it everywhere.

**Archive Session** on a row's context menu closes the session's terminal (asking first if it is working or waiting for input) and moves it to **Archived** at the bottom of the list, which starts collapsed. Inside it, archived sessions are split the way `omp.sessions.groupBy` splits the closed ones: by folder, by date, or not at all. An archived session leaves its group for good, and the group disappears if that leaves it empty. Opening an archived session takes it out of the archive, so it shows under Open; **Restore from Archive** takes it out without opening it, and moving it to a group does both. Archived has no action to open all its sessions. The archive belongs to the workspace.

Sessions in a group open in one editor group, so their terminals share a tab strip; `omp.terminalTabsPerGroup` turns that off. Drag a session within its group to reorder it, and drag group headers to reorder the groups themselves; groups are listed above Open. The group keeps its order and membership across VS Code restarts.

A session's row shows the colour of its group, or its own colour from **Set Session Color...** on its context menu. Both colour pickers start with **No colour**: it clears a group's colour, or a session's own colour, after which the group's applies again. Editor tabs ignore a terminal's colour option, so the extension colours them through VS Code's file decorations: the tab text takes the group's colour, and a session with a colour of its own shows it as a square badge after the name. The badge is an emoji square because VS Code gives a tab a single decoration colour, which would otherwise tint the text too, so a session's colour is one of the five with a square badge: red, green, yellow, blue, or purple. Group colours still use the full palette, because they tint the text. Colour markers in the sidebar are squares as well, so they do not read as the round session-state dot. Colours change on open tabs at once.

## Session details

**Details...** at the bottom of a row's context menu opens a tab with the session's size and what each cleanup would leave. A row whose omp uses too much memory, or whose file has grown too large, shows a warning icon that opens the same tab, where the field over its limit has the icon too.

| Field | Action | What it does |
| --- | --- | --- |
| Memory | **Restart** | Closes omp and resumes the session in the same tab: its position and editor group, locked or not, stay as they are, and so do the other tabs, the layout and the keyboard focus. omp does not give back memory it once used, so a restart is what frees it. |
| Session file | **Trim** | Removes history that the last compaction already summarized. omp only ever appends to a session file, so everything from before a compaction stays in it, and resuming loads it again. An open session is closed, trimmed and resumed. |
| Context | **Compact** | Has omp write a handoff at low thinking, then puts the thinking level back. omp allows a handoff 16,384 output tokens, thinking included, and at a high level the thinking can use them up. If the handoff fails, omp archives the history as images (`snapcompact`), and if that fails too it writes a plain summary (`soft`). |
| Trim backups | **Delete backup...** | Frees the disk space a trim saved. |

**Clean up everything** compacts, trims and restarts. A progress bar shows the current step, and **Cancel** works until the trimmed file takes the original's place; the session then opens again untrimmed. Closing the tab does not stop a cleanup.

A trim keeps your prompts, the last compaction and all after it, the todo list and the session's settings. The installed omp then loads the original and the trimmed copy, and the copy is used only if omp rebuilds the same state from both. The original moves to `<agentDir>/session-backups/`, so **a trim frees disk space only once you delete the backup**.

Actions wait until the agent is idle. They are off for a session that runs in an omp outside the window, and a session omp was started for by hand in a shell can be compacted but not restarted. A session opened by an older version of this extension has to be restarted once before its context can be shown.

**All sessions**, at the bottom of the tab, has the total of all trim backups, and the images and attachments that no session refers to any more, which `omp gc` finds and deletes. omp does not look into trim backups, so it can delete images that only a backup still refers to.

Memory is measured with `footprint` on macOS, from `/proc` on Linux and with PowerShell on Windows. The sizes after a cleanup are estimates, except for the session file's.

## Launch requests

Another program on the same machine (the requester) can ask VS Code to start omp in a project folder. omp-remote uses this to open sessions started on the phone. Every local window takes part; remote windows (SSH, WSL, containers) do not.

All files live in the omp agent directory (`omp.agentDir`, else `PI_CODING_AGENT_DIR`, else `~/.omp/agent`). Every JSON write is atomic: write `<name>.<pid>.tmp`, then rename it. Readers ignore other names.

| File | Written by | Purpose |
| --- | --- | --- |
| `vscode-launch-handler.json` | this extension, in every local window on activation | Says a handler is installed, how to open a new window, and which focus requests it takes |
| `vscode-launch/<id>.json` | the requester | One launch request |
| `vscode-launch/<id>.claim` | whoever takes the request | Exclusive lock |

The handler file:

```json
{
  "v": 1,
  "extension": "DeadCrewEnterprises.omp-code",
  "version": "0.1.0",
  "launcher": "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
  "focusRequests": 1,
  "updatedAt": 1794700000000
}
```

Run `<launcher> --new-window <folder>` directly, with no shell, to open a folder in a new window of the same VS Code install. On Windows `launcher` is the GUI executable, never `bin\code.cmd`, because cmd.exe would parse the folder path. Elsewhere it is the install's `bin/code` script.

`focusRequests` is the version of [focus request](#focus-requests) this extension takes. Handlers older than 0.5.0 leave the field out.

A request:

```json
{
  "v": 1,
  "id": "5b0c9e1e-7f0a-4d3c-9a43-0d2f6c1b8e77",
  "requester": "omp-remote",
  "cwd": "C:\\Users\\me\\Projects\\app",
  "args": ["--model", "anthropic/claude-sonnet-5"],
  "env": { "OMP_REMOTE_SPAWN_ID": "k3j" },
  "newWindow": false,
  "createdAt": 1794700000000,
  "expiresAt": 1794700001500
}
```

`id` matches `^[A-Za-z0-9-]{8,64}$` and equals the file name. `args` are omp arguments without the executable. `env` is added to the terminal's environment. `newWindow` is `true` only when the requester opened a new window for this request.

A window takes a request when it is valid, has not reached `expiresAt`, has no claim yet, and its `cwd` is exactly one of the window's folders. A parent or child folder does not count; paths compare case-insensitively on Windows. The window takes it by creating `<id>.claim` exclusively, with `{ "by": "omp-code", "pid": <number>, "at": <ms> }`, then starts omp:

- arguments: `-e <hook>`, then the request's `args`. `omp.extraArgs` is skipped, so its `--model` cannot override the request's.
- environment: `omp.env`, then the request's `env`.
- location: `omp.terminalLocation`, focused, because VS Code starts no process for an editor terminal until its tab is laid out.

The window leaves the request and the claim in place; the requester deletes them. Activation deletes requests that expired over an hour ago with their claims, and leftover claims and `.tmp` files of that age.

When no window claims a request in time, the requester can claim it itself, run the launcher for `cwd`, and write a second request with `newWindow: true` for the new window to claim. That window is marked as opened for a launch request. A window that was already open is never marked, and a reload forgets the mark. When the requester ends the last omp session in a marked window, it writes `<key>.ended` beside the request, where `key` is the session's `OMP_VSCODE_TERMINAL`; the window consumes the marker and closes, unless `omp.closeLaunchedWindow` is off. Ending or closing the last session in VS Code keeps the window open. VS Code still asks about unsaved files.

## Focus requests

Another program on the same machine (the requester) can ask VS Code to bring the terminal of an omp session to the front, for example when you double-click that session in a dashboard. Every local window takes part; remote windows do not. The files sit beside the launch request files and are written the same way.

| File | Written by | Purpose |
| --- | --- | --- |
| `vscode-focus/<id>.json` | the requester | One focus request |
| `vscode-focus/<id>.claim` | the window that takes the request | Exclusive lock |

A requester asks only when the handler file has `"focusRequests": 1` and a record in `<agentDir>/vscode-terminals/` (see [How it works](#how-it-works)) has the session's `sessionId` or `pid`. That record means the session runs in a VS Code terminal.

A request:

```json
{
  "v": 1,
  "id": "c1b8e775-b0c9-4e1e-8f0a-4d3c9a430d2f",
  "requester": "my-dashboard",
  "sessionId": "01a1a08a-9539-7185-8d1d-27be486a41d9",
  "pid": 12345,
  "createdAt": 1794700000000,
  "expiresAt": 1794700002000
}
```

`id` matches `^[A-Za-z0-9-]{8,64}$` and equals the file name. `sessionId` is the omp session id and `pid` is the id of the omp process that runs it.

A window takes a request when it is valid, has not reached `expiresAt`, has no claim yet, and has an open omp terminal whose session id is `sessionId` or whose omp process id is `pid`. It takes it by creating `<id>.claim` exclusively, with the same content as for a launch request, then shows that terminal and gives it the keyboard focus.

A window that does not have the operating system's focus also raises itself. It runs the handler file's `launcher` with its workspace as the only argument, detached and with no shell: the saved `.code-workspace` file, else the first local folder. Asked to open a workspace that a window already has open, VS Code brings that window to the front and restores it when minimized. `window.openFoldersInNewWindow` does not change that, because VS Code looks for an open window before it consults the setting. A window with no workspace on disk, an empty window or one with an untitled workspace, cannot raise itself. It still shows the terminal.

The requester deletes the request and the claim once it sees the claim, or once the request has expired. No claim means that no open window runs the session: its terminal is not in VS Code, or its window has not restarted its extension host since the extension was updated.

Windows lets a process take the foreground only after the user's input, or after a process that has it allows another. Otherwise VS Code flashes the taskbar button instead of raising the window. A requester that the user has just clicked can call `AllowSetForegroundWindow(ASFW_ANY)` before it writes the request.

The launcher finds the running VS Code through its default user data directory, or the `data` folder of a portable install. A VS Code started with its own `--user-data-dir` cannot be raised this way: the launcher would reach the default instance instead.

Activation deletes requests that expired over an hour ago with their claims, and leftover claims and `.tmp` files of that age.

## Keybindings

| Keys | Command |
| --- | --- |
| `Ctrl+Alt+O` `N` | New Session |
| `Ctrl+Alt+O` `R` | Resume Session |
| `Ctrl+Alt+O` `W` | Focus Next Session Needing Input |

On macOS, use `Cmd` instead of `Ctrl`.

## Settings

### Launch

| Setting | Default | Description |
| --- | --- | --- |
| `omp.executable` | `omp` | omp executable name or absolute path. |
| `omp.agentDir` | empty | omp agent directory. Empty uses `PI_CODING_AGENT_DIR`, then `~/.omp/agent`. |
| `omp.extraArgs` | `[]` | Extra arguments for every omp the extension launches, for example `["--model", "sonnet"]`. |
| `omp.env` | `{}` | Extra environment variables for every omp the extension launches. |
| `omp.newSessionCwd` | `workspaceRoot` | Where New Session starts: `workspaceRoot`, `activeFileFolder`, or `ask`. |
| `omp.terminalLocation` | `editor` | Open sessions in the `editor` area or the `panel`. VS Code starts an editor terminal only once its tab is laid out, so it can appear a moment later than a panel one. |
| `omp.terminalHyperlinks` | `false` | Let omp draw clickable OSC 8 hyperlinks. Off launches omp with `PI_NO_HYPERLINKS=1`, because VS Code's terminal keeps a marker every time a link without an `id` is redrawn, omp redraws such links every frame, and a long-running session builds up enough to freeze the window ([xterm.js#6303](https://github.com/xtermjs/xterm.js/issues/6303)). VS Code still links plain file paths and URLs in the output. |
| `omp.copyLogicalSelection` | `true` | Recover original line breaks on terminal copy when the selection matches recent saved assistant output. |
| `omp.terminalSessionTitle` | `false` | OMP icon and session title in terminal tabs, by writing `${sequence}` to the workspace's `terminal.integrated.tabs.title`. Turning it off restores the previous value. Applies to terminals launched while enabled. |
| `omp.terminalTabDescription` | `true` | Working folder as the tab subtitle. Turning it off hides the subtitle for every terminal in the workspace; turning it back on restores the previous value. |
| `omp.terminalTitleCollapse` | `none` | How an unfocused tab shortens its title: `none` keeps it full, `ellipsis` cuts it short, `initials` abbreviates it (`Test Session` becomes `TS`). The focused tab always shows the full title. Needs `omp.terminalSessionTitle`. |
| `omp.terminalTabGroup` | `new` | Editor group for new sessions: `new` gives each its own locked group, `last` reuses the last session's group (following it when you move that session to another group) and starts the first session in a new locked one, `none` uses the active group unlocked. |
| `omp.terminalTabsPerGroup` | `true` | Give each session group its own locked editor group. Sessions outside a group follow `omp.terminalTabGroup`. |
| `omp.terminalIcon` | `sparkle` | Codicon id for omp terminal tabs. |
| `omp.terminalColor` | empty | Theme color id for omp terminal tabs, for example `terminal.ansiMagenta`. |
| `omp.restoreOnStartup` | `always` | Reopen the sessions that were open when VS Code closed, in the editor groups and tab positions they had: `always`, `ask`, or `never`. |
| `omp.restoreContinuesTurns` | `false` | Restore with `omp --restore` instead of `--resume`, so a turn that VS Code closing or crashing cut off goes on, with its subagents. Needs omp 18.10.3 or later. |
| `omp.focusOnStartup` | `false` | Open the OMP sidebar when VS Code starts instead of restoring the last active view, such as Explorer. |
| `omp.closeLaunchedWindow` | `true` | Close a window that was opened for a [launch request](#launch-requests), such as a session started on the phone through omp-remote, when the requester ends its last omp session. Ending a session in VS Code keeps the window open. Other windows never close. |

### Usage

| Setting | Default | Description |
| --- | --- | --- |
| `omp.usage.refreshMinutes` | `5` | Refresh interval while the sidebar or status bar item shows usage. |
| `omp.usage.warnPercent` | `80` | Percent at which a meter turns to the warning color. A limit that will run out before its reset turns to it sooner. |
| `omp.usage.layout` | `limits` | What the usage view lists first: one meter per limit with account rows under it (`limits`), or per-account sections under totals (`accounts`). |
| `omp.usage.providers` | `[]` | Providers to show. Empty shows all. `stencil` is shown as `omp pass`. |
| `omp.usage.resetDisplay` | `both` | Show the reset as a `countdown`, the local `time`, or `both`. |
| `omp.usage.showPace` | `true` | Mark the even-pace point on each meter and say how far under or over pace usage is. Off, only a limit that runs out before its reset or is used up says so. |
| `omp.usage.accountNames` | `{}` | Your own names for accounts, keyed by the email `omp usage` lists, such as `{ "me@example.com": "work" }`. |
| `omp.usage.statusBar` | `false` | Show the most-used limit in the status bar. |
| `omp.usage.notifyOnWarn` | `true` | Notify once per reset window when a limit reaches the warn percent. |

### Sessions

| Setting | Default | Description |
| --- | --- | --- |
| `omp.sessions.scope` | `workspace` | List sessions from the open workspace, or `all`. The workspace includes the same folders in other git worktrees of their repositories, as omp's resume picker does. |
| `omp.sessions.maxShown` | `300` | Most sessions listed. Open sessions always show. |
| `omp.sessions.showEmpty` | `false` | List sessions that have no prompt yet. Open sessions always show. |
| `omp.sessions.hidePrompts` | `[]` | Regular expressions. Sessions whose first prompt matches are left out unless they are open in a terminal. The prompt is matched as listed: one line, at most 120 characters. |
| `omp.sessions.sortBy` | `modified` | Sort newest first by `modified` or `created`. |
| `omp.sessions.groupBy` | `date` | Group the list by `date`, by `folder`, or not at all (`none`). Open sessions always come first. Archived sessions are split the same way inside **Archived**. In a workspace with several root folders, every row names its root. |
| `omp.sessions.warnMemoryMB` | `700` | Show a warning icon on an open session whose omp uses more memory than this, in MB. A new omp takes about 220 MB before it does anything. `0` turns the warning off. |
| `omp.sessions.warnFileMB` | `250` | Show a warning icon on a session whose file is larger than this, in MB. `0` turns the warning off. |

### Notifications

These are VS Code notifications from this extension, separate from omp's own.

| Setting | Default | Description |
| --- | --- | --- |
| `omp.notify.onFinish` | `true` | Notify when a session finishes while its tab is not in view. |
| `omp.notify.onInput` | `true` | Notify when a session asks a question while its tab is not in view. |
| `omp.notify.minWorkSeconds` | `10` | Skip the finish notification for runs shorter than this. |
| `omp.notify.style` | `vscode` | `vscode`, `system` (OS notification with sound while VS Code is in the background), or `both`. |

## Development

```sh
npm install
npm run watch   # compile on change; press F5 in VS Code to launch an Extension Development Host
npm test        # unit tests with a vscode stub
```

## Releasing

1. Add a `## <version>` section to `CHANGELOG.md`.
2. Run `npm version patch` (or `minor`, `major`). It bumps `package.json`, commits, and tags `v<version>`.
3. Run `git push --follow-tags`. The Publish workflow tests, packages, publishes the extension to the Visual Studio Marketplace and Open VSX, and creates a GitHub release with the `.vsix` and the changelog section as notes.

## Credits

OMP Code began as a fork of [OMP Session Manager](https://github.com/MYSTRAVIL/vscode-omp-manager) 0.6.1 by MYSTRAVIL; the old extension id is `mystravil.omp-manager`. Launch requests and focus requests are designed for [omp-remote](https://github.com/MYSTRAVIL/omp-remote) and other tools in the same ecosystem. The local package forks in `packages/` retain their upstream MIT copyright notices.

## License

[MIT](LICENSE)
