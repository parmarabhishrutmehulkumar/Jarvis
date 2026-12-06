# PROJECT X — Current Architecture Audit

This document records the verified runtime architecture of **PROJECT X** prior to the **Context Engineering** phase, based on direct inspection of the codebase.

---

## 1. System Topology

PROJECT X is a full-stack TypeScript application running a single Express + WebSocket HTTP server on port `3000` (`server.ts`), serving the Vite React 19 SPA in development (`vite.middlewares`) and static `dist/` assets in production.

- **Frontend State & Orchestration**: `src/context/AssistantContext.tsx`, `src/state/assistantMachine.ts`, `src/types/assistant.ts`
- **3D Visualizer**: `src/visualizer/OrbEngine.ts`, `src/components/ParticleOrbCanvas.tsx`
- **Browser Audio Pipeline**: `src/audio/liveAudioSession.ts`
- **UI Views**: `src/components/TopBar.tsx`, `CoreOverlay.tsx`, `TranscriptDrawer.tsx`, `MemoryView.tsx`, `TasksView.tsx`, `SkillsView.tsx`, `SettingsView.tsx`
- **Backend Server & Gateways**: `server.ts`, `server/gemini.ts`, `server/gateway.ts`, `server/tools.ts`, `server/storage.ts`
- **Persistence**: Local JSON store at `data/project-x-store.json`

---

## 2. Verified Subsystems

### 2.1 Audio Capture & Playback (`src/audio/liveAudioSession.ts`, `src/context/AssistantContext.tsx`)
- **Microphone Capture**: Uses `navigator.mediaDevices.getUserMedia({ audio: true })` routed into a browser `AudioContext({ sampleRate: 16000 })` and a `ScriptProcessorNode` (4096-sample mono buffer).
- **Encoding**: `float32ToPcm16Base64` clamps samples to `[-1, 1]`, computes frame RMS (mapped to `audioInputLevelRef.current` for orb audio reactivity), converts to little-endian 16-bit PCM, and base64-encodes frames transmitted over WebSocket as `{ audio: base64 }`.
- **Playback**: `GaplessPcmPlayer` maintains a `24000 Hz` `AudioContext`, decodes base64 PCM16 via `base64Pcm16ToFloat32`, schedules sequential `AudioBufferSourceNode` segments with gapless `nextStartTime` tracking, drives `audioOutputLevelRef.current`, and fires `onPlaybackIdle` when all queued audio buffers finish.

### 2.2 Speech Recognition & Audio Transcription (`server/gemini.ts`, `server.ts`)
- **Live Voice Transcription (`/ws/live`)**: Configured with `inputAudioTranscription: {}` and `outputAudioTranscription: {}` on `gemini-4-live`. Captures user and assistant speech turns via `serverContent.inputTranscription` and `serverContent.outputTranscription`.
- **Dedicated Live Speech-to-Text (`/ws/transcribe`)**: Streams 16kHz PCM audio to `gemini-3.5-transcribe-live` (`apiVersion: 'v1beta'`) with `responseModalities: [Modality.TEXT]` and `inputAudioTranscription: { languageCodes: [] }` for automatic multilingual detection. Emits `interimTranscript` and committed `transcript` WebSocket events.
- **Pre-Recorded Audio File Transcription (`POST /api/audio/transcribe`)**: Accepts base64-encoded audio validated against `ALLOWED_AUDIO_MIME_TYPES` and runs `ai.models.generateContent` against `gemini-3.5-transcribe`.

### 2.3 LLM Routing & Gateway (`server/gateway.ts`, `server/gemini.ts`, `server/tools.ts`)
- **Text Streaming Gateway (`POST /api/assistant/stream`)**: Implemented in `executeGatewayStream` (`server/gateway.ts`) supporting:
  - **Google Gemini (`@google/genai`)**: `gemini-4-hydrogen` (`ThinkingLevel.LOW`) and `gemini-3.1-flash-lite` (`ThinkingLevel.MINIMAL`) via `ai.models.generateContentStream`.
  - **Groq (`groq-sdk`)**: `llama-3.3-70b-versatile` and `llama-3.1-8b-instant` via `groq.chat.completions.create({ stream: true })`.
  - **Multilingual System Prompt**: `buildMultilingualSystemPrompt` instructs native comprehension/generation across English, Hindi (Devanagari & Hinglish), and Gujarati (Gujarati script & Gujlish).
  - **Resilience**: Per-attempt `AbortSignal` timeouts (`requestTimeoutMs`, 5s–60s), bounded retries (`maxRetries`, 0–3) with `Retry-After` / exponential backoff on `429` or transient errors, secondary provider fallback (`enableFallback`), and in-memory token/latency telemetry (`getGatewayMetricsSummary`).
