# Changelog

## 0.2.4

- Restoring a session that `/move` or `omp mv` moved while VS Code was closed finds the session again by its unchanged file name and rewrites its saved cwd.
- Session parsing reads past omp 19.8.6's system prompt (up to 1 MB) to find the first prompt, so untitled sessions are no longer treated as empty. New setting `omp.sessions.hidePrompts` hides sessions whose first prompt matches regular expressions, unless they are open.
- Usage view overhaul: limits layout with one meter per limit and account rows (or per-account layout), account names from `omp.usage.accountNames` and `usage-names.json`, pooled multi-account totals, saved resets and expiry, stale readings and past-reset states, pace verdicts, folded limits, `omp pass` provider naming, missing-omp guidance, and per-window limit warnings. Usage rules live in the local `@deadcrew/omp-usage` fork in `packages/omp-usage`.
- The hook now uses the local `@deadcrew/omp-session-core` 0.1.6 fork in `packages/omp-session-core`: `/move` is followed by the core too, denied or blocked questions keep waiting state accurate, repeated approval ids are handled separately, and Windows restart-launcher parents are reported. All `@mystravil` package dependencies are removed.
- Directory watchers recover after errors, deleted/missing folders and macOS self-events; `OMP: Refresh` rescans sessions, a running session missed by the watcher is noted, and the session list stays cached in global storage for faster starts with workspace sessions read first.
- Killed or crashed omp sessions are detected by PID, crashed launches show an error with **Resume**, and an omp started inside another omp no longer takes over its row.
- Deleting a session warns with **Delete Anyway** when its lease cannot be checked; Windows `.cmd`/`.bat` executable spawn errors are reported instead of hanging refresh.
- Launch requests use `<key>.ended` markers so a window opened for a request closes when the requester ends its last session, not when it is closed in VS Code; request/focus watchers recover like session watchers.
- `omp.focusOnStartup` now defaults to off; extension activation is synchronous and starts with the window.

## 0.2.3

- Sessions moved with `/move` keep their place, title, group, and openable file path even when the new home directory is outside the workspace. The hook now follows a session's session file and cwd when omp moves them without changing the session id, and the session index retries files read while they were being moved.
- Fix: when a `/move` happens while the terminal is still running an older hook, the sidebar still matches the session to its terminal by session id. The row shows it as open and focuses the existing terminal instead of treating it as closed and asking to fork a leased session.
- The tracker follows a moved session's newest file by id on index changes, heartbeats and before opening; saved open-session state uses the new file.
- The workspace remembers the sessions it has shown or opened, so they stay in the sidebar after a `/move` outside its folders or after a workspace folder is removed; the association survives saving and reopening the workspace.
- A terminal that closes before omp reports a session now logs its exit status and warns that omp may be missing or mid-upgrade (for example during a Homebrew upgrade).

## 0.2.2

- The sidebar shows queued sessions as soon as workspace restore begins. Terminals open in the background and agents initialize in parallel while each session reports its status.
- Starting sessions show elapsed time and can be cancelled from their sidebar row. Slow agents can report ready whenever they finish starting.
- Terminal copy can recover logical line breaks from saved OMP output, including inline code and visible thinking. On macOS, `Cmd+C` repairs line breaks and `Cmd+Shift+C` copies the terminal rows as displayed.

## 0.2.1

- Restarting a session, also after a trim, keeps its tab where it was: the same position in the same editor group, locked or not. No group closes, opens or changes its size, the tabs that were showing show again, and the keyboard stays where it is. In the terminal panel the session stays between the same neighbours.
- After a window reload, a VS Code restart or a crash, sessions return to the editor groups and tab positions they had, pinned tabs included. They used to open together in new groups beside the empty ones VS Code had kept.
- Fix: once any editor group had closed, a session could open outside its session group's editor group, or in a new one, because groups were remembered by a column number that had changed. `omp.terminalTabGroup: last` no longer follows the keyboard to a group that holds only files.
- Fix: restarting the extension host, as an extension update does, forgot sessions that were still waiting to be restored.
- The folder and colour buttons that appeared on a session row under the mouse or the keyboard are gone, so nothing in a row moves. **Move Session to Group...** and **Set Session Color...** are on its context menu.

