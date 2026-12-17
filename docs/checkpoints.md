# Session checkpoints

Checkpoints are "git for browser sessions". An agent's session can be **checkpointed** at each
step and **restored** to any checkpoint later. A **side-effect guard** refuses by default to
pretend that a rewind undid something a site's server already received.

The feature is off unless you use it. Nothing is captured until a session opts in to automatic
checkpoints or you call the checkpoint API.

## Concepts

| Term              | Meaning                                                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checkpoint        | Cookies + localStorage/sessionStorage/IndexedDB + open tabs (URL, title, scroll, active tab) at a point in time.                                                                 |
| Auto checkpoint   | A _fast_ checkpoint taken after top-level navigations (debounced). Cookies + live page storage only, 2 s per source.                                                             |
| Manual checkpoint | A _full_ checkpoint via the API. Also reads the on-disk profile, which can take several seconds.                                                                                 |
| Side effect       | A request that may have changed server state: a non-`GET`/`HEAD`/`OPTIONS` document, XHR, fetch or "other" request. Beacons (`Ping`) and common analytics endpoints are ignored. |
| Dirty             | A checkpoint is dirty if any side effect happened at or before it in its lineage. Restoring a dirty checkpoint needs `force: true`.                                              |
| Lineage           | The checkpoints since the session started or since the last restore. After a restore, new checkpoints get `parentId` = the restored checkpoint.                                  |

## Enabling automatic checkpoints

```http
POST /v1/sessions
{ "checkpoints": { "auto": true, "onEnd": true } }
```

- `auto`: capture a fast checkpoint after each top-level navigation, debounced by
  `CHECKPOINT_AUTO_DEBOUNCE_MS` (default 2000).
- `onEnd`: capture a full checkpoint just before the session is released.

Manual checkpoints and restore work on any live session, with or without these options.

## API

All routes are under `/v1` and documented in `/documentation`.

| Method & path                                        | Body                                  | Returns                                                                                       |
| ---------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------- |
| `POST /sessions/:sessionId/checkpoints`              | `{ label? }` (optional)               | Full `Checkpoint` (manual, full capture)                                                      |
| `GET /sessions/:sessionId/checkpoints`               |                                       | `{ checkpoints: CheckpointMeta[], pendingSideEffects }`, with **no** cookie or storage values |
| `GET /sessions/:sessionId/checkpoints/:checkpointId` |                                       | Full `Checkpoint`, including `state`                                                          |
| `POST /sessions/:sessionId/restore`                  | `{ checkpointId, force?, strategy? }` | `RestoreReport`                                                                               |

Errors use `{ success: false, code, message, details? }`:

| Status | `code`                 | When                                                                                    |
| ------ | ---------------------- | --------------------------------------------------------------------------------------- |
| 404    | `checkpoint_not_found` | Unknown checkpoint for that session.                                                    |
| 409    | `checkpoint_dirty`     | Restoring a dirty checkpoint without `force`. `details.sideEffects` lists the requests. |
| 409    | `session_mismatch`     | The session is not the live session in this browser.                                    |
| 500    | `restore_failed`       | The browser could not be restored. The message says why.                                |

### Example

```bash
API=http://localhost:3000/v1
SID=$(curl -s -X POST $API/sessions -H 'content-type: application/json' \
  -d '{"checkpoints":{"auto":true}}' | jq -r .id)

# ... the agent drives the browser over CDP ...

CP=$(curl -s -X POST $API/sessions/$SID/checkpoints -H 'content-type: application/json' \
  -d '{"label":"before checkout"}' | jq -r .id)

# ... a step fails ...

curl -s -X POST $API/sessions/$SID/restore -H 'content-type: application/json' \
  -d "{\"checkpointId\":\"$CP\"}" | jq
```