- **Structured Tool Calling (`server/tools.ts`)**: Exposes `get_current_datetime`, `list_memory_entries`, `save_memory_entry`, `list_tasks`, `create_task`, and `update_task_status` in both Gemini (`FunctionDeclaration` with `Type`) and Groq (`ChatCompletionTool`) schemas, backed by `server/storage.ts`.
- **Legacy Unary Endpoint (`POST /api/assistant/respond`)**: Retained in `server.ts` + `generateLowLatencyResponse` (`server/gemini.ts`) targeting `gemini-3.1-flash-lite`.
- **Live Voice Bidirectional Model (`/ws/live`)**: Dedicated `v1beta` `GoogleGenAI` client connecting to `gemini-4-live` via `liveAi.live.connect`.

### 2.4 Speech Synthesis (`server/gemini.ts`, `src/audio/liveAudioSession.ts`)
- **Server Native Voice**: `gemini-4-live` configured with `responseModalities: [Modality.AUDIO]` and selectable `prebuiltVoiceConfig.voiceName` (`Zephyr`, `Kore`, `Fenrir`, `Puck`, `Charon`), streaming raw 24kHz PCM chunks over `/ws/live`.
- **Optional Local Browser TTS**: When `settings.localSpeechSynthesis` is enabled on text-mode responses, `speakWithBrowserSynthesis` invokes `window.speechSynthesis` (`SpeechSynthesisUtterance`) and transitions the assistant state between `SPEAKING` and `STANDBY`.

### 2.5 Streaming & Request Lifecycle (`server.ts`, `src/context/AssistantContext.tsx`)
- **Text SSE Protocol (`POST /api/assistant/stream`)**: Emits typed Server-Sent Events (`lifecycle`, `tool_call`, `tool_result`, `delta`, `done`, `error`). The frontend reads the stream chunk-by-chunk, incrementally updates `TranscriptEntry.content`, refreshes Memory/Task lists upon `mutatedStore`, and transitions the `AssistantState` machine (`THINKING` -> `EXECUTING` -> `SPEAKING` -> `STANDBY` / `ERROR`).
- **Audio WebSocket Protocols**: Persistent JSON-framed WebSockets on `/ws/live` and `/ws/transcribe` forward real-time audio, transcripts, and playback frames.

### 2.6 Interruption Mechanisms
- **Live Voice Barge-In**: `gemini-4-live` emits `serverContent.interrupted` when the user speaks over model audio. `server/gemini.ts` forwards `{ type: 'interrupted' }` to the browser, and `AssistantContext.tsx` immediately calls `player.stopAll()`, clears playback buffers, and transitions back to `AssistantState.LISTENING`.
- **Text Stream Cancellation**: Clicking `Stop` or submitting a new prompt calls `cancelActiveRequest()` / `abortController.abort()`. `server.ts` binds `res.on('close')` (when `!res.writableEnded`) to abort `executeGatewayStream`'s `AbortController`, stopping upstream generation and recording `status: 'cancelled'` telemetry. Local `window.speechSynthesis` is also cancelled immediately via `cancelBrowserSynthesis()`.

### 2.7 Current Conversation Context Mechanism
- **Client History Window**: `AssistantContext.tsx` filters non-empty user/assistant `transcript` items and slices `.slice(-16)` verbatim into every `POST /api/assistant/stream` request.
- **Server History & Memory Injection**:
  - `server.ts` accepts up to `.slice(-20)` raw history items without filtering, relevance scoring, compression, or token counting.
  - `buildMultilingualSystemPrompt` (`server/gateway.ts`) and `handleLiveVoiceSocket` (`server/gemini.ts`) blindly inject the newest `memories.slice(0, 15)` / `memories.slice(0, 12)` from `data/project-x-store.json`.
  - Task Queue items are never included in conversation context unless the model explicitly invokes `list_tasks`.
  - Live voice sessions (`/ws/live`) receive zero prior text session turns or task state on connect and do not sync live turns back into a shared working memory store.

