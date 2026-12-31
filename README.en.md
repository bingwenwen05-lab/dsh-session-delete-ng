# dsh-session-delete-ng

English · [中文](README.md)

A sidebar session deleter built for **DeepSeek Harness 0.4**. It adds a **Delete session** row to every session's `⋯` menu. After confirmation it calls the DSH 0.4 host deletion API, removing the session together with its subagent sessions, side conversations and local records, then cleans up projection-cache and spill leftovers.

This project is a rewrite of the 0.4 support introduced by [GTilor/dsh-session-delete](https://github.com/GTilor/dsh-session-delete) (MIT, `dsh-session-delete-lite` 1.1.0): the legacy pre-0.4 JSONL move/recovery path is gone, leaving only the host deletion path — smaller and easier to audit.

## Compatibility

| DSH version | Status |
| --- | --- |
| `0.4.0-rc.2` | ✅ Tested on a real install: the plugin is enabled, the sidebar menu and host deletion API both work, and deletes succeed; 17 regression tests pass |
| `>=0.4.0-rc.2 <0.5.0` | Supported (on `0.4.0-rc.1`, stay on `1.0.2`) |
| `<=0.3.x` | ❌ Not supported (keep using `dsh-session-delete-lite@1.1.0` or earlier) |

> The original `dsh-session-delete-lite@1.0.4` declares support only up to `0.3.x`, so DSH 0.4 refuses to load it with an incompatible-version error. This plugin is the replacement for 0.4. Upgrading to 0.4.0-rc.2 needs no other change: the host delete API, session persistence capabilities, `webServer` routes and sidebar menu slot are all unchanged.

## Features

- Adds **Delete session** to the `⋯` menu of every sidebar session (the row rendered in DSH's `sidebar.workspaces.session.menu.item` slot).
- The row is disabled with a reason while the session is running or waiting for user confirmation.
- The confirmation dialog shows the session title and warns that deletion is permanent. On failure or incomplete cleanup, the reason stays in the dialog and **Retry deletion** is available.
- On confirm, it:
  1. Re-checks that the session is idle (running state, pending interaction, queued user messages, `workspace/session-activity` providers);
  2. Closes the live session opened through the Web controller in this process, releasing its write lock;
  3. Calls the host `workspaceRegistry.deleteSession(sessionId)`, letting the host remove the session plus its subagent sessions, side conversations, stored records and workspace entries;
  4. Verifies the stored session and live registration are gone;
  5. Cleans the `session_projcache` storage-domain entries and `<DSH_HOME>/storages/session_projcache/sessions/*.json`, plus spilled tool results belonging to the session (both the default temp root and a custom `spillStore.root`);
  6. If the deleted session was the one on screen, switches to a new session in the same workspace.
- The sidebar refreshes immediately and a **Session deleted** toast appears on success.
- UI copy follows the DSH language (中文 / English).

## Not supported

- **Shared storage such as SQLite**: returns 409 with an explanation and keeps the session and its sidebar entry intact.
- **Deleting a subagent session on its own**: it can only be deleted together with its parent (`WorkspaceSessionDeleteOriginError` is mapped to a readable message).
- **A write lock held by another process / session still held by another component**: the session is kept and a retryable reason is returned.
- **Old DSH (< 0.4)**: `engines.dsh` rejects install/load outright.

## Install

### From GitHub (recommended, available now)

In DSH: **Plugins → Add plugin**, paste:

```text
github:bingwenwen05-lab/dsh-session-delete-ng
```

Or pin a tag:

```text
github:bingwenwen05-lab/dsh-session-delete-ng#v1.0.3
```

CLI (on a Web profile):

```bash
dsh plugin --profile web add github:bingwenwen05-lab/dsh-session-delete-ng#v1.0.3
```

### From the release tarball

Download `dsh-session-delete-ng-1.0.3.tgz` from [Releases](https://github.com/bingwenwen05-lab/dsh-session-delete-ng/releases) and point **Add plugin** at the local file, or:

```bash
dsh plugin --profile web add ./dsh-session-delete-ng-1.0.3.tgz
```

### npm

`dsh-session-delete-ng` is not yet published to npm; its `package.json` follows the npm package layout. Once published:

```text
dsh-session-delete-ng
```

Refresh the page (or restart DSH) after installing.

### Coexistence with the old plugin

If `dsh-session-delete-lite` is still installed, remove or disable it first so two plugins do not add duplicate **Delete session** items:

```text
dsh-session-delete-lite
```

## Uninstall

```bash
dsh plugin --profile web remove dsh-session-delete-ng
```

## How it works

| File | Role |
| --- | --- |
| `index.js` | Host side. Registers `POST /_dsh-session-delete-ng/delete`, enforces host admission (`auth: 'required'`, falling back to Connection `admit()` when no peer was supplied), checks idleness, closes the live session, calls `workspaceRegistry.deleteSession`, cleans side data and verifies removal. |
| `web-agents.js` | Wraps the session controller's isolated `agents` registry so the close handle returned by `create` / `resume` / `createFromData` is retained for deletion-time lock release. |
| `client.js` | Client side. Renders the menu row, confirmation dialog and result toast through the `sidebar.workspaces.session.menu.item` and `shell.overlay` slots. |
| `cordis.patch.yml` | Bundle patch: isolates the `agents` scope for `session-controller` and inserts `dsh-session-delete-ng/web-agents` plus the main plugin. |

The route accepts `POST` only; the JSON body must carry a `sessionId` matching `^session-[0-9a-fA-F-]{36}$`. Everything happens locally — no network requests.

## Tests

```bash
npm test
```

`test/delete.test.js` uses Node's built-in `node:test` and temp directories to simulate the DSH 0.4 host (`workspaceRegistry.deleteSession`, `sessionPersistence.capabilities`, `sessions`, `storageDomain`, …). It covers:

- host admission rejection and fail-closed behaviour when Connection is missing;
- non-POST requests, malformed JSON, invalid session ids;
- deletion through the host API, closing the Web agent, cleaning projection cache and both spill roots without touching sibling sessions;
- busy sessions (running, pending confirmation, queued input, activity providers);
- preserving a session held by another component;
- refusing shared storage and missing host APIs;
- mapping writer-lock and release-timeout errors;
- retrying after a partial host deletion;
- `partial` results when a record reappears or side-data cleanup fails;
- flushing a new live session before deletion;
- mutual exclusion of overlapping delete requests for the same session.

## License and credits

MIT. The original design, client copy and parts of the host logic come from [GTilor/dsh-session-delete](https://github.com/GTilor/dsh-session-delete) (author lvguo, MIT). This repository rewrites and trims that work's 1.1.0 for DSH 0.4.

## Listing statement

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
