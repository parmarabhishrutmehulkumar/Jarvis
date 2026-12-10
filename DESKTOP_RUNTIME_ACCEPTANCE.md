# OPHION desktop runtime repair and acceptance

9 December 2026 · Windows 11 Home build 26300 · signed-in interactive session 1

## Confirmed causes

- The baseline backend listened on port 3000 and the Python companion on 8765. Both shared the interactive session with Explorer, authentication succeeded, and the tray still displayed “Service unavailable.” The startup sequence, retry and status reporting have been revised. The earlier reported companion disappearance could not be reproduced from the retained logs.
- A later tray quit reproduced a separate shutdown failure. Electron and the backend exited while Python retained its listener. The quit handler now asks the authenticated backend to shut the companion down before Electron disconnects. The earlier worker was stopped through the same authenticated companion lifecycle endpoint.
- The existing minimize handler required a process name, title or handle. The active-window request failed with an empty target while the companion could identify the foreground window.
- Application launch verified a process and returned before observing a foreground window. It had no explicit background mode. Existing app switching already used application identity and foreground read-back.
- UI Automation clicks required an Invoke pattern unless the caller supplied special fallback coordinates. The app exposed no shared cursor observation or movement. Text entry required a named control and writable Value pattern. A focused Notepad editor can be addressed with an empty Automation ID, and native Unicode insertion now serves controls that need keyboard input.
- The orb renderer exposed resize and visibility. Movement depended on Chromium's drag region. Its pointer capture now drives application-owned Electron bounds.
- Metadata search and installed DigUp retrieval both answered authenticated queries. No DigUp installation or migration was needed. Coverage can be partial. Local commands retry discovery and report connection or registration errors. The earlier search-unavailable response was not reproduced.
- The planner recorded declared dependencies and could continue without checking their execution state. It now requires verified prerequisites and can check for an expected new accessible control after a dispatched action.

## Execution and authorization

The existing Node registry remains the shared execution boundary for provider tools, local commands, Command Center, routines and agent plans. The companion applies native permissions, cancellation and audit logging. Electron owns the orb and native dashboard through a governed capability and private child-process IPC. Gemini Live, Gemini text, Groq, memory, the file catalog, DigUp and the wake-word service retain their established routes.

Native windows and controls are resolved before execution. Physical operations use a shared worker lock, foreground and hit-test checks, bounded waits and cancellation. Pointer observations bind window, session, bounds and cursor position, expire after 20 seconds and are consumed once. Win32 coordinates use physical pixels and Electron orb coordinates use device-independent pixels. A declared UI postcondition can verify a dispatch when its exact accessible label was absent before the action and appears once afterward. Independent read-back can also verify application effects.

Pointer observation and motion and reversible window state operations run through the request's existing authorization. Clicks, text changes, browser interaction and actions with uncertain consequences retain approval gates. The companion ignores a bare approval flag. Native mode uses a per-launch delegation key for a previously approved backend request. Standalone companion confirmation records retain the originating context. Capture and cloud visual disclosure remain separately gated. Password fields, recognized command execution surfaces, and higher-integrity or inaccessible targets are blocked or reported by their respective checks.

## Capability availability

| Capability | Status and scope |
| --- | --- |
| Companion lifecycle and discovery | Authenticated, runtime available in session 1, protocol 1.1.0. Native restart and reconnect verified. |
| Window state, geometry and switching | Registered and physically verified for the fixture window. Snap, multiple displays and modal detection are implemented and physically unverified. |
| UI Automation | Registered. Calculator read-back verified semantic click effects. Notepad focused editor resolved without an Automation ID. |
| Native pointer | Registered. Movement, left click, stale-reference rejection and cancellation physically verified. Right click, double click, wheel and drag implemented and individually unverified. Persistent standalone button holds are unsupported. |
| Text and key input | Registered. Semantic replacement and native Unicode insertion physically verified. Other shortcuts, Office and integrated editors remain unverified. |
| App launch | Registered. Foreground Notepad launch verified. Windows let Calculator take focus during a background launch, and OPHION surfaced that outcome. Background preservation is best-effort. |
| Shell handoff | Explorer's actual folder and foreground window verified. Generic file and default-browser handoffs report dispatch when the application effect is unavailable. |
| Screen and OCR | Policy-gated active-window capture and Windows OCR physically verified in an isolated companion. Cloud visual disclosure and mixed-DPI captures were not exercised. |
| OPHION interface | Governed positioning, show and hide and pointer drag physically verified. Native dashboard opened from the tray. Dashboard minimize/restore, topmost settings and additional monitor positioning remain physically unverified. |
| Filesystem and DigUp | Authorized search, file references and exact document read-back physically verified. The installed DigUp adapter answered a live hybrid query and passed the installed-provider fixture test. |
| Browser | Existing Brave tab enumeration and managed Chromium navigation and DOM clicking physically verified. |
| Typed, agents and voice | Typed dashboard local execution physically verified. Provider-facing tool paths have automated coverage. Physical wake-word, microphone voice parity, and arbitrary model-planned desktop workflows remain unverified. |

## Physical acceptance log

