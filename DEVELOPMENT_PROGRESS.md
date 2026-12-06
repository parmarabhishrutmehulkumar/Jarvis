# OPHION — Development Progress & Handover

## 1. Recovered development state

The repository was taken over mid-implementation after the previous agent's usage
limit was reached. Recovery findings:

- **Uncommitted work (now this checkpoint)**: 32 modified files and several new
  untracked files implementing the native Windows assistant: the Electron desktop
  shell (`desktop/main.cjs`, `desktop/approvalWindow.cjs`, `desktop/preload.cjs`),
  the native orb (`src/components/NativeOrb.tsx`, `src/visualizer/OrbEngine.ts`,
  `src/components/ParticleOrbCanvas.tsx`), the native approval dialog
  (`src/components/NativeApproval.tsx`, `server/agent/approval.ts`,
  `server/agent/desktopApprovals.ts`), gapless live-audio playback
  (`src/audio/liveAudioSession.ts`, `src/audio/micCaptureWorklet.js`,
  `tests/liveAudioPlayback.test.ts`), and Windows companion lifecycle updates
  (`windows-companion/*`, `server/companion/client.ts`,
  `server/context/sessionStore.ts`, `server/lifecycle/manager.ts`).
- **Nothing needed to be re-implemented**: priorities A–D below were already
  substantially built by the previous agent. The interrupted work was broken at the
  verification level, not the feature level.

## 2. Root cause found and fixed this session

**Symptom**: `npm test` reported 17 of 62 tests failing, yet every suite passed
in isolation.

**Root cause**: Node's test runner executes test files in parallel processes, and
all suites mutate the shared `data/project-x-store.json`. The previous agent had
rewritten the store persistence into a queued writer whose merge step re-used a
stale snapshot:

```ts
async function saveStore(store) {
  await queueStoreWrite((latest) => ({
    ...store,                              // <- snapshot read before the mutation
    agentRuns: latest.agentRuns,
    dynamicSkills: latest.dynamicSkills,  // <- everything else from `latest` lost
  }));
}
```

Any collection other than `agentRuns`/`dynamicSkills` written by a concurrent
process between the read and the delayed queue write was silently discarded.
Verification hooks (document presence, memory creation, skill approval state)
then failed, which cascaded into the agentic, memory, skill-acquisition and
self-healing suites.

**Fix** (`server/storage.ts`): every store mutation now goes through
`mutateStore()`, which

1. serializes writes in-process,
2. acquires a cross-process advisory lock (`data/store.lock`, stale-lock
   recovery after 15 s, token-verified release),
3. re-reads the **freshest** on-disk store inside the lock,
4. applies the mutation, and
5. writes atomically (temp file + rename with Windows EPERM/EACCES/EBUSY retry).

The stale-snapshot `saveStore` merge is gone; all ~25 CRUD functions were
converted to the fresh-read pattern. `upsertAgentRun`'s single-use approval-key
conflict check and `upsertDynamicSkill`'s stale-approval check are preserved and
now also run under the lock.

**Secondary cleanup**: earlier failed runs had left 38 test-fixture memories,
duplicate tasks/notes, skill-workflow residue, checkpoints and capability gaps in
the shared store (e.g. conflict key `project:nova:port`, `Skill Workflow: *`,
`Bank PIN` test fixture). This residue made the memory suite fail even after the
race fix. The store collections were reset (settings preserved) after verifying
every entry was test-generated; a backup was kept locally during verification and
removed after.

## 3. Verification results (this machine, this session)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | clean, 0 errors |
| `npx tsx --test tests/*.test.ts` | **62 / 62 pass** (previous reported baseline: 58; +4 new live-audio playback tests) |
| `windows-companion/.venv/Scripts/python.exe -m pytest windows-companion -q` | **16 passed** (baseline: 15) |
| `npm run build` | success (1,679 modules) |
| Runtime smoke (running native app) | Electron app live on `127.0.0.1:3000`; `/api/health` 200, `/orb` 200, `/approval` 200, `/` 200 |
| Desktop approval auth | `GET /api/desktop/approvals` without the desktop token → **403** (correct) |
| Windows Companion | `/v1/health` 200; `/v1/capabilities` 401 without session token (correct); server reports **Protocol 1.1.0 · 36 live Windows tools · configured** |

