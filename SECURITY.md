# PROJECT X — Security Architecture & Operational Boundaries

This document outlines the security controls implemented across the **PROJECT X** Node.js backend, browser frontend, and local **Windows Companion** (`windows-companion/`).

---

## 1. Secret Management & Transport Isolation

- **Server-Side Secrets Only**: `GEMINI_API_KEY`, `GROQ_API_KEY`, and `WINDOWS_COMPANION_SECRET` live strictly in server-side environment variables and are never sent to browser clients.
- **Loopback Enforcement**: The Windows Companion rejects non-loopback bind addresses (`127.0.0.1`, `localhost`, `::1` only).
- **Session Authentication & Origin Checks**: The Node server authenticates to the companion (`POST /v1/auth/session`) using constant-time `hmac.compare_digest` verification and receives a short-lived HMAC-SHA256 Bearer token. All REST endpoints and WebSocket connections (`/v1/ws`) enforce valid Bearer tokens, strict `Origin` checks, and sliding-window rate limiting.

---

## 2. Visual Privacy & Cloud Disclosure Controls

- **Zero Continuous Streaming**: Screen capture is strictly **on-demand**; no continuous background recording or frame streaming exists.
- **Dual Opt-In Policy Gates** (`allowScreenCapture` and `allowCloudVisualDisclosure` both default to `false` in SQLite `policy_settings`):
  - Local screen capture (`win_capture_screen`) fails closed with `SCREEN_CAPTURE_DISABLED` unless explicitly enabled.
  - Cloud multimodal visual analysis (`analyze_screen_multimodal`) fails closed with `CLOUD_DISCLOSURE_DENIED` unless **both** screen capture and cloud visual disclosure are enabled.
- **No Raw Screenshot Persistence**: `sanitizeStepOutputForPersistence` strips `imageBase64` before storing agent run outputs, and the Windows Companion's SQLite audit log does not persist raw screenshot pixels.
- **Local OCR Redaction**: Extracted OCR text passes through `SecurityKernel.redact_sensitive_text` to mask API keys and env-var secret assignments before leaving the companion.

---

## 3. Sensitive App, Credential Field & Shell Protections

- **No Arbitrary Shell Execution**: Neither the Node backend nor the Windows Companion exposes `cmd.exe`, `powershell.exe`, `pwsh`, `eval`, `exec`, or dynamic code execution. Dev workspace checks (`win_run_dev_preset`) accept only a fixed preset enum (`list_scripts`, `git_status`, `npm_test`, `npm_build`, `tsc_check`, `pytest_check`).
- **Protected Sensitive Applications**: GUI automation and visual capture block windows/processes matching `DEFAULT_BLOCKED_SENSITIVE_APPS` (`1password`, `bitwarden`, `keepass`, `keepassxc`, `lastpass`, `dashlane`, `nordpass`, `roboform`, `credential manager`, `windows security`, `cmd`, `powershell`, `pwsh`, `regedit`) with `SENSITIVE_APP_BLOCKED`.
- **Credential & OTP Input Blocking**: `SecurityKernel.check_sensitive_field` rejects `IsPassword` controls and labels/window titles matching password, PIN, OTP, 2FA, secret, API key, token, CVV, card number, SSN, private key, or seed phrase patterns (`SENSITIVE_FIELD_BLOCKED`).

---

## 4. Filesystem Confinement, Overwrite Protection & Undo

- **Confined Roots**: Local file/folder capabilities operate strictly inside `Desktop`, `Documents`, `Downloads` (plus explicitly configured `COMPANION_ALLOWED_FOLDERS`).
- **Path & Link Defense**: Blocks `..` traversal, UNC network paths (`\\server\share`), drive-relative paths, Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`), symlinks, and NTFS junctions/reparse points (`REPARSE_BLOCKED`).
- **Sensitive & Executable Guards**: Blocks direct reading of `.env` files (`SENSITIVE_FILE_BLOCKED`), restricts document reads/writes to allowlisted extensions, and blocks creating or opening executables/scripts (`.exe`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.msi`, etc.).
- **Overwrite Protection & Undo Journal**: Overwriting existing files is rejected unless `overwrite: true` and explicit user confirmation is granted (`APPROVAL_REQUIRED`). File creations, overwrites (with content backup), renames, copies, and moves are recorded in SQLite `undo_journal` for rollback via `win_undo_file_action`.

