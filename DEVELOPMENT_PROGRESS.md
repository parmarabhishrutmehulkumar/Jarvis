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
# Windows capability continuation

## Recovered state

- The stable base was `aa09ae4`. The next agent had already added the application inventory, target-aware GUI handlers, real-browser tab handling, initial system controls, and all six Python registry entries and imports. The `win_system` permission existed on the TypeScript side, but the Companion bridge did not recognize it. The system handlers and several target-verification paths still required fixes.
- `c0c67dd` is the rollback checkpoint for the seven in-progress source files. The existing tracked runtime changes in `data/` were excluded from both checkpoints. The test runs used temporary storage.

## Completed capabilities

The Windows Companion remains on protocol `1.1.0` and now advertises **42 capabilities**. The six additions appear in authenticated capability discovery, the Node registry, text planning tools, and Gemini function declarations. The discovery payload includes their result schemas.

| Capability | Permission | Risk and confirmation |
| --- | --- | --- |
| `win_switch_app` | `win_apps` | Medium. Resolves the application and verifies the target window. |
| `win_close_app` | `win_apps` | High. Requires approval and a specific handle when multiple windows match. Sends a graceful close. |
| `win_user_browser_tabs` | `win_gui_automation` | Medium. Uses browser UI Automation on the existing window. Closing a tab requires approval and an exact title. |
| `win_volume` | `win_system` | Low. Reads the default Core Audio endpoint and verifies changes by readback. |
| `win_display_info` | `win_system` | Low, read-only. Returns monitor geometry, mode, and scaling where available. |
| `win_brightness` | `win_system` | Medium. Verifies brightness by WMI readback, including on drivers that return no COM result object. |

Discovery combines Start Menu shortcuts, App Paths, installed-program registry entries, packaged applications, execution aliases, and visible running processes. Named launches use vetted local executable or package identities. Running-process observations alone do not authorize launch. The resolver reports ambiguous names, and the cache supports explicit refresh. Text planning, provider tool dispatch, and Gemini Live reject attempts to substitute typing for tab switching. GUI handlers check the target and its window ownership. The browser tab tool never sends keystrokes and stays separate from the managed Playwright browser.

The native orb uses device-independent monitor coordinates. With no usable saved position, it centers on the monitor under the pointer. The tray's **Reset Orb Position** command centers it there and saves the position at its current size. Display changes recover off-screen bounds. Existing transparency, focus behavior, draggable positioning, and renderer animations remain in place.

## Source changes

- Desktop placement and reset live in `desktop/main.cjs`.
- The bridge, public metadata, planner, text gateway, and Live tool dispatch changed in `server/companion/client.ts`, `server/agent/{orchestrator,permissions,registry,types,windowsIntent}.ts`, and `server/{gateway,gemini,tools}.ts`. `windowsIntent.ts` is new. The Live change is limited to tool routing and access to the current request text.
- Companion changes are in `windows-companion/app/capabilities/{apps,browser_automation,gui_automation,registry,schemas,system_control}.py`. `system_control.py` was created during the interrupted session. The Windows Python requirements and hash lock now declare the pinned Core Audio binding.
- Regression coverage is in `tests/{nativeOrbPosition,windowsControlIntent}.test.ts` and `windows-companion/tests/{test_companion,test_windows_controls}.py`. The README files describe the 42-capability Companion.

## Verification and remaining limits