**Not verified this session** (requires physical hardware / a human):
- Real microphone capture, wake-word detection, and speech stuttering over live
  conversation. The gapless `GaplessPcmPlayer` (turn/sequence scheduling,
  underrun tracing, interruption `stopTurn`) is implemented and unit-tested, but
  acoustic behavior with real audio was not measured. Use
  `$env:OPHION_AUDIO_DIAGNOSTICS='1'` and the tray's **Open logs** to collect
  `[ophion-audio]` traces for any remaining stutter.
- Physical Windows UI Automation / Playwright interaction outcomes. The
  companion is connected with 36 tools, but no live click/type execution was
  performed from this session.
- Windows sleep/resume and mic hot-plug recovery.

## 4. Priorities status

- **A — Conversational audio stability**: Implemented (gapless PCM scheduler,
  24 kHz output scheduling with 0.12 s lead, sequence-gap and underrun tracing,
  per-turn cancellation for barge-in, mic worklet, diagnostics). Tests: 4 new
  playback tests pass. Physical acoustic verification still pending (see above).
- **B — Reliable computer control**: Bridge verified live (36 tools, protocol
  1.1.0). Agentic execution, permission gates and live-voice tool calling suites
  pass. Physical interaction verification pending.
- **C — Native floating orb**: Complete. Transparent frameless always-on-top
  window, drag repositioning, corner resize 150–500 px (default 320), size and
  position persisted to `%APPDATA%/Project X/orb-position.json`, `focusable:
  false` (no focus stealing), isolated renderer session restricted to the local
  origin.
- **D — Native approval dialog**: Complete. Auto-displayed frameless dialog
  anchored beside the orb; shows operation, parameters, consequences; Approve /
  Reject; 2-minute expiry; dismissal denies; per-request one-time key bound via
  `server/agent/approval.ts`; voice-initiated approvals await resolution and
  expire safely (`waitForVoiceApproval` in `server/gemini.ts`); the dashboard is
  no longer required for ordinary approvals (tray **Open dashboard** still
  available for history).

## 5. Security posture (unchanged / preserved)

- Generated `executable_code` skills remain **DISABLED** without the
  independently attested OS sandbox (`skill_exec_*` record stayed `DISABLED`).
- Loopback-only binding, origin and desktop-token checks, single-instance lock.
- Companion auth requires the HMAC session-token handshake (verified 401/403).
- `.env` and runtime `data/` files were excluded from the checkpoint commit.

## 6. Startup / shutdown

```powershell
# Native app (orb + tray + server + companion, single command)
npm.cmd run build
.\windows-companion\start-all.ps1          # or: npm.cmd run desktop

# Stop: tray icon -> Quit Project X  (children are shut down via parent-pid link)

# Standalone development
.\windows-companion\start.ps1              # terminal 1
npm.cmd run dev                            # terminal 2 -> http://127.0.0.1:3000

# Tests
npm.cmd test
cd windows-companion; .\.venv\Scripts\python.exe -m pytest -q
```

Note: an instance of the native app was already running during recovery; it must
be restarted (tray → Quit, then `start-all.ps1`) to pick up the storage-layer fix
made in this session.

## 7. Remaining limitations / manual verification required

1. Physical live-voice conversation test (stutter, echo, barge-in) with
   diagnostics enabled.
2. Physical companion tool execution (app launch, window switch, browser
   control) and outcome verification in the Tasks view.
3. Orb resize/position persistence across app restarts.
4. Approval dialog flow end-to-end on a real approval-gated request.
5. Windows sleep/resume and microphone unplug/replug recovery.