---

## 5. Browser Automation & Untrusted Content Isolation

- **URL & Network Confinement**: Navigates only `https://` URLs; blocks `file:`, `javascript:`, `data:`, `localhost`, `.local`, `.internal`, and private/loopback/metadata IP ranges, with domain allowlist support.
- **No CAPTCHA / Auth Bypass**: Automated browser interaction halts immediately with `CAPTCHA_OR_AUTH_CHALLENGE` whenever CAPTCHA, human verification, or MFA prompts appear.
- **Action Confirmation Gates**: Form submissions, purchases, account mutations, and message sends require explicit user confirmation (`APPROVAL_REQUIRED`) before dispatch.
- **Prompt Injection Defense**: Both Node (`sanitizeUntrustedExternalText`) and Companion (`win_browser_read_page`, `win_read_document`) flag instruction-override patterns and wrap untrusted web/document content in passive `<<<UNTRUSTED_WEB_DATA ...>>>` / `<<<UNTRUSTED_FILE_DATA ...>>>` boundaries so models treat external text strictly as data.

---

## 6. Hosted Cloud vs. Physical Windows 11 Boundary

Inside hosted Linux containers (such as Google AI Studio Cloud Run previews), the app cannot reach a user's physical `127.0.0.1:8765` workstation loopback. Unavailable desktop actions return `CAPABILITY_UNAVAILABLE` / `WINDOWS_COMPANION_DISCONNECTED` honestly without simulating OS execution. Real UI Automation, Playwright Windows browser control, screenshots, OCR, and local file operations run exclusively when exported and paired with `windows-companion` on Windows 11.

---

## 7. Dynamic Skill Acquisition & Sandbox Boundaries (Phase 8)

Architectural review incorporated defensive governance ideas inspired by ProjectJarvisTech's [ULTRON](https://github.com/ProjectJarvisTech/ULTRON-main) capability registry pattern while tightening host confinement:

- **Static Security Analyzer & Permission Ceilings (`server/skills/validator.ts`)**: All generated skill manifests and definitions are scanned before testing. Skills are rejected (`FAILED`) if they request permissions outside `ALLOWED_RUNTIME_PERMISSIONS`, declare unapproved external dependencies, collide with `win_*` or core capabilities, contain cyclic workflow graphs, target core security/store files, reference secrets (`GEMINI_API_KEY`, `GROQ_API_KEY`, `WINDOWS_COMPANION_SECRET`), traverse directories (`../`), or contain dynamic/process execution primitives (`eval`, `new Function`, `child_process`, `subprocess`, `os.system`, `fs`, `net`, `http`, `vm`, `process.env`).
- **SHA-256 Approval Integrity Binding**: Approving a skill binds `approvedVersionHash` to a canonical JSON SHA-256 digest of its `manifest + implementation`. Editing a skill or rolling back its version immediately clears `approvedVersionHash`, removes it from `CapabilityRegistry`, and forces fresh validation and user re-approval before execution. Live execution handlers re-verify both lifecycle `status === 'ACTIVE'` and `verifySkillApprovalIntegrity` prior to every invocation.
- **Honest OS Sandbox Policy (`server/skills/sandbox.ts`)**:
  - `declarative_workflow` skills execute strictly step-by-step through `CapabilityRegistry.executeWithGovernance` (with full schema checks and per-step approval gates) and are dry-run tested inside an isolated stub `CapabilityRegistry`.
  - Dynamically generated `executable_code` is **never** executed inside the privileged Node.js process unless `verifyOsSandboxRuntime()` passes live cryptographic attestation against a loopback runner (`osSandboxAvailable: true`). Setting `PROJECT_X_VERIFIED_OS_SANDBOX=true` alone is explicitly ignored (`unavailable_awaiting_local_verification`, fail-closed).