---

## 3. Identified Placeholders, Gaps & Incomplete Functionality

1. **No Structured Working Memory or Objective Tracking**: There is no server-side session working memory tracking the user's `currentObjective`, `activeTopic`, named entities/referents, pending follow-ups, or interrupted turn fragments. Follow-up references ("do that", "continue", "what about the task I mentioned?") rely solely on a raw trailing turn window.
2. **Naive Uncompressed Context Window**: Sending `.slice(-20)` verbatim turns and `.slice(0, 15)` memories wastes tokens on stale turns/unrelated facts, fails on long conversations (>20 turns), and has no token budget enforcement or Indic/Latin token accounting.
3. **No Dynamic Context Retrieval**: Memories, tasks, and older turns are never ranked for relevance against the active query, topic, or objective.
4. **No Privacy / Disclosure Boundary Before Cloud Dispatch**: User prompts, history, and Memory Store entries are sent raw to Google Gemini and Groq without secret detection, PII redaction, or local-only private memory isolation.
5. **No Environment Observation or Unified Tool/Execution Context Interfaces**: Tool results exist only transiently inside a single `run*StreamAttempt` call loop; no persistent `ExecutionRecord`, `EnvironmentObserver`, `PersistentMemoryProvider`, or `ToolRegistry` contracts exist for downstream Phase 3+ agents.
6. **Interrupted Turns Are Not Retained for Follow-Up**: When a user cancels a text stream or barges into voice output, the interrupted partial response is not captured in working memory to resolve "continue" or "skip that" follow-ups.
7. **Computer Automation Placeholder**: Listed in `GET /api/system/capabilities` (`id: 'computer-automation'`, `status: 'planned'`, `"Not connected in Phase 2"`). Intentionally unimplemented pending future phases.
8. **No Automated Test Suite**: `package.json` contains no `test` script or automated verification tests for contextual references, topic switching, interruptions, retention, privacy, or session reset.

---

## 4. Phase 3 Implementation: Context Engineering

The following modules now extend the audited baseline above while preserving the entire live voice, transcription, and streaming gateway pipeline:

- **`server/context/interfaces.ts`**: Defines extensible contracts for `PersistentMemoryProvider`, `EnvironmentObserver`, `ToolRegistry`, `ExecutionRecord`, `WorkingMemoryState`, `EntityBinding`, `InterruptedTurnContext`, and `TokenBudgetReport`.
- **`server/context/privacy.ts`**: Enforces a server-side cloud privacy boundary (`sanitizeForCloudProvider`, `filterCloudSafeMemories`, `filterCloudSafeObservations`, `sanitizeHistoryForCloud`), redacting runtime secrets, API keys, Bearer tokens, connection URIs, and PII while completely withholding `sensitivity: 'private'` or `[private]`/`[local-only]` items from cloud dispatch.
- **`server/context/retrieval.ts`**: Implements multilingual tokenization (`estimateTokens` weighted for Latin + Devanagari/Gujarati scripts), `detectLanguageProfile`, `analyzeTopicAndObjective` (supporting follow-up references, anaphora, and topic switching), rolling turn compression (`compressTurnSummary`), and budgeted context assembly (`assembleEngineeredContext`).
- **`server/context/sessionStore.ts` & `server/context/adapters.ts`**: Persists per-session working memory in `data/context-sessions.json` with `recordCompletedTurn`, `recordInterruptedTurn`, and `resetSession`, alongside concrete adapters (`JsonPersistentMemoryProvider`, `RuntimeEnvironmentObserver`, `ServerToolRegistry`).
- **Gateway, Live Voice & API Wiring**: `server/gateway.ts`, `server/gemini.ts`, `server.ts`, `src/context/AssistantContext.tsx`, `src/components/MemoryView.tsx`, and `src/components/TranscriptDrawer.tsx` are integrated via `sessionId`, SSE `context` events, `/ws/live?sessionId=...` turn/interruption syncing, and `/api/context/*` endpoints.
- **Automated Verification**: `tests/contextEngineering.test.ts` (`npm test`) tests contextual references, topic switching, interruptions, retention/compression/token budgeting, cloud privacy filtering, multilingual detection, extensible interfaces, and session reset.