- **Automated**. 65 Node tests passed with one test file running at a time and a fresh temporary store. The initial parallel run had two failures in existing memory and skill suites. A fresh retry of that earlier revision passed. The final sequential suite covered storage, voice scheduling, approval governance, tab-vs-typing dispatch, and orb geometry. 24 Python tests passed with temporary SQLite storage. TypeScript and the Vite production build passed. Vite still reports a large client chunk, and pytest reports an upstream Starlette deprecation warning.
- **Real loopback integration**. A locally launched Companion with temporary SQLite storage authenticated the Node client and advertised protocol `1.1.0` and all 42 capabilities. All six additions reached the text descriptors and Gemini declarations. A Gemini Live adapter function call verified real Windows volume through the bridge. This exercised the local Live tool adapter without a cloud or microphone session. The existing mocked multi-step planning and permission tests also passed.
- **Real Windows execution**. WhatsApp, Brave, and VS Code were discovered and launched through the authenticated bridge with verified process identities. Edge and ONLYOFFICE were resolved during inventory checks. The machine had no Spotify match. A disposable Brave window exposed two fixture tabs through UI Automation, selected the requested tab, and preserved the page input. Volume, display information, and brightness reads were verified. A volume write to the current level was verified. A one-point brightness change was verified and the original brightness was restored and verified.
- **Foreground and device limits**. Windows did not grant foreground activation for the attempted Brave and VS Code switches from the unattended test process. The handler reports that condition and sends no fallback input. Multiple matches require clarification. Browser builds without a reliable tab strip or target-bound close control return an explicit unsupported result. Brightness requires a supported WMI display, and writes with multiple brightness-capable displays are refused until a specific display can be selected.
- **Interactive acceptance still pending**. Confirm switching between two already-open windows in the signed-in desktop session, approve and reject a harmless request in the native dialog, and use **Reset Orb Position** with the pointer on each monitor. A physical wake-word/Gemini voice session, speaker playback, and a spoken multi-app workflow were not repeated during this continuation. The user had already confirmed conversational audio before the continuation. OS setting mutation tests did not toggle the user's mute setting.

## Startup and restart

The existing Electron session was left running. To switch it to this checkpoint, choose **Quit Project X** from the tray, then from the repository root run `npm.cmd run build` and `.\windows-companion\start-all.ps1`. A previously configured installation can use its existing Python 3.11 `.venv` and provider configuration. For a clean install, follow the native setup in the root README. Use `.\windows-companion\register-startup.ps1` only when enabling launch at Windows logon is desired. The dashboard is available from **Open dashboard** in the tray.

## Windows input and UIPI investigation

The live Electron and Companion processes and the four tested top-level windows had Medium-integrity tokens (`S-1-16-8192`), elevation type Limited, elevation false, UIAccess false, and session 1 under the same user. Calculator's hosted application process was Low integrity (`S-1-16-4096`). The test confirmed that each HWND's Win32 owner PID matched the enumerated target. These tokens did not show an upward integrity boundary for input to the tested windows.

| Target | Sample HWND and owner PID | Initial result and verification after the fix |
| --- | --- | --- |
| Notepad | `462360` → `7628` | `SetForegroundWindow` initially returned zero while another window retained focus. The named editor supported writable `ValuePattern`. It accepted and read back fixture text, then restored the original buffer. After Windows granted foreground, `SendInput` inserted 2 of 2 Home events. |
| Calculator | `5704674` → `28928` | The Medium frame belonged to `ApplicationFrameHost.exe`. A child window belonged to Low-integrity PID `24956` with Calculator's AUMID. The old resolver chose `calc.exe` and found no window. The corrected resolver verified the hosted identity, invoked the numeric button, read back 7, and restored the original zero. |
| File Explorer | `7014754` → `9744` | The initial foreground request returned zero. The temporary folder window exposed real UI Automation patterns. With verified foreground and focused control, `SendInput` inserted 4 of 4 Ctrl+L events. |
| Brave | `394956` → `10180` | The initial foreground request returned zero. Typed Win32 signatures and explicit ownership checks resolved the window. UI Automation enumerated ten tabs in the existing window without injecting keyboard input. |

The reproduced refusals were foreground activation failures. In a later pass, Windows allowed activation for all four targets. Separate defects were Calculator's packaged app resolution, `uiautomation` convenience methods that hide COM failures or are missing on some control classes, and `SendKeys` calls that did not report how many events Windows inserted. OPHION now keeps these failure modes separate. A verified higher-integrity target has its own error. A zero or partial `SendInput` result stays a keyboard-event rejection even if no Win32 error code is returned.