- **Prompt-Injection Blocking (`server/skills/gapDetector.ts`, `generator.ts`)**: Objectives containing prompt-injection signals or originating from untrusted external documents/web pages (`untrustedSource: true`) are blocked (`blocked_untrusted`) from triggering autonomous skill synthesis or capability expansion.

---

## 8. Self-Healing Security Audit & Recovery Boundaries (Phase 9)

- **Hardened Fail-Closed Sandbox Attestation (`server/skills/sandbox.ts`)**:
  - Environment flag bypass prevention: `PROJECT_X_VERIFIED_OS_SANDBOX=true` NEVER authorizes `executable_code` on its own.
  - Loopback SSRF guard (`validateLoopbackSandboxEndpoint`): Rejects non-loopback sandbox endpoints so remote hosts cannot spoof sandbox runners or receive skill code payloads.
  - Live challenge-response HMAC-SHA256 (`verifyOsSandboxRuntime`): Probes `/v1/sandbox/attest` with a 24-byte random nonce and verifies timing-safe HMAC-SHA256 (`PROJECT_X_SANDBOX_ATTESTATION_SECRET >= 16 chars`), valid OS mechanism (`windows_appcontainer_jobobject`, `linux_seccomp_nsjail`, `firecracker_microvm` — rejecting weak mechanisms like `node_vm`), and mandatory confinement assertions (`noNetworkAccess && noHostFilesystemWrite && noEnvInheritance`) with a 60-second bounded TTL.
- **No Approval or Policy Bypass in Recovery (`server/recovery/*`, `server/agent/orchestrator.ts`)**:
  - `auth_or_permission`, `sandbox_unavailable`, `validation_error`, and `cancelled` errors are marked non-retryable, never open circuit breakers (`NON_TRIPPING_CATEGORIES`), and return `null` from `selectAlternativeCapability`.
  - `resumeAgentRunFromCheckpoint` refuses runs in `AWAITING_APPROVAL`.
  - `repairDynamicWorkflowSkill` blocks `REVOKED`, `executable_code`, and security-flagged skills, forbids permission escalation outside existing `requiredPermissions`, clears `approvedVersionHash`, and always requires renewed user approval (`AWAITING_APPROVAL`) before activation.

---

## 9. Always-Available Audio Privacy, Single-Instance & Non-Authentication Boundaries (Phase 10)

- **100% Local Standby Audio Processing (Zero Ambient Cloud Streaming)**: Background `"Hey Jarvis"` wake-word detection runs locally in RAM inside the Windows Companion (`windows-companion/app/lifecycle.py`) using `openWakeWord` + an RMS energy pre-gate. Raw standby microphone audio is never saved to disk or transmitted to Gemini, Groq, or external hosts unless wake activation succeeds, the browser live voice session opens, and the microphone is not muted or paused.
- **Wake-Word Activation Is Not Authentication**: Speaking `"Hey Jarvis"` (or clicking Activate in the system tray) **only** starts conversational listening. It never elevates privileges, disables confirmation gates (`APPROVAL_REQUIRED`), enables blocked privacy settings (`allowScreenCapture`, `allowCloudVisualDisclosure`), overrides sensitive-app/credential protections, or bypasses capability permission ceilings.
- **Self-Trigger Echo Suppression & Exclusive Mic Ownership**: `LifecycleCoordinator` and `AudioOwnershipManager` enforce mutually exclusive microphone leases (`companion_wake_word` vs `browser_live_audio` with cooldown delay) and suppress wake-word triggers while PROJECT X is speaking (`speech_state`) plus `postSpeechCooldownMs` afterward so assistant speech cannot self-activate actions.
- **Authenticated Loopback Lifecycle Controls & Single-Instance Guarantees**: All Companion lifecycle endpoints (`/v1/lifecycle/status`, `/v1/lifecycle/config`, `/v1/lifecycle/command`) enforce loopback binding, HMAC Bearer session authentication, strict `Origin` checks, sliding-window rate limits, and `ConfigDict(extra="forbid")` schema validation. Windows `CreateMutexW` + atomic lockfiles (`SingleInstanceLock`, `ProcessLockGuard`) prevent conflicting duplicate background instances, and `register-startup.ps1` registers Windows logon startup at `LeastPrivilege` without UAC Administrator elevation.
