# F1 filesystem intelligence

OPHION searches authorized local storage through its existing Windows companion. The local pipeline discovers file and folder metadata across formats, keeps an index current where Windows notifications are available, and gives conversation turns bounded references to observed objects.

## Run and inspect

Use `npm.cmd run desktop` from the repository or the existing desktop launcher. Open the dashboard’s Windows folders and drives section to see detected mounts, Known Folders, granted scopes, catalog status, size, and search coverage. Choosing a Known Folder fills the grant form. The grant still requires a user action. Pictures, Music, and Videos have no additional automatic grant.

The panel can search without an AI provider. It displays paths locally and keeps coverage separate from the result count. Use the existing controls to pause, resume, cancel, refresh, clear catalog entries, exclude an authorized path, or revoke a grant. Clearing leaves the scope paused. Ordinary indexing progress stays in the dashboard.

Representative assistant requests include:

- “Find file named budget.csv.”
- “Show files in Downloads.”
- “Find PDFs in my authorized project folders that were modified this month.”
- “Group files larger than 50 MB by extension.”
- “Inspect the second result.”
- “Open the second result.”

The structured query supports combinations of query/matching mode, path or folder reference, scope, mount token, file/folder kind, extension, category, size, creation and modification ranges, attributes, availability, sort, grouping, offset and limit. Model-driven questions depend on the provider interpreting the request into this schema. Deterministic typed commands and the dashboard search have a local path. Live voice uses the existing cloud voice transport and calls the same governed tools.

## Boundaries and persistence

| Layer | Implementation |
|---|---|
| Mounts and Known Folders | `windows_storage.py` uses Win32 volume and Known Folder APIs. It reports discovered mount information separately from authorization. |
| Scoped object observations | `SecurityKernel` and `file_objects.py` authorize descendants, reject protected and unsafe targets, obtain native stat identity when supported, and distinguish local data from offline attributes. Folder listing, workspace reads, search, metadata and document inspection use scoped checks. |
| Metadata and discovery | `file_catalog.py` uses one background scan worker, small transaction batches and an on-disk queue of directories. Windows Search and bounded interactive traversal supplement catalog hits. |
| Monitoring | `file_watch.py` uses overlapped Windows directory notifications. The worker coalesces dirty parent directories, rechecks root identity, and reconciles after lost notifications or a prolonged observation gap. Windows Search availability is independent of the watcher. |
| References | The companion issues opaque, session-owned, expiring object and ordered collection references. References fail after a restart, revoked or changed access, replacement, or a path move. Updating the same identified object can preserve metadata/open selection, while selection for document disclosure requires unchanged size and modification time. Distinct hard links remain distinct paths. |
| Tool and UI integration | The companion advertises schemas to the existing Node registry. Model-facing discovery returns bounded labels, coverage and tokens. Absolute search paths and native IDs stay local. The dashboard can display fully qualified paths locally. |
| Verification | A read or metadata observation has a distinct outcome from a dispatched Shell action. Shell dispatch is reported without claiming that an application opened the selected object. |

The catalog database is `filesystem-catalog.db` beside the companion audit database. SQLite schema 1 has `scopes`, `directories`, and `objects` tables. The catalog persists normalized and original names, type, suffix/category, size and timestamps, path/parent/scope relationships, portable native stat identity, availability, attributes, observation time, and scan membership. It does not store file bodies, content vectors, or file hashes. Capacity, granted scope rules, live identity and current attributes are rechecked against the OS and permission kernel as appropriate. Query providers do not grant authority.

`COMPANION_CATALOG_MAX_MIB` defaults to 256 MiB and accepts 16–4096. The limit applies to SQLite database pages. Temporary SQLite journal space can exceed it briefly. A closed process cannot observe intervening changes. Restart resumes queued work and reconciles previously completed roots in the background. SQLite integrity is checked when the worker starts, and the worker reports errors and permits live discovery as a fallback. Dedicated USN checkpointing, online compaction, and whole-drive scale tests remain future work. Typical watch processing uses a half-second poll of native notification events. Unwatchable scopes reconcile at a lower rate.

Coverage belongs to the observed query and is not a filesystem snapshot. Indexed-only searches and interrupted or bounded traversal report partial coverage. The response distinguishes returned, observed, and complete match counts when available. Offset pages are live and can shift if the collection changes. A displayed page keeps its own ordering for ordinal references. Parent references support navigating to a containing folder or listing siblings. Project-marker matches and similar filenames are evidence, not proof of project ownership, duplicates, or version order.

The catalog and model context are independent. References expire after 15 minutes in the companion, and Node’s latest presented collection is available for five minutes. Grant and exclusion changes invalidate cross-turn tokens. Keys, policy stores, credential directories and the Windows system root are excluded. Reparse traversal remains blocked. Cold cloud-provider placeholders implemented as reparse points may be omitted and offline directory subtrees are skipped. F1 does not hydrate remote content or add network-share access.

## Existing operations and remaining F0 work

References can be used for subtree search, folder listing, metadata, document inspection, and Shell open. Create, write, copy, move, rename and undo remain on their existing governed paths. They are not enabled through F1 references. Broader executor-bound approval receipts for mutations, complete workflow dependency enforcement and crash-safe mutation recovery are separate open issues.