A `RestoreReport` lists `restoredTabs`, `failedTabs`, `cookieDelta` (cookies after restore
minus cookies in the checkpoint, after the tabs have loaded), `missingOrigins`,
`sideEffectsNotUndone` (requests sent after the checkpoint) and `warnings`. Warnings cover a
stale checkpoint (`CHECKPOINT_STALE_MS`, default 30 min), a partial capture, a tab that landed on
a different URL (often a server-side session expiry), and a forced dirty restore.

## How restore works

`strategy: "in-place"` (default) keeps the browser process, so the fingerprint, proxy, extensions
and any connected CDP clients (your agent's Playwright/Puppeteer connection) survive:

1. Pause automatic checkpoints, close every tab except the primary one, and park it on
   `about:blank`.
2. Clear site data for every known origin (`Storage.clearDataForOrigin`), clear all cookies, and
   set the checkpoint's cookies.
3. Write localStorage and IndexedDB per origin from a helper tab. The helper navigates to
   `<origin>/__steel_checkpoint_restore__`, which is answered locally by CDP `Fetch` interception;
   everything else it would load is blocked. **The site receives no request from the helper.**
4. Re-open the checkpoint's tabs in order, restore scroll positions, and bring the active tab to
   front. sessionStorage is written by a one-shot script removed after each tab loads, so the
   site's own later writes are kept.

`strategy: "relaunch"` restarts the browser through `startSession` with the original start options,
the same fingerprint and the checkpoint as `sessionContext`, then opens the tabs. Use it when the
browser itself is in a bad state. Caveats: CDP clients are disconnected, and upstream
`sessionContext` injection re-applies the injected storage on every page load for the rest of the
session.

## Forks

Fork a session from a checkpoint into up to 5 branches, for example to try three different
choices from step 8 and keep the one that works.

| Method & path                                     | Body                                                   | Returns                                                   |
| ------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------- |
| `POST /sessions/:sessionId/fork`                  | `{ checkpointId, n (1-5), mode?, instances?, force? }` | `ForkRecord`                                              |
| `GET /sessions/:sessionId/forks`                  |                                                        | `{ forks: ForkRecord[] }`                                 |
| `GET /sessions/:sessionId/fork/:forkId`           |                                                        | `ForkRecord` (status and outcome per branch)              |
| `POST /sessions/:sessionId/fork/:branchId/start`  |                                                        | `{ fork, branch, report }` (sequential mode)              |
| `POST /sessions/:sessionId/fork/:branchId/finish` | `{ outcome: "success" or "failed", note? }`            | `{ fork, branch }`                                        |
| `POST /sessions/:sessionId/open-tabs`             | `{ tabs }`                                             | Replaces the live session's tabs (used by instance forks) |

**`mode: "sequential"`** (default) runs in this browser. The fork is a plan with N branch ids.
`start` restores the checkpoint (see _How restore works_) and tags every new checkpoint with
`branchId` and `parentId`. `finish` records the outcome. Only one branch runs at a time;
starting another while one is running returns 409 `branch_running`.

**`mode: "instances"`** runs branches in parallel on other steel-browser instances (running this
same code). For each branch it:

1. calls `POST <instance>/v1/sessions` with the checkpoint as `sessionContext` (storage re-keyed
   by origin) and this session's user agent, proxy, dimensions, timezone, ad blocking, device and
   checkpoint options;
2. calls `POST <instance>/v1/sessions/:id/open-tabs` with the checkpoint's tabs.

The fork record gives each branch's remote `sessionId`, `websocketUrl` (connect your agent here)
and `debugUrl`. A branch whose instance fails is marked `failed` with the error; the others keep
running.

Instance base URLs must be listed in **`CHECKPOINT_FORK_INSTANCES`** (comma-separated). The API
never calls an unlisted URL, so the fork route can't be used to make the server send requests to
arbitrary hosts. Without `instances` in the request, the whole allowlist is used, in order.

[`docker-compose.fork-demo.yml`](../docker-compose.fork-demo.yml) runs three instances: `steel-1`
on port 3001 (drive this one) can fork onto `steel-2` (3002) and `steel-3` (3003).

Forking a dirty checkpoint returns 409 `checkpoint_dirty` unless `force: true`, just like restore.

## The side-effect guard

Restoring browser state never undoes what a site's servers already received: orders, payments,
emails, form submissions. Checkpoints make that explicit:

- Every non-safe request is recorded and absorbed into the next checkpoint
  (`sideEffectsSincePrev`), which becomes `dirty`. Dirty stays set for the rest of that lineage.
- `POST /restore` to a dirty checkpoint returns **409 `checkpoint_dirty`** with the requests and
  the message _"Restoring browser state will not undo these requests on the site's servers."_
  Pass `force: true` to restore anyway.
- Restoring a _clean_ checkpoint is allowed even if requests were sent after it. Those are
  reported in `sideEffectsNotUndone` with a warning, because the server still saw them.

Add your own ignore patterns (URL substrings) with `CHECKPOINT_SIDE_EFFECT_IGNORE`
(comma-separated).

## Configuration

| Env var                         | Default                         | Purpose                                                                                  |
| ------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------- |
| `CHECKPOINT_DATA_DIR`           | `<os tmpdir>/steel-checkpoints` | Where checkpoints are persisted as JSON.                                                 |
| `CHECKPOINT_MAX_PER_SESSION`    | `50`                            | Cap per session. The oldest _auto_ checkpoints are evicted first; manual ones never are. |
| `CHECKPOINT_AUTO_DEBOUNCE_MS`   | `2000`                          | Debounce for automatic checkpoints.                                                      |
| `CHECKPOINT_STALE_MS`           | `1800000`                       | Age after which restore warns.                                                           |
| `CHECKPOINT_SIDE_EFFECT_IGNORE` |                                 | Extra URL substrings that are not side effects.                                          |
| `CHECKPOINT_FORK_INSTANCES`     |                                 | Base URLs of instances allowed as fork targets.                                          |

## Limitations

1. **What's captured is cookies, storage and tabs only.** Navigation history (back/forward) is not
   captured. Tabs are restored by loading their URL with `GET`, so a tab whose page was the result
   of a `POST` is reloaded as a `GET`.
2. **Full captures are slow.** A manual checkpoint reads the on-disk profile and can take up to
   20 s per source. Auto checkpoints skip that read and use a 2 s budget per source; if a source
   misses it, the checkpoint is marked `partial`.
3. **One session per process.** Restores replace the single live session's state, so
   `sequential` fork branches run one after another. Parallel branches need `instances` mode.
4. **Rewinding the browser does not undo server-side effects.** That's what the dirty guard is
   for. A clean restore can still be inconsistent with server state changed by later requests;
   `sideEffectsNotUndone` lists them.
5. **Some state can't be restored:** JavaScript heap state, half-filled forms that were never
   written to storage, server-side session expiry, rotating CSRF tokens, HTTP cache, service
   worker state and open WebSocket connections. A restored tab that lands on a different URL
   usually means the server-side session ended, and the report warns about it.
6. **sessionStorage is captured per origin, not per tab.** On restore, every tab of an origin
   gets that origin's sessionStorage.
7. **Instance forks don't carry the fingerprint.** The remote instance generates its own (the
   user agent and dimensions are forwarded). Starting a branch replaces any live session on that
   instance.
8. **Checkpoint files are not pruned.** Files in `CHECKPOINT_DATA_DIR` contain cookie values. They
   are written `0600` in `0700` directories, but nothing deletes them; clean the directory up
   yourself.

## Security

- `GET .../checkpoints/:id` returns cookie and storage values, exactly like the existing
  `GET /v1/sessions/:id/context`. The list route never includes values.
- Checkpoint routes have the same (lack of) authentication as the rest of the API. **Ports 3000
  (API) and 9223 (CDP) are unauthenticated by default**, so don't expose them publicly.
