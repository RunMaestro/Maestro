# SQLite Viewer: Agent Guide

The SQLite viewer opens a user's database in a file tab. The engine runs in the main process (`src/main/sqlite/`), the rules both sides share are in `src/shared/sqlite/`, and the UI is `src/renderer/components/SqliteViewer/`. Before adding a helper there, check the index below.

## Commonly-reimplemented functions: SQLite viewer

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Main process: stores, persistence, platform

- **Telling a person SQLite found the database busy:** `isSqliteBusyError()` in `src/shared/sqliteErrors.ts`; `reportSqliteBusy()`, `describeSqliteBusy()`, `sqliteBusyMessage()` in `src/main/sqlite/sqlite-connection.ts`
- **Whether a file is really a SQLite database:** `hasSqliteHeader()`, `isSqliteCandidateFile()`, `isSqlitePreviewMarker()` in `src/shared/sqlite/preview.ts`; `isSqliteDatabaseFile()` in `src/main/sqlite/sqlite-detect.ts`
- **Opening a user's SQLite database to read it:** `openSqliteDatabase()`, `getSqliteDatabase()`, `closeAllSqliteDatabases()` in `src/main/sqlite/sqlite-database.ts`; a second connection via `openReadOnlySqliteConnection()` in `src/main/sqlite/sqlite-connection.ts`
- **A SQLite database's header facts and integrity check:** `readSqliteDatabaseSummary()` in `src/main/sqlite/sqlite-summary.ts`; `checkSqliteIntegrity()` in `src/main/sqlite/sqlite-integrity.ts`; `sqliteSummaryFacts()`, `formatSqliteIntegrity()` in `src/shared/sqlite/summary.ts`
- **Listing a SQLite database's tables, views, indexes, and triggers:** `listSqliteObjects()`, `readSqliteObjectStats()`, `readAllSqliteObjectStats()` in `src/main/sqlite/sqlite-objects.ts`; `groupSqliteObjects()`, `formatSqliteRowCount()` in `src/shared/sqlite/objects.ts`
- **Putting a table or column name into SQLite SQL text:** `quoteSqliteIdentifier()`, `sqliteIdentifierForSql()`, `isSqliteKeyword()` in `src/shared/sqlite/sql.ts`
- **Reading a window of a SQLite table's rows (LIMIT/OFFSET, server-side sort):** `readSqliteRows()` in `src/main/sqlite/sqlite-rows.ts`; `formatSqliteCell()`, `formatSqliteRecordValue()` in `src/shared/sqlite/cells.ts`
- **Counting a SQLite table's rows (a converging count):** `countSqliteRows()`, `countAllSqliteRows()` in `src/main/sqlite/sqlite-count.ts`; `sqliteConvergingRowTotal()` in `src/shared/sqlite/objects.ts`
- **Filtering a SQLite table's rows (a parameterised WHERE):** `buildSqliteFilter()`, `compileSqliteFilter()`, `sqliteRegexpTest()` in `src/shared/sqlite/filter.ts`
- **Reading a SQLite object's columns, keys, and CREATE SQL:** `readSqliteObjectSchema()`, `readSqliteColumnCatalog()` in `src/main/sqlite/sqlite-schema.ts`; `sqliteColumnAffinity()`, `formatSqliteForeignKey()` in `src/shared/sqlite/schema.ts`
- **Saving a SQLite BLOB to a file:** `saveSqliteBlob()`, `readSqliteBlob()` in `src/main/sqlite/sqlite-blob.ts`; `formatSqliteBlobHex()`, `sqliteBlobFileName()` in `src/shared/sqlite/cells.ts`
- **Whether a tab may write to a SQLite database (the "Enable editing" unlock):** `enableSqliteEditing()`, `disableSqliteEditing()`, `requireSqliteEditing()` in `src/main/sqlite/sqlite-editing.ts`
- **Starting a write to a SQLite database (backup before the first write):** `beginSqliteWrite()`, `beginSqliteWorkerWrite()` in `src/main/sqlite/sqlite-editing.ts`; `ensureSqliteBackup()`, `sqliteBackupPath()` in `src/main/sqlite/sqlite-backup.ts`
- **Whether a SQLite table's rows can be edited, and how an edit names a row:** `resolveSqliteEditability()`, `reachableRowidAlias()`, `sqliteRowKeyCondition()` in `src/main/sqlite/sqlite-identity.ts`; `formatSqliteEditability()`, `sqliteEditabilityLabel()` in `src/shared/sqlite/schema.ts`
- **Changing one cell of a SQLite table (the single-row UPDATE):** `updateSqliteCell()` in `src/main/sqlite/sqlite-row-edit.ts`; `sqliteCellEditRefusal()`, `sqliteCellEditValue()`, `sqliteCellEditValueProblem()`, `sqliteRowKeyAt()` in `src/renderer/components/SqliteViewer/sqliteCellEdit.ts`
- **Inserting or deleting one row of a SQLite table (the single-row INSERT and DELETE):** `insertSqliteRow()`, `deleteSqliteRow()` in `src/main/sqlite/sqlite-row-edit.ts`; `sqliteInsertValues()`, `sqliteInsertColumns()` in `src/renderer/components/SqliteViewer/sqliteRowInsert.ts`
- **Refusing a write to a SQLite row that changed since it was read:** `sqliteRowVersion()`, `registerSqliteRowVersion()`, `sqliteRowVersionExpression()`, `sqliteRowVersionParam()` in `src/main/sqlite/sqlite-row-version.ts`; `sqliteStaleRowMessage()`, `isSqliteStaleRowMessage()` in `src/shared/sqlite/schema.ts`
- **Undoing the last write to a SQLite table:** `undoSqliteEdit()` in `src/main/sqlite/sqlite-row-edit.ts`; `sqliteUndoLabel()`, `sqliteUndoOutcome()`, `sqliteUndoUnavailableMessage()` in `src/shared/sqlite/undo.ts`; `isSqliteUndoChord()` in `src/renderer/components/SqliteViewer/sqliteUndo.ts`
- **What a column's affinity does to a value written into it (refuse, never store converted):** `sqliteStoredValueProblem()`, `sqliteRowidValueProblem()`, `isNumericSqliteAffinity()` in `src/shared/sqlite/affinity.ts`; `sqliteNumberTextProblem()` in `src/shared/sqlite/filter.ts`
- **Running a read-only SQL statement a person wrote:** `runSqliteQuery()`, `cancelSqliteQuery()` in `src/main/sqlite/sqlite-query.ts`; `sqliteQueryRefusal()`, `sqliteQueryParameters()`, `sqliteQueryBinding()` in `src/shared/sqlite/query.ts`; `startSqliteWorkerTask()` in `src/main/sqlite/sqlite-worker-runner.ts`
- **Dry-running a SQLite statement (what it is, what it would change, nothing changed):** `classifySqliteStatement()`, `sqliteSchemaChanges()`, `formatSqliteDryRun()`, `sqliteDryRunRefusal()` in `src/shared/sqlite/dryRun.ts`; `beginSqliteWorkerTrial()` in `src/main/sqlite/sqlite-editing.ts`
- **An explicit SQLite transaction (Begin, statements in it, Commit or Roll back):** `beginSqliteTransaction()`, `runInSqliteTransaction()`, `endSqliteTransaction()` in `src/main/sqlite/sqlite-transaction.ts`; `sqliteTransactionEndReason()` in `src/shared/sqlite/transaction.ts`
- **Where a SQLite query error points in the statement:** `sqliteQueryErrorLocation()`, `sqliteSyntaxErrorOffset()`, `withSqliteErrorOffset()`, `splitSqliteErrorOffset()` in `src/shared/sqlite/queryError.ts`; `sqliteTokens()` in `src/shared/sqlite/tokens.ts`
- **Reading a SQLite query plan (`EXPLAIN QUERY PLAN` as a tree):** `sqliteQueryPlanSteps()`, `formatSqliteQueryPlan()`, `sqliteQueryPlanStepKind()` in `src/shared/sqlite/plan.ts`
- **A SQLite database's query history:** `readSqliteQueryHistory()`, `forgetSqliteQueryHistory()`, `getSqliteQueryHistory()` in `src/main/sqlite/sqlite-query-history.ts`; `addSqliteQueryHistoryRun()`, `formatSqliteQueryHistoryOutcome()` in `src/shared/sqlite/history.ts`
- **A SQLite database's statement log (every write):** `logSqliteStatement()`, `readSqliteStatementLog()`, `onSqliteStatementLogged()` in `src/main/sqlite/sqlite-statement-log.ts`; `sqliteRowWriteStatement()`, `sqliteStatementLogStanding()` in `src/shared/sqlite/statementLog.ts`

#### UI components and widgets

- **A SQL editor with completion from a SQLite database:** `buildSqliteSqlLanguage()` in `src/renderer/components/SqliteViewer/sqliteSqlLanguage.ts`, via `<MarkdownEditor languageExtension>`