Changes are confined to Windows capability handling, error reporting, and regression tests. Native logs include HWNDs, owner PIDs, token metadata, COM HRESULTs, and the inserted and requested keyboard event counts on failure. They omit window content and typed text. No UAC, UIPI, desktop security, elevation, wake, or conversational audio settings were changed.

## Showcase checkpoint 1 - On-demand screen intelligence

The clean starting commit is tagged `ophion-before-showcase` (`ba32ee0`). Screen analysis and Google Search grounding were partial, clipboard access was missing, context was partial, and undo covered file operations. This checkpoint extends the existing screen provider and approval path.

- `analyze_screen_multimodal` now attaches an approved in-memory screenshot to the original Gemini Live function response. The text pathway uses the same capture and policy checks with Gemini vision. Screenshots are bounded, never written by this path, and excluded from model-facing raw capture tools. No change to microphone audio or output scheduling was required.
- The companion handles the verified foreground window, its monitor, or the primary monitor in physical coordinates. It rejects a missing or changed window. The orb and dashboard show a capture indicator during the operation.
- Updated `server/{gemini,liveVisual}.ts`, `server/companion/client.ts`, agent types and starter tools, companion screenshot/registry schemas, and the React capture indicator. No new public capability was needed.
- Focused Node approval integration passed. The configured Gemini Live provider received a synthetic green image as a function response and correctly described its color on follow-up. An empty tool-completion event requires a single continuation prompt to get the initial visual answer. The fixture did not send real desktop contents. The Windows UI fixture did not receive foreground focus on its first attempt. A complete physical orb, microphone, and visual approval demo remains to be verified.
- Demo: with the intended window foreground, say **Explain what is visible in this window** and approve the one-time capture under the existing Screen Capture and Cloud Visual Disclosure policy. Follow with **What did the previous screenshot show?**.

## Showcase checkpoint 2 - Clipboard intelligence

The companion advertises 44 capabilities. `win_clipboard_read` inspects formats or reads plain Unicode text on demand. `win_clipboard_write` replaces the clipboard only for an explicit copy request and verifies readback. Both use `win_clipboard` through the existing discovery, permission, text, and Live routes. Clipboard text bypasses Companion audit rows and tool events. Detected private or credential-bearing text is blocked, and ordinary read results are labeled untrusted before cloud delivery.

- Changed the Companion clipboard module, capability registry and schemas, the Node Companion bridge and permission types, the text/Live intent guard, and their regression tests.
- 30 Python tests and the focused Node Windows intent tests passed. Actual Windows format inspection and creation of a message-only clipboard owner passed. The desktop clipboard already held data, so it was left intact. Physical clipboard write and spoken translation still require a disposable clipboard fixture.
- Demo: **Explain what I just copied**. Then say **Translate that into Gujarati and copy the result**. Use sample text only.

## Showcase checkpoint 3 - Grounded web research

`web_research` now retains only claims linked to provider-supplied HTTPS citations, with attributed excerpts and a retrieval timestamp. The tool refuses unsupported synthesis. Both text and Live surfaces forward source links to the transcript. Text run summaries receive verified research evidence. Retrieved content remains untrusted, and the handler reports provider rate limits without inventing a result.

Changed the existing starter tool, added the grounding evidence helper, wired tool-result source metadata through the text and Live routes, and rendered source links in the transcript. The focused regression passed. The real configured provider returned HTTP 429 for the public NASA fixture, so real source retrieval remains unverified in this session. Google Search's returned web-chunk schema does not provide a publication date; these results do not invent one.

Demo once quota is available: **Search the web for the latest official NASA Artemis II updates and give me the sources.** Open the transcript to inspect the links.

