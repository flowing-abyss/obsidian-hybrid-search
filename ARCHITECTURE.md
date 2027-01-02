# Architecture

Obsidian Hybrid Search reads a vault through CLI, JSON-lines IPC, and MCP.
Markdown is the source of truth; SQLite is a rebuildable index. Search never
writes to the user's notes.

## Source map

`src/cli.ts` and `src/server.ts` are executable entry points. Other source files
belong to an owner below; put new files beside the behavior they extend.

| Directory     | Responsibility                                                            |
| ------------- | ------------------------------------------------------------------------- |
| `transports/` | CLI and MCP commands, IPC, input routing, responses, and server lifecycle |
| `search/`     | Retrieval, ranking, note reads, and result caching                        |
| `indexing/`   | Indexing queue, watcher reconciliation, and embedding work                |
| `content/`    | Document extraction, links, chunking, tokens, and text normalization      |
| `inference/`  | Embedding providers, reranking, model sessions, and device selection      |
| `storage/`    | SQLite lifecycle, schema, queries, transactions, and index generation     |
| `vault/`      | Vault discovery and file selection                                        |
| `contracts/`  | Shared input schemas and filter semantics                                 |
| `runtime/`    | Environment configuration, local process state, and native recovery       |

## Dependency boundaries

Transports call search and indexing; neither service imports the other. Both use
storage operations and model adapters. Only storage acquires raw SQLite handles.
Storage does not call search, indexing, or inference. Model adapters receive text
and do not know about vaults or transport requests.

Content parsing does not access storage or run models. Note extraction and text
normalization are pure. Shared contracts depend only on normalization; runtime
helpers do not depend on application services. Vault discovery may read the index
locator, while file selection stays independent of indexing.

## State and contracts

Resolve the vault before opening its database. The connection, indexing queue,
watcher, and model sessions belong to the process and are closed on shutdown.
Search caches follow local index generation and database versions. Tests isolate
vault-bound modules; keep the module-isolation setup.

Preserve NFD paths, source offsets, filter semantics, and note identity across all
transports. FTS tables are maintained by database triggers. Failed indexing must
remain observable and preserve a valid prior index; incompatible embeddings must
not be mixed or silently erase it. CLI output, IPC requests, and MCP schemas are
public contracts. Route new options through every applicable transport.

## Indexed documents

`DocumentSource` pairs a stable path and a source version with an extractor.
`markdownDocument` separates YAML, filters the body and supplies segments,
headings and unresolved link targets. A segment addresses UTF-16 offsets in
the searchable projection. Its location in the original can use disjoint
ranges, a page or a region. Extraction failure rejects the operation. Only
an explicit successful extraction can publish an empty document.

`preparePublication` and `prepareDocument` own cancellation, token budgets,
input preparation, provider retries and accepted leaf coordinates. Reuse
requires a matching model, endpoint, dimension, source and projection, the
same accepted fragments, and a digest over the ordered model inputs.
`publishDocument` uses the ordinary lease and transaction. Full rebuilds
stage the projection once per document in connection-local TEMP tables.
They resolve the catalog without loading all projections into JS, check the
file snapshots and replace the active set in one guarded transaction.

### Storage lifetime

| Data                                                | Consumer and limit                                                                                                                                                                  |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Path, title, aliases, tags, YAML and indexed fields | Identity, filtering, scoring and explicit reads. Limited to source metadata.                                                                                                        |
| Link destinations and URLs                          | Graph traversal and repair. Keep actual edges and at most 8192 UTF-16 units of serialized unresolved targets per document. Re-extract larger catalogs from the verified projection. |
| Heading breadcrumbs                                 | Section previews. Entries longer than 128 units use projection ranges.                                                                                                              |
| Excerpt                                             | Fallback from the published projection, at most 300 units and half the body.                                                                                                        |
| Terms, positions, vectors, digests and ranges       | Retrieval and provenance, proportional to tokens, accepted fragments and retained spans.                                                                                            |

These rows belong to the published version until replacement or deletion.
The index contains searchable words and metadata and must be protected as
private data. Free SQLite pages and old backups can outlive a logical delete.
A rebuild temporarily needs space for staging, the active DB and its WAL.

The FTS5 triggers own document-level scoring and fuzzy-title maintenance.
The writer supplies the projection to the insert/update trigger only during
a synchronous write. Contentless deletion handles disappearance of the old
source. A private in-memory FTS5 index reuses positions for at most 128
entries within a 2 Mi-unit input budget. Its external-content view exposes a
verified projection only while rendering a selected row. Closing the main
connection closes this index.

Search resolves the winning fragments after ranking or before reranking.
It checks both the source and projected digests on file reads. Within a
request, consumers share the same projection. To coalesce rapid successive
queries, verified projections also live in process RAM for a two-second
batch, bounded by 32 entries, 256 Ki units per file and 2 Mi units in total.
Reuse checks the path, file identity, size, modification and change times,
and both index digests. Nothing is written to a neighboring cache. Missing,
unreadable or changed files retain the published rank and bounded fallback
without a stale match anchor. Explicit reads still open the current original.

The vector reader in `storage/search-queries.ts` prefilters eligible chunk IDs,
batches source vectors, and groups by document. A saturated window that
cannot certify enough distinct documents or break a boundary tie triggers
an exact L2 scan over the eligible set. A narrow filter can still require
many chunk IDs. The similarity scale and query/document prefixes are shared
by all transports.

### Schema transition and rollback

Use the canonical `.obsidian-hybrid-search.db` beside its vault. Its directory
wins over a stale saved path for discovery and explicit `--db`. An explicit
vault environment variable still wins. Separately named locators retain
their existing behavior. For a move, stop writers and copy a consistent
SQLite backup with the matching files. Never copy a live DB without the WAL.

Before upgrading, stop all clients and back up the index with SQLite's backup
API or the shell's `.backup`. Normal opening rejects legacy data with an
instruction to run `ohs reindex --force` from the vault. Only that full request
can replace the old schema. Failure before commit leaves the old generation
available to its original binary. Retry after correcting the source or
provider and allowing any dead writer's lease to expire. To roll back after
commit, stop clients, set aside the entire new database family and restore
the backup with the old binary. Keep any later Markdown edits and reindex
them with the restored version.

An ordinary SQLite client can inspect metadata read-only. FTS MATCH needs
FTS5 with contentless-delete support, and vector queries need sqlite-vec.
Mutations depend on the application's functions, triggers and ownership.
Use the OHS writer for all changes.

## Extensions and checks

Keep file discovery in `vault/`, extraction in `content/`, model work in
`inference/`, and persistence in `storage/`. Markdown uses note-relative offsets.
PDF pages, book sections in reading order and Word text share the section index
and unchanged embedding reuse. A section number is internal to that index.
Only PDF exposes a page number. Books and Word use `PassageTarget` from
`contracts/documents.ts` with a native source, zero-based UTF-16 range, quote,
context and version. `search/` verifies the source before serving a bounded
text window. It does not persist complete documents for previews.

Local CLI search includes all supported formats. Protocol clients opt into
PDFs and other documents separately. Remote embedding of each group requires
its own explicit consent. Preserve these boundaries when adding file types.

[Architecture tests](test/architecture-boundaries.test.ts) enforce directory
ownership, dependency direction, and storage access with valid and rejected
fixtures. The complete verification gate also checks packaged behavior and
ranking quality; see [CONTRIBUTING.md](CONTRIBUTING.md).
