# Sivkit Smoke Testing Plan

## Vision

Drive a running sivkit app (Qt Widgets, QML, Web-in-Qt-shell, or standalone Web) from an external smoke script over a debug-only localhost WebSocket, using **namespaced runtime-registered `@action` calls**, **serializable codecs**, and **path-based view-state references** — with no brittle CSS selectors and no static codegen compiler.

- **Debug-only Smoke API service (Python + TypeScript):** Active only when launched with `SIVKIT_SMOKE_PORT` (or debug flag). Hooks into registered `@action` groups, error logging, and crash/warning channels, and answers view-state queries and action calls over localhost WebSocket JSON-RPC.
- **Runtime action-boundary enforcement (no static codegen):** Instead of maintaining a two-language AST/TS-Compiler code generator, dev/test runs validate `@action` arguments at runtime against the codec + `ViewStateRef` registries. This enforces clean action boundaries, works with zero build step or generated files, and keeps action logs directly serializable for user bug-reproduction replays. *(Trade-off: action renames surface on the first smoke run instead of at compile time; if static autocomplete is ever wanted later, a ~30-line runtime stub dumper can emit `.pyi` from the registered groups without an AST compiler.)*
- **Unified wire & trace JSONL format:** Smoke scripts (`ctrl.ts.call("app.setCurrentPage", ref("root"), "page-1")`) and recorded action traces use the exact same JSON format, so a recorded bug-repro log (or VLM exploratory session) can be fed straight into `ctrl.replay("trace.jsonl")`.
- **Standalone smoke scripts with explicit checkpoint captures:** Plain scripts (e.g. `scripts/smoke.py`, no pytest) run against a temp mock project. Any unexpected Python `ERROR`, Qt/QML warning, uncaught exception, or JS error automatically fails the run. Screenshots are off by default and captured explicitly in Python via `await ctrl.capture(step_id, window=None)` (no CLI `--screenshots` flag gating; ready for visual/VLM inspection).

## View-State Tree and References

Most actions take a live view-state instance (for example `AppViewState`, `PageViewState`, or `NoteViewState`) rather than plain data. Instead of serializing full view states over the wire, the controller passes lightweight **references** resolved inside the running app.

- **Path-based addressing from a single root:** Each side registers one root view state (for example `appViewState` in TS, `AppWindowViewState` in Python). Any child view state is addressed by a dotted/keyed path from that root (for example `root`, `root.currentPageViewState`, `root.currentPageViewState.noteViewStatesById["n1"]`).
- **Forward resolution (`"$ref"` → live object):** When an action call arrives over the debug pipe, the Smoke API service replaces any `{"$ref": "..."}` argument with the live object at that path and decodes any `{"$type": "...", "value": ...}` codec values before invoking the real registered `@action`, failing fast if the path or action does not exist.
  - *TS gotcha:* MobX `ObservableMap` fails `instanceof Map` — `resolveViewStatePath` **must** check `isObservableMap(cur)` from `mobx` (in addition to `Map` / plain objects) so keyed paths like `noteViewStatesById["n1"]` resolve.
  - *Python gotcha:* Check `isinstance(cur, Mapping)` **before** `hasattr(cur, key)` so dict keys like `"items"` or `"get"` never resolve to bound `dict` methods.
- **Bounded reverse resolution (live object → `"$ref"`):** Required for recording `trace.jsonl` and for opt-in runtime serializability checks on live `@action` calls. Do **not** blindly walk the full MobX/Qt object graph on every action:
  - Only run reverse lookup when trace recording or strict boundary validation is enabled.
  - Maintain a `WeakMap<object, string>` (TS) / weak-key cache (Python) verified against forward resolution on hit; on miss, perform a bounded BFS/DFS with a `visited` set over registered view-state containers (skipping DOM/Qt widgets, stores, and functions).

## Namespaced Action Groups & Codec Registry

Neither `action.py` nor `Action.ts` maintains a global callable registry today, TS `@action` decorates prototype methods without knowing the `this` receiver, and bare action names collide across modules (e.g. `openPageProperties` in `app.ts` and `project.ts`; `new_session` in multiple `vii-assistant` modules).