| Initial observed state | Selected capability | Execution and final observed state |
| --- | --- | --- |
| Notepad closed, another app foreground | win_launch_app, foreground | Notepad opened and Windows reported its handle in the foreground. |
| Notepad editor focused and empty | win_ui_type | ValuePattern returned the English, Hindi, Gujarati and emoji fixture exactly. A later native Unicode insertion returned the updated document through UI Automation. |
| Notepad restored at (78, 78) | win_focus_window | Maximize and restore passed Win32 read-back. Moved to (90, 130) and resized to 640 × 420. Active-window minimize set IsIconic. |
| Notepad minimized | win_switch_app | Restored the same handle and observed it in the foreground. |
| Notepad foreground, Calculator closed | win_launch_app, background | Calculator opened and took focus. The background clause failed verification and the engine reported the loss of focus preservation. |
| Calculator at 0, pointer at (1045, 228) | win_pointer and win_inspect_ui_tree | Cursor reached the observed Digit 7 center (983, 617). Reuse of the observation failed. An unsigned approval flag did not click. The approved native click changed the display to 7. |
| Calculator at 7 | win_ui_click and win_inspect_ui_tree | Semantic invocation was dispatched. The independent UI Automation read-back showed 73. |
| Notepad foreground with pointer hover in progress | Companion cancellation endpoint | Cancellation acknowledged and the hover returned CANCELLED. |
| Orb at (116, 329), another app foreground | Renderer-to-Electron drag | Orb moved to (241, 399), saved those bounds and did not acquire foreground focus. |
| Orb hidden with saved position | Typed OPHION interface command | Show, move to top right and hide passed through the governed tool. Windows observed visible bounds (1440, 0, 1920, 480) and then a hidden window. A typed coordinate request restored the original saved position (116, 329). |
| Authorized Downloads fixture, Explorer on another folder | Metadata search → folder reference → Explorer → file reference → document read | Explorer displayed the exact fixture folder and read-back matched all 24 fixture characters. After the shell verification change, a second trial matched Explorer's shell handle and foreground path. |
| Typed dashboard local request | Find the file named … | SSE reported tool_call, tool_result and COMPLETED from local-windows-control. |
| Notepad fixture foreground | Approved local capture and OCR | MSS captured a 640 × 420 region. Windows OCR recognized 90 characters. |
| Existing Brave window | win_user_browser_tabs | UI Automation enumerated four tabs without changing them. |
| Managed browser at public Python documentation | win_browser_navigate and approved win_browser_interact | A unique Tutorial link changed the page URL to the tutorial. The browser result verified that transition. |
| Production ports active | Native tray restart and quit | The companion restarted with a new PID and reauthenticated. After the explicit shutdown repair, Quit released both loopback ports, the Python worker exited, and the companion logged application shutdown complete. |

## Verification, resources and operation

- TypeScript checking and the production build passed. The regression suites passed 88 TypeScript tests and 44 Python tests, including the installed DigUp fixture. One Python run returned zero items in the DigUp projection fixture. The targeted DigUp suite and the subsequent full Python run both passed. The frontend build reports a bundle-size advisory, and Python reports a TestClient dependency deprecation advisory.
- One running-session snapshot showed about 141 MiB working set for the Node backend child and 268 MiB for the Python companion child. The companion had about 1,190 MiB private committed memory at that instant. The live DigUp query sampled about 344 MiB peak worker RSS and roughly 1.5 seconds of query time for a bounded 400-file projection. These are snapshots. A full process-tree and idle baseline were not collected.
- Start from the repository in the interactive Windows session with **npm.cmd run build** and **npm.cmd run desktop**. The tray offers show/hide, dashboard, execution stop, companion restart and Quit OPHION. Quit shuts down the owned services. Listening pause and resume are separate from execution cancellation.
- The physical harness exercised the real Windows desktop. Screen policy changes occurred in an isolated companion. Local typed acceptance used the production Electron app with paid provider keys suppressed. No paid API was called.
- The final normal launch restored the user's configured providers and returned OPHION to standby. The companion authenticated on port 8765, its wake-word engine reported ready and owned the microphone, and the isolated acceptance listener was closed.
- Arbitrary model-planned objectives, mixed DPI and negative-coordinate monitors, Office and custom interfaces, generalized vision grounding and end-to-end physical voice are still open acceptance items. Windows foreground restrictions, secure desktops and limited accessibility providers remain operating constraints.

## Files changed

- Electron and UI — desktop/main.cjs, desktop/preload.cjs, src/components/NativeOrb.tsx, src/index.css
- Backend — server.ts, server/agent/desktopInterface.ts, server/agent/orchestrator.ts, server/agent/registry.ts, server/agent/types.ts, server/agent/windowsIntent.ts, server/commands/center.ts, server/companion/client.ts
- Companion runtime — windows-companion/app/main.py, windows-companion/app/audit_db.py
- Native capabilities under windows-companion/app/capabilities/ — apps.py, browser.py, browser_automation.py, desktop_input.py, environment.py, filesystem.py, gui_automation.py, pointer.py, registry.py, schemas.py, shell_launch.py, window_geometry.py, windows_ui.py
- Regression coverage — windows-companion/tests/test_companion.py, windows-companion/tests/test_filesystem_intelligence.py