---

## 5. Phase 4 Implementation: Persistent Memory & Personal Intelligence

Phase 4 layers a durable, multi-tier personal intelligence system onto the Context Engineering engine without altering the live voice, transcription, streaming gateway, or pure-black UI:

- **Memory Tiers (`server/memory/types.ts`, `server/storage.ts`, `server/context/sessionStore.ts`)**:
  - **Working & Short-Term Memory**: Active turn buffer, topic/objective bindings, entity references, recent tool executions, and interrupted turn fragments in `data/context-sessions.json`.
  - **Semantic Memory**: Durable facts, preferences, project knowledge, and standing context (`memoryType: 'semantic'`).
  - **Episodic Memory**: Past decisions, notable turn events, and completed task history (`memoryType: 'episodic'`, plus completed tasks in `data/project-x-store.json`).
  - **Procedural Memory**: Standing workflows, rules, and action checklists (`memoryType: 'procedural'`).
- **Memory Engine (`server/memory/engine.ts`)**:
  - **Relevance Retrieval**: `retrieveRelevantMemories` filters expired and superseded items, blocks `sensitivity: 'private'` items from cloud contexts, and ranks records using a weighted composite of semantic similarity (`gemini-embedding-2` cosine similarity when available + local trigram cosine similarity), multilingual lexical matching, exponential recency decay, importance/certainty weights, and project/preference affinity.
  - **Lifecycle Maintenance**: `upsertMemoryIntelligently` performs Jaccard deduplication, `conflictKey`/title conflict resolution (linking `supersedes`/`supersededBy` and protecting `confirmed` user facts from silent overwrite by `inferred` auto-extractions), and `runMemoryMaintenance` prunes expired items.
  - **Compression & Epistemic Grounding**: `formatCompressedMemoriesForPrompt` fits ranked memories into the context token budget with explicit `[CONFIRMED · ...]` vs `[INFERRED (xx%) · ...]` tags so the LLM distinguishes remembered facts from uncertain inferences.
  - **Telemetry**: Tracks retrieval count, retrieval latency (`lastRetrievalLatencyMs`, `avgRetrievalLatencyMs`), token usage (`lastMemoryTokensUsed`, `totalMemoryTokensServed`), deduplications, conflicts resolved, auto-extractions, and pruned expirations.
- **Explicit Commands & Selective Auto-Extraction (`server/memory/extractor.ts`)**:
  - Supports multilingual `remember` / `forget` commands (English, Hindi, Hinglish, Gujarati, Gujlish). `remember [private] ...` executes 100% locally and never dispatches private text to cloud providers.
  - `extractLongTermMemoriesFromTurn` selectively extracts preferences, project knowledge, decisions, and procedures as `confidence: 'inferred'` when `settings.autoExtractMemory` is enabled, skipping small talk, secrets, and `[private]` inputs.
- **Tool Calling & REST Controls (`server/tools.ts`, `server.ts`, `src/components/MemoryView.tsx`)**:
  - Structured tools include `list_memory_entries`, `save_memory_entry`, `update_memory_entry`, and `forget_memory_entry`.
  - REST endpoints (`/api/memory`, `/api/memory/search`, `/api/memory/:id`, `/api/memory/export`, `/api/memory/import`, `/api/memory/maintenance`, `/api/memory/metrics`) power live search, inspection, inline editing, JSON export/import, and maintenance.
- **Storage Boundary (`server/memory/storageAdapter.ts`)**:
  - **Active in Current Runtime**: Atomic local JSON persistence (`LocalJsonDurableStorageAdapter` writing `data/project-x-store.json` via temp-file + rename) survives application and server restarts.
  - **Future Windows Companion Integration**: `DurableMemoryStorageInterface` and `ProjectXMemoryExportBundle` (`schemaVersion: '1.0'`) define the portable export/import contract; live Windows OS/desktop companion synchronization is not yet connected (`windowsCompanionConnected: false`).