## 0.2.0

- Session details: **Details...** on a row's context menu shows a session's memory, file size, context, length and compactions, and what each cleanup would leave. Buttons beside them restart omp, trim the session file and compact the context, or do all three, with progress and **Cancel**. A trim removes history that the last compaction already summarized, is checked by the installed omp before it replaces the file, and keeps the original in `<agentDir>/session-backups/` until you delete it.
- Compacting from there does not fail when a handoff runs out of output tokens: the handoff is written at low thinking, and omp's other compaction methods take over if it still fails.
- A warning icon marks sessions whose omp uses more than `omp.sessions.warnMemoryMB` (700) or whose file is larger than `omp.sessions.warnFileMB` (250), and opens their details.

## 0.1.2

- Published by DeadCrew Enterprises: the extension id is now `DeadCrewEnterprises.omp-code` (was `crioux.omp-code`). Uninstall the old id if you installed it.
- Releases publish to the Visual Studio Marketplace and Open VSX from the `Publish` GitHub Actions workflow.

## 0.1.1

- Fix: putting the Mac to sleep closed every omp session. After a wake, each omp found its window's heartbeat as old as the sleep and exited before the window could touch it again, and the window then forgot the sessions. Heartbeats now count only time the machine was awake, in omp and in the orphan cleanup that ends sessions of other windows.
- Session groups: **Open All Sessions** and **Close All Sessions**, from the group header's actions button or its context menu.
- Archive: **Archive Session** on a row's context menu closes the session and lists it under **Archived**, out of its group. Opening it, **Restore from Archive**, or moving it to a group takes it back out. Inside Archived, sessions are split by folder or date like the closed ones.
- In a workspace with several root folders, a session row names its root folder, so sessions at the roots of two folders no longer look alike.

## 0.1.0

First release as OMP Code, a fork of [OMP Session Manager](https://github.com/MYSTRAVIL/vscode-omp-manager) 0.6.1 by MYSTRAVIL. Its extension id is `crioux.omp-code`: uninstall `mystravil.omp-manager` before installing it, or both restore your sessions.

- Session groups: named, coloured groups that hold sessions whether they are open or closed. Assign a session from its row or by dragging it onto a group, reorder sessions inside a group and groups in the list by dragging, and set a colour per group or per session. A group's sessions share one editor group (`omp.terminalTabsPerGroup`), and their terminal tabs take its colour.
- A resumed session rejoins its group, with its colour and place, also in a window that VS Code gave new workspace storage, such as an untitled workspace saved to a file. A session omp moves to a new file keeps its place.
- Tab titles: `omp.terminalSessionTitle` shows each session's title and the OMP icon in its tab, `omp.terminalTitleCollapse` shortens unfocused titles, `omp.terminalTabDescription` hides the working-folder subtitle, and `omp.terminalTabGroup` picks the editor group a new session opens in.
- Status: a session waiting on subagents it spawned shows an orange pulsing dot, one processing a prompt a green pulsing dot, and one waiting on your answer, approval, or plan review a blue pulsing dot.
- The session list shows only the newest file of a conversation omp moved to a new file, instead of one row per file.
- Crash recovery: a window ends omp processes left behind by a window that crashed or was reopened, at startup and every ten seconds after, then restores their sessions instead of forking them. A session another live window runs is left to that window.
- `omp.terminalHyperlinks`, off by default, launches omp without OSC 8 hyperlinks. VS Code's terminal keeps a marker for every redraw of a link without an id, and a long-running session built up enough of them to freeze the window ([xterm.js#6303](https://github.com/xtermjs/xterm.js/issues/6303)).
- Fixes: dragging a session inside a group that has members the sidebar does not show; the session list staying on "Loading..." after switching sidebar views; the sidebar rebuilding the whole list every time a running session wrote its file.