- **Explicit namespaced group registration:** Apps register action containers/modules explicitly at startup:
  - TS: `registerActionGroup("app", appActions)`, `registerActionGroup("page", pageActions)` — binds `this = container` and exposes `"<group>.<method>"` for every `@action`-decorated method on the container.
  - Python: `register_action_group("app", app_actions)` (module or object instance).
  - Duplicate `<group>.<method>` registration fails fast.
- **Codec registry (`{"$type": "...", "value": ...}`):** Built-in codecs with full Python ↔ TS parity (`Point2D`, `Size`, `Rectangle`, `Color`, `Entity`, `Delta` — including `Size` decoder in Python and `Color` decoder in TS) plus app-registered codecs (for example `QPixmap`).
- **Runtime boundary check (opt-in dev/test mode):** When strict smoke mode is active, root `@action` invocations verify that every argument is a JSON primitive, resolves to a `ViewStateRef` path from `root`, or has a registered codec — failing fast on accidental DOM nodes or closures so action logs stay replayable.
- **Live introspection:** `ctrl.list_actions()` and `ctrl.dump_state("root")` expose registered `"group.action"` names and current view-state paths at runtime.

## Debug Pipe and Smoke API Service

Each running app opens its Smoke API service only when launched with a debug-pipe env var (`SIVKIT_SMOKE_PORT`).

- **One direct WebSocket transport across all four targets (no `runJavaScript` console scraping):**
  - *Python host (Qt Widgets / QML / Web-in-Qt):* Python `SmokeService` runs a localhost WebSocket server (`ws://127.0.0.1:$SIVKIT_SMOKE_PORT`, JSON-RPC commands + live event stream) and acts as the hub for both the external smoke controller and an optional embedded TS client.
  - *Python client gotcha:* Always connect to localhost with `proxy=None` in `websockets.connect(...)` so system proxy environment variables do not hang connections to `127.0.0.1`.
  - *TypeScript web app (Web-in-Qt or standalone Web):* When `SIVKIT_SMOKE_PORT` (injected via `window` in debug mode or query/env in dev) is present, TS `SmokeService` connects directly to the same localhost WebSocket (registering as the `"ts"` side) and also exposes `window.__sivkitSmoke`.
  - *Standalone Web target:* A thin Playwright launcher starts the dev server / opens the page with `SIVKIT_SMOKE_PORT`, drives it over the same `SmokeController` WS protocol (or `window.__sivkitSmoke`), and implements `ctrl.capture(step_id, window=None)` via Playwright's `context.pages`.
  - *Optional minimal UI-wiring checks (Web-in-Qt):* Qt WebEngine supports `--remote-debugging-port=<port>` (CDP), so Playwright `connectOverCDP()` can be layered selectively for a handful of real keyboard/click sanity checks without maintaining a selector-heavy suite.
- **Unified action and error capture:** Hooks root `@action` start/completion (iterating snapshots `list(_root_action_started_hooks)` / `list(_root_action_completed_hooks)` in `action.py` so a self-unregistering hook never skips the next hook), Python `logging` (`>= ERROR`), Qt `Critical`/`Fatal` messages, QML engine warnings, uncaught Python/asyncio/thread exceptions, and JS `Logger.error` / `window.onerror` / `unhandledrejection`. Any unexpected error or failed action fails the smoke run.
- **Unified JSONL trace & explicit checkpoint screenshots:** Normal runs stay in memory and write no files — they report pass/fail and print captured errors to stderr. Passing `trace_path` writes JSONL action/error records that can be replayed via `await ctrl.replay(trace_path)`. Calling `await ctrl.capture(step_id, window=None) -> dict[str, Path]` waits a short settle delay and captures all visible top-level windows (Qt `topLevelWidgets` / `topLevelWindows`, or Playwright `context.pages`), or only the matching window when `window` is specified.

## Smoke Script & Trace Example

A hybrid app (for example Pamet) drives both Python and TS sides with three verbs (`call`, `wait_state`, `capture`):