---

## 6. Phase 5 Implementation: Agentic Intelligence & Autonomous Task Execution

Phase 5 evolves PROJECT X from a conversational assistant into an objective-driven, governed autonomous agent while preserving live voice, streaming gateway, context engineering, persistent memory, and the pure-black UI:

- **Agentic Orchestration Engine (`server/agent/orchestrator.ts`)**:
  - **Conversational vs. Actionable Intent Router (`classifyObjectiveIntent`)**: Separates ordinary multilingual dialogue from actionable tool/multi-step objectives so casual conversation stays fast and free of unnecessary tool calls.
  - **Controlled Execution Loop**: Transitions runs explicitly through `PENDING → PLANNING → EXECUTING → VERIFYING → REPLANNING (bounded) → COMPLETED | AWAITING_APPROVAL | FAILED | CANCELLED`.
  - **Context, Memory & Task Grounding**: Retrieves relevant non-private memories, active/completed Task Queue items, notes, uploaded files, and recent agent runs before planning; records verified multi-step workflows (`procedural`) and episodic outcomes when `settings.autoExtractMemory` is enabled.
  - **Bounded Recovery, Cancellation & Rollback**: Supports single-step bounded retries, up to `MAX_REPLANS = 2` adaptive recovery replanning, clean `cancelAgentRun` interruption without corrupting session/memory state, and LIFO `rollbackAgentRun` for reversible actions.
- **Dynamic Capability Registry (`server/agent/registry.ts`, `server/tools.ts`)**:
  - Centralizes tool metadata (`inputSchema`, `outputDescription`, `requiredPermissions`, `riskLevel`, `availability`, `timeoutMs`, `mutating`, `verifyResult`, `rollback`) and dynamically compiles provider-native tool schemas for Google Gemini (`FunctionDeclaration`), Groq (`ChatCompletionTool`), and Gemini Live Voice (`gemini-4-live` via `executeLiveVoiceToolCalls`).
- **Deterministic Permission & Security Kernel (`server/agent/permissions.ts`)**:
  - Enforces strict argument schema validation (`INVALID_ARGUMENTS`), runtime permission allowlists (`ALLOWED_RUNTIME_PERMISSIONS`), timeout limits, no arbitrary shell or `eval` execution, and mandatory `AWAITING_APPROVAL` pausing for destructive/high-risk mutations (`delete_task`, `delete_note`, autonomous `forget_memory_entry`).
  - Neutralizes prompt injection in uploaded files and web research outputs via `detectPromptInjectionSignals` and `sanitizeUntrustedExternalText` (`<<<UNTRUSTED_DATA ...>>>` passive delimiters).