## Showcase checkpoint 4 - Grounded follow-ups

Verified file paths, application/window identities, visual observations, and excerpts from requested clipboard reads now enter the existing per-session observation store with timestamps and provenance. The context pack ranks them against the current request, expires stale entries, filters private observations, and refreshes desktop state when a desktop reference is stale. The planner and Live session are instructed to ask about ambiguous references and revalidate Windows targets. Raw clipboard results stay transient within a text run and are excluded from durable step output.

Changed the context adapters, retrieval, capability verification hook, text planner and gateway, and the companion's window results. The context, privacy, and Live approval regressions passed (8 focused tests). A fully spoken follow-up workflow remains a physical test.

Demo: **Open the sample report**, followed by **Open that file again**. After a verified desktop switch, try **Switch back to the previous application**.

## Showcase checkpoint 5 - Verified undo and handover

Added `win_list_undo_actions` and `win_undo_action` through the existing permission kernel and approval flow. The Companion now advertises **46 capabilities** over protocol `1.1.0`. Volumes, supported brightness settings, minimize/maximize/restore actions, file and empty-folder creation, bounded document overwrites, and eligible file moves, renames and copies use the existing SQLite journal. Records carry the original execution ID, prior state and verified resulting state. Reversal checks the target again before mutating it. Workflow rollback walks eligible steps in reverse order and marks idempotency only for steps it actually restored.

This checkpoint changes `windows-companion/app/audit_db.py`, the Companion capability modules and registry, `window_state.py`, the Node Companion bridge and agent permissions, intent, orchestration, and storage. It also hardens Live screen cancellation and prevents duplicate capture requests for the same question and target in a turn.

- Final regression results are **70 Node tests**, **31 Python tests**, TypeScript checks, and a successful Vite production build. The Vite chunk-size and upstream Starlette deprecation warnings remain.
- Authenticated loopback on the real Windows host verified protocol `1.1.0`, all 46 capability entries, both clipboard and both undo capabilities in Node text descriptors and Gemini Live declarations, actual clipboard format inspection, and exact folder rollback through the Node capability rollback hook. FastAPI integration also verified approval gating, refusal of a mismatched execution ID and refusal to delete a later-edited file.
- Actual Windows tests verified a one-shot crop distinguished two colors on a disposable window, Core Audio readback, a one-point brightness adjustment restored from the journal, and minimize/restore of an owned fixture. Gemini Live accepted a synthetic image and identified its color on follow-up. This was provider and capture verification in separate controlled tests, not an end-to-end microphone demonstration.
- Both tested Gemini Search models returned HTTP 429. No real research result was claimed. The current clipboard already held data, and Windows denied creation of an isolated window station, so the live clipboard was left intact. Physically verify copy/write with sample data, native approval clicks, spoken visual follow-ups, smooth playback and interruption, app switching, and return to standby before presenting.
- Legacy undo rows without a post-action fingerprint, modified or nonempty folder targets, large/unbacked files, sent messages, and external submissions are outside verified undo. The optional report and workflow-learning expansions were deferred.

### Restart and demonstration

From `C:\Users\ABHISHRUT\Desktop\X\Jarvis`, quit the running OPHION instance from its tray menu, then run:

```powershell
npm.cmd run build
.\windows-companion\start-all.ps1
```

Use the current credentials and environment. OPHION starts in standby. Say **Hey Jarvis** or select **Activate OPHION**. For the screen demo, enable the existing **Allow Screen Capture** and **Allow Cloud Visual Disclosure** policies and use a non-sensitive fixture. Ask **What does this window show?** and approve the request. Follow with **What color was the previous screen?**. For clipboard, copy a short public Python example, then ask **Explain what I just copied** or **Translate the clipboard content into Gujarati and copy the result**. For undo, ask **Create a folder named OPHION Demo on my Desktop** and then **Undo that folder creation**. Try web research when provider quota is available.