```python
import asyncio, sys, tempfile
from pathlib import Path
from sivkit.primitives import Point2D
from sivkit.testing import launch_app_smoke, ref

async def main():
    mock_project = create_mock_project(Path(tempfile.mkdtemp()))

    async with launch_app_smoke(
        [sys.executable, "-m", "pamet.desktop_app", str(mock_project)],
    ) as ctrl:
        await ctrl.wait_ready("ts")

        # Python shell action using namespaced action group + view-state reference
        await ctrl.py.call("app.open_tab", ref("root"), "http://localhost:8000")

        # TS web-app actions using namespaced groups + ViewStateRef paths + Sivkit codecs
        await ctrl.ts.call("app.setCurrentPage", ref("root"), "mock-page-1")
        await ctrl.ts.wait_state("root.currentPageViewState.page.id", equals="mock-page-1")
        await ctrl.ts.call("page.startNoteCreation", ref("root.currentPageViewState"), Point2D(100, 100))

        # Explicit checkpoint capture (all visible windows, or filter by window name/title)
        # shots = await ctrl.capture("note_editing")

asyncio.run(main())
```

Recorded trace log (`trace.jsonl`, directly replayable via `ctrl.replay()`):

```json
{"t": 1240, "side": "ts", "kind": "action", "name": "app.setCurrentPage", "args": [{"$ref": "root"}, "mock-page-1"], "ok": true, "ms": 4}
{"t": 1510, "side": "ts", "kind": "action", "name": "page.startNoteCreation", "args": [{"$ref": "root.currentPageViewState"}, {"$type": "Point2D", "value": [100, 100]}], "ok": true, "ms": 1}
{"t": 1515, "side": "py", "kind": "error", "source": "qml", "message": "TypeError: Cannot read property ..."}
```

## Phases of Implementation

Each phase is scoped to roughly 150–230 changed lines so it can be reviewed independently (~760 LOC total):

1. **Phase 1 — Action/log hooks, namespaced action groups, codecs & `ViewStateRef` resolver (~200 LOC, SivKit):**
   Return `unregister()` from root action hooks in `action.py` (iterating hook snapshots) and `Action.ts`, record `error` on `ActionState`, and add `addLogSink` in `logging.ts`. Add `register_action_group` / `registerActionGroup` (binding `this` in TS, rejecting collisions), full Py↔TS codec registry (`Point2D`, `Size`, `Rectangle`, `Color`, `Entity`, `Delta`), forward + bounded cached reverse `ViewStateRef` resolution (`isObservableMap` in TS, `Mapping`-before-`hasattr` in Python), and opt-in dev/test runtime serializability checks.
2. **Phase 2 — Python `SmokeService` WS hub, error oracle, JSONL trace/replay & `launch_app_smoke` (~230 LOC, SivKit):**
   Implement the debug-only localhost WebSocket hub (gated by `SIVKIT_SMOKE_PORT`, client connecting with `proxy=None`), unified error/action capture (Python logging, Qt messages, QML warnings, uncaught exceptions), JSONL trace writer + `ctrl.replay()`, multi-window `capture(step_id, window=None)`, `list_actions()` / `get_state()`, and `launch_app_smoke(...)` with process-group cleanup.
3. **Phase 3 — TypeScript `SmokeService` direct WS client & standalone Web Playwright adapter (~180 LOC, SivKit):**
   Implement `installSmokeService` in TS connecting directly to `ws://127.0.0.1:$SIVKIT_SMOKE_PORT` (and exposing `window.__sivkitSmoke`), with TS error hooks (`Logger.error`, `window.onerror`, `unhandledrejection`), namespaced `@action` dispatch, `ViewStateRef` resolution, and codec decoding. Add the thin standalone-Web Playwright boot + `context.pages` capture adapter (and optional CDP connect helper for Web-in-Qt keyboard/click checks).
4. **Phase 4 — End-to-end smoke scripts on workspace apps (~150 LOC, Apps):**
   Wire `pamet` (`scripts/smoke.py`) first so pre-release phases (P1.5, P2, P3) have automated desktop smoke coverage, then add standalone smoke scripts for `timeline` (Qt Widgets) and `vii-assistant` (QML).