- **Starter Capabilities (`server/agent/starterTools.ts`) & APIs (`server.ts`)**:
  - Workspace Notes (`create_note`, `list_notes`, `update_note`, `delete_note` + `/api/notes`).
  - Memory & Task Queue tools (`list_memory_entries`, `save_memory_entry`, `update_memory_entry`, `forget_memory_entry`, `list_tasks`, `create_task`, `update_task_status`, `delete_task`).
  - Safe Recursive-Descent Math Evaluator (`calculate_expression` — pure TypeScript parser, zero `eval`).
  - Downloadable Document Generation (`generate_document` for `md`, `txt`, `json`, `csv` served with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff` at `/api/documents/:id/download`).
  - Isolated Workspace File Processing (`list_uploaded_files`, `process_uploaded_file` + `/api/files/upload`).
  - Grounded Web Research (`web_research` via `@google/genai` `googleSearch` grounding with source citations).
  - Live Application State (`get_application_state`).
- **Future Local Windows Companion Boundary (`windows_companion_action`, `WINDOWS_COMPANION_SPEC`)**:
  - **Implemented in Web Runtime**: All workspace, memory, math, document generation, file inspection, and grounded web research capabilities operate natively on the Node.js server.
  - **Requires Future Local Windows Integration**: Native desktop application launching (`launch_application`), unrestricted local Windows filesystem access (`read_local_file`), OS hardware telemetry (`system_telemetry`), and Windows clipboard/toast control (`os_clipboard_or_notification`) are documented in `GET /api/capabilities/registry` (`availability: 'companion_required'`) and deterministically return `CAPABILITY_UNAVAILABLE` rather than simulating OS control.

---

## 7. Phase 6 Implementation: Tool-Calling Audit & Secure Windows Companion

### 7.1 Tool-Calling Lifecycle Audit & Fixes
- **Function-Response Protocol Consistency**: Audited `server/gateway.ts` (`runGeminiStreamAttempt`, `runGroqStreamAttempt`) and `server/gemini.ts` (`executeLiveVoiceToolCalls`). Normalized every model tool-response envelope to explicitly include `{ ok, verified, errorCode, summary, ...sanitizedData }` across Gemini streaming, Groq tool-calling, and `gemini-4-live` voice sessions.
- **Orchestrator Plan & Multi-Step Execution (`server/agent/orchestrator.ts`)**: Replaced unconditional static Windows rejection with a live registry probe (`registry.listCallableCapabilities().some(c => c.name.startsWith('win_'))`). When the Windows Companion is connected, `classifyObjectiveIntent` and `generateExecutionPlan` route multi-step local objectives (such as creating `Desktop\Research` and opening it in File Explorer) through verified `win_*` tools and record `'folder'` / `'windows_action'` artifacts. When disconnected (such as inside hosted cloud previews), the assistant truthfully reports `CAPABILITY_UNAVAILABLE` without simulating OS execution.
- **Live Voice Context Attribution**: `handleLiveVoiceSocket` now tracks executed `liveToolsUsed` across voice turns and stores them via `recordCompletedTurn`.

### 7.2 Independently Runnable Python Windows Companion (`windows-companion/`)
- **Transport & Auth (`app/main.py`, `app/security.py`, `app/config.py`)**: FastAPI + Uvicorn server strictly validated to bind on loopback (`127.0.0.1`, `localhost`, `::1`). Exchanges `COMPANION_SHARED_SECRET` (timing-safe `hmac.compare_digest`) at `POST /v1/auth/session` for signed HMAC-SHA256 Bearer tokens protecting REST endpoints and `/v1/ws` WebSocket events, with strict `Origin` header validation and sliding-window rate limiting (`429`).
- **Deterministic Security & Confinement Kernel**:
  - Rejects `cmd.exe`, `powershell.exe`, `pwsh`, `wscript`, `mshta`, `eval`/`exec`, and raw script execution.
  - Confines file/folder tools (`win_list_folder`, `win_create_folder`, `win_open_path`) to `Desktop`, `Documents`, `Downloads` (plus optional `COMPANION_ALLOWED_FOLDERS`), blocking `..` traversal, UNC paths, Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`), symlinks, NTFS junctions/reparse points (`FILE_ATTRIBUTE_REPARSE_POINT`), and direct opening of executables/scripts.
  - Restricts `win_open_website` to approved `https://` domains while blocking `file:`, `javascript:`, `data:`, localhost, and private/metadata IPs.
  - Persists tamper-evident execution logs, permission overrides, and pending confirmation gates in SQLite (`app/audit_db.py`) using parameterized `?` queries, and supports immediate request cancellation (`/v1/cancel/{request_id}`) plus global emergency stop (`/v1/emergency-stop`).
- **11 Verified Windows Capabilities (`app/capabilities/`)**: `win_discover_apps`, `win_launch_app`, `win_list_running_apps`, `win_is_app_running`, `win_open_website`, `win_list_folder`, `win_create_folder`, `win_open_path`, `win_system_metrics`, `win_active_window`, and `win_list_windows`.
- **Node Bridge & UI (`server/companion/client.ts`, `server.ts`, `src/`)**: `WindowsCompanionClient` authenticates server-side only (never exposing `WINDOWS_COMPANION_SECRET` to the browser), dynamically registers/unregisters `win_*` tools in `defaultCapabilityRegistry`, subscribes to `/v1/ws`, exposes `/api/companion/*` + `/api/companion/events` SSE, and drives the reactive 3D particle orb alongside permission toggles, emergency stop controls, and audit log inspection.