The developer preset policy now controls dispatch. Document extraction uses the existing readers with input and expansion bounds. It distinguishes empty/no-text-layer, partial, unsupported, encrypted, and parsing failure where the parser can identify each outcome. It does not add PPTX, cloud-only extraction, autonomous OCR, semantic retrieval or multimodal indexing.

## Reproduction

From the repository on Windows with the existing dependencies:

```powershell
.\node_modules\.bin\tsc.cmd --noEmit --incremental false
npm.cmd run build
& .\windows-companion\.venv\Scripts\python.exe -B -m pytest -q -p no:cacheprovider windows-companion/tests
& .\windows-companion\.venv\Scripts\python.exe -B windows-companion/scripts/benchmark_filesystem.py --files 1000
```

Set `PROJECT_X_DATA_DIR` to a fresh temporary directory for the Node test process before running `npm.cmd test`. Some pre-existing tests write state when no isolated data directory is provided.

Validation uses synthetic files and isolated companion databases. Real Windows directory notifications and same-machine identity, general query combinations, authentication, exclusions, cross-session rejection, change reconciliation and restart persistence have test coverage. Second physical/removable devices, redirected or cloud-sync provider fixtures, native app open effects, real microphone/speaker voice execution, and simultaneous voice/indexing resource impact still need physical acceptance.

## Windows fixture measurements

On the ASUS TUF Gaming F17 FX707ZC4 running Windows 11 Home, with an i5-12500H, 16 logical CPUs, 15.63 GiB usable RAM, and an RTX 3050 Laptop GPU, one 1,000-file synthetic catalog run took 5.41 seconds wall time and 1.92 CPU-seconds. Sampled process RSS increased by 15.84 MiB during indexing, and the database occupied 1,261,568 bytes. Ten exact structured queries took 11.46–72.07 ms, with a 12.3 ms median. A reference resolution took 1.02 ms and a separate revalidation took 0.90 ms. A native change appeared in 401 ms. The cancellation control returned in 4.17 ms and the scope reported cancelled.

These timings include the specific fixture and workload only. The cancellation figure measures the control call, and sampled memory growth includes process initialization overhead. Whole-drive scale, steady-state idle overhead, removable-volume behavior and voice contention are unmeasured. The catalog uses no GPU inference.
## DigUp content retrieval

On Windows, the companion detects the installed DigUp 0.7.0-beta.3 helper and its local index. Start OPHION with `npm.cmd run desktop` after rebuilding. DigUp's window can stay closed. Search never starts an indexing job. Index additional locations through DigUp's own settings only after deciding which locations DigUp should index and which OPHION may access.

`win_search_files` accepts these strategies:

| Strategy | Evidence |
| --- | --- |
| `metadata` | Catalog, Windows Search and authorized traversal. Name and metadata filters retain their existing behavior. |
| `keyword` | DigUp's word search over verified, indexed files. |
| `hybrid` | DigUp query embeddings combined with keyword evidence. A busy or unavailable encoder can fall back to keywords. |
| `combined` | DigUp content search with native name and metadata candidates. Results retain each provider's provenance. |

Content searches take `contentQuery`. Add `contentKind`, an authorized folder reference or path, and metadata filters when they are known. File results include opaque references, coverage, and available relevance and location evidence. Use `includePassages` only when the user approves disclosure to the active provider. For document answers, read the verified sources and cite their names and page or time when available. `win_read_document` supports `nextCharOffset` for additional text, and `startPage` and `pageLimit` for another PDF range.

The installed helper applies its folder filter after ranking. OPHION reads the original SQLite database in read-only mode and runs the helper against a temporary database of authorized rows. It reuses the installed text encoder and existing vectors. The temporary database is bounded to 400 candidate files and 8,000 segments per search. It is removed when the request finishes. Results are always index-limited. Broad searches may need narrower folder, date, or type filters. A dedicated code index must already exist to use code retrieval.

For manual validation, ask OPHION to find a locally indexed authorized file by a distinctive description, then ask a question that requires reading it. Expect a disclosure approval before file text goes to a cloud model. Ask OPHION to open a result by its displayed number when several files match. Physical voice validation requires speaking through the Windows microphone and confirming playback.

### Windows validation

The installed helper returned three PDF hits from the existing Downloads index in 3.06 s for keyword search and 5.89 s for hybrid search. Both searches reported that the projection reached its file cap. The helper startup measured 94 ms and peak sampled helper RAM measured 33 MiB for keyword search and 347 MiB for hybrid search. The hybrid run consumed 3.25 CPU-seconds.

The isolated test indexed two authorized text documents, seven authorized images, and one out-of-scope document. Real keyword retrieval returned the authorized document, and the companion read 500 characters followed by a second section using the returned reference. It rejected the reference after the fixture file was deleted. The real hybrid image search returned the expected image. The synthetic indexing run took 6.09 s. Across that entire test, system-wide RTX memory peaked at 2,242 MiB against a 1,000 MiB baseline. This is whole-device usage across indexing and retrieval, with no per-process VRAM attribution.

Run the installed-provider test from `windows-companion` with `$env:OPHION_TEST_INSTALLED_DIGUP='1'` and `..\windows-companion\.venv\Scripts\python.exe -m pytest -q -s tests/test_digup.py`. This writes only a synthetic DigUp index in pytest's temporary fixture directory. Cloud-provider reasoning and physical voice latency were outside this test.
