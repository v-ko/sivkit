# sivkit Phase A1: Dynamic WebRTC data channels in `PeerLink`

Implementation of the `sivkit` half of Phase A1 from `vii-assistant/planning-docs/agent-hosts-and-chat-ui-plan.md` (the `vii-assistant` desktop relay routing follows once Phase 1 freezes in `vii-assistant`).

## Purpose

Allow `sivkit/peers` callers (such as Vii's per-session `chat:<id>` stores or Pamet's per-project stores) to open and close named `RTCDataChannel`s on demand over an existing WebRTC connection without SDP renegotiation, while keeping active channels alive across reconnects.

## 1. On-demand channel lifecycle in `PeerLink`

### 1.1 Channel state, `openDataChannel()`, and `closeDataChannel()`

`PeerLink` tracks live channels in `activeChannels` and on-demand channel names in `dynamicLabels` so reconnects recreate only active dynamic channels. `openDataChannel(label)` runs only on the calling side after `call()` opens at least one base channel (which establishes the SCTP association). If a live channel already exists, it returns it; if `call()` is waiting for ICE discovery, it queues the label in `dynamicLabels` and returns `null`. `closeDataChannel(label)` removes the label from both collections and closes the channel.

```review-diff
{"id": "peerlink-dynamic-open-close", "repo": "..", "file": "typescript/src/peers/peerLink.ts", "spans": [{"before": 3, "lines": 2, "after": 3, "hash": "295516a7d6b052b0"}, {"before": 3, "lines": 32, "after": 3, "hash": "ace711121ab19638"}]}
```

### 1.2 Creation in `ensureChannel()` and teardown in `detachConnection()`

`ensureChannel()` creates a channel once per label, records dynamic labels, and registers a `close` listener guarded by channel identity and connection identity. Because of that guard, a late `close` event from a replaced channel cannot clear a newly reopened channel or delete its label. `detachConnection(clearDynamic)` clears `dynamicLabels` on `close()` and on an incoming `"offer"`, and prunes any `"closing"` or `"closed"` channels before a reconnect so departing channels do not reopen.

```review-diff
{"id": "peerlink-channel-lifecycle", "repo": "..", "file": "typescript/src/peers/peerLink.ts", "spans": [{"before": 3, "lines": 2, "after": 3, "hash": "c4ca4340412b90d9"}, {"before": 3, "lines": 2, "after": 3, "hash": "8c7a61af59995f55"}, {"before": 3, "lines": 45, "after": 3, "hash": "efc9a6d61549aa07"}]}
```

### 1.3 Replaying base and dynamic channels in `call()`

`call()` passes `clearDynamic = false` to `detachConnection()` so active dynamic channels survive reconnects and explicit XMPP peer-online restarts. It stores copies of `tracks` and `channels` before ICE discovery so `openDataChannel()` can queue labels while discovery runs. Once the new `RTCPeerConnection` is ready, both base `channels` and retained `dynamicLabels` go through `ensureChannel()`, which prevents duplicate channels if an `onDataChannel` handler calls `openDataChannel()` during replay.

```review-diff
{"id": "peerlink-call-replay", "repo": "..", "file": "typescript/src/peers/peerLink.ts", "spans": [{"before": 3, "lines": 43, "after": 3, "hash": "97d39db73be204a1"}]}
```

## 2. Behavior test

File: [peers.test.ts](../typescript/src/peers/peers.test.ts) (lines 99–253)

Added one compact workflow test covering:
- Offline, answer-side (`receive("offer")`), and media-only (`call([], [])`) opens returning `null`.
- Idempotent `openDataChannel("chat:s1")` and `onDataChannel` delivery.
- Direct `channel.close()` leaving a channel in `"closing"` before connection failure (must not reopen on reconnect).
- `closeDataChannel("chat:s2")` followed by immediate reopen + late `close` event from the old channel.
- Mid-reconnect ICE-discovery open (`chat:s3`) and re-entrant `openDataChannel("chat:s2")` inside `onDataChannel` without duplicates (awaited deterministically via the emitted offer).
- Explicit `call()` restart preserving active dynamic channels and `link.close()` clearing them.

## 3. Review & verification

- **Subagent review (`codex` / `gpt-6.2-sol`):** Caught 5 issues in the first pass — async `channel.close()` (`"closing"`) reopening on reconnect, explicit `call()` clearing dynamic labels on XMPP peer-online, answer-side and media-only (no-SCTP) opens, and re-entrant `openDataChannel` duplication inside `onDataChannel`. All 5 were fixed and covered by the workflow test.
- **Checks run:**
  - `npx jest src/peers/peers.test.ts` — 3/3 passed.
  - `npm run build` (`tsc`) — clean exit 0.

## Suggested commit message

```
peers: support dynamic on-demand data channels in PeerLink
```
