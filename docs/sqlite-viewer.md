---
title: SQLite Viewer
description: Open a SQLite database as tables you can browse, filter, and query. The viewer is read-only until you turn on editing, and it backs up the file before the first change.
icon: database
---

Double-click a SQLite database in the Files panel and Maestro opens it in the file preview as a database, not as a "Binary File" card. You see every table, view, index, and trigger. You can browse rows, read the schema, run SQL, and, when you allow it, change the data.

A database file in a project is often the live database of a running application. So the viewer is careful by default:

- It opens the file **read-only**. Nothing changes until you click **Enable editing**.
- Before the first change, it saves a **backup copy** of the file beside it.
- Each edit changes **one row**, and it changes nothing if that row changed since you read it.

For how this compares to the other formats Maestro opens specially, see [File Formats](/file-formats). The [Parquet Preview](/parquet-preview) uses the same filter language and the same row grid.

## What opens as SQLite

Maestro looks at two things:

1. **The extension.** Only these extensions are checked: `.db`, `.db3`, `.sqlite`, `.sqlite3`, `.s3db`, and `.sl3`.
2. **The header.** Maestro reads the first 16 bytes of the file. Every SQLite 3 database starts with `SQLite format 3`. If the header does not match, the file is not SQLite, and it opens as the usual "Binary File" card.

The extension never decides alone. Many programs use `.db` for other formats (Berkeley DB, LevelDB, Realm). A SQLCipher database is encrypted from the first byte, so it fails the header check and also gets the binary card.

The header check reads 16 bytes and does not open the file through SQLite. So it takes no lock and creates no `-wal` or `-shm` file beside the database.

<Note>
The viewer opens **local files only**. A `.db` file on an [SSH remote](/ssh-remote-execution) opens as the usual binary card. A copy of a remote database is a stale database, so Maestro does not copy it across.
</Note>

## The layout

The viewer has three parts:

- **The summary strip** at the top. It describes the whole database and holds the mode controls.
- **The object rail** on the left. It lists what the database holds.
- **The content pane.** It shows the object you select, or the SQL editor in Query mode.

### The summary strip

From left to right, the strip shows:

- The object counts (for example `12 tables, 3 views, 20 indexes`) and the file size.
- The editing state: **read-only** with an **Enable editing** button, or an **editing enabled** badge with a **Lock** button. See [Editing](#editing).
- **Undo**, while editing is on. See [Undo](#undo).
- **Transaction open**, while a transaction is open in Query mode. Click it to go back to Query mode.
- The integrity result. See [Integrity check](#integrity-check).

On the right of the strip:

- **Log** opens a rail of every change made to this database through Maestro. See [The change log](#the-change-log).
- **Data / Schema** switches between the rows of the selected table or view and its structure. It shows only in Browse mode, and only for a table or a view.
- **Browse / Query** switches between looking at objects and writing SQL.

Maestro remembers both switches and the Log toggle.

For the facts in the database header (page size, encoding, journal mode, and so on), run `maestro-cli sqlite info <path>`.

### The object rail

The rail lists every table, view, index, and trigger, grouped by kind. Each table shows its row count. Each table and index shows its size on disk, with a short bar relative to the largest one. So you can see which tables make up the file before you open any of them.

- The names appear at once. Counts and sizes fill in after, a batch at a time. A row that is still waiting shows a placeholder, not a zero.
- A count that stops at the cap reads `100,000+`. The exact number fills in when you open the table and its footer count finishes.
- Sizes are not measured for a file larger than 1 GB, or when the SQLite build has no `dbstat` table.
- Tags such as `STRICT` or `WITHOUT ROWID` show as badges. A tag that every object in a group shares shows once, in the group header.
- Objects that SQLite or a module made for itself (`sqlite_sequence`, autoindexes, FTS shadow tables) are hidden. Click **Show N internal objects** at the bottom of the rail to see them.
- Use `Up` and `Down` (and `Home` and `End`) to move through the rail.
- Drag the right edge of the rail to make it wider or narrower. Maestro remembers the width. Double-click the edge to reset it.

Click an object in Query mode and the viewer goes back to Browse to show it.

## Browsing rows

Select a table or view, then pick **Data** in the switch at the right of the summary strip. (**Schema** shows its structure instead. An index or trigger has no rows, so it always shows its schema.)

- **Scroll** to load more rows. The viewer reads rows in windows from SQLite, so a large table opens fast.
- **Click a column header** to sort. Click again to reverse, and a third time to clear. SQLite does the sort, so it covers the whole table, not only the loaded rows.
- **Drag a header's right edge** to resize the column.
- **Double-click a row** to open it as a record: one field per line, values in full. Use `Left` and `Right` to step through rows, `/` to filter the fields, and `Esc` to close. Stepping past the loaded rows reads the next window.
- `Cmd+F` / `Ctrl+F` in the file preview puts the cursor in the filter box.

The footer shows the row count, how many rows are loaded, the current sort, and how long the last read took. While the count runs, it reads `300+`, then a larger number with a `+`, then the exact total. On a very large table the count stops after some steps; click **Count all** to count to the end.

Long values are cut for display. A TEXT value longer than 4,096 characters shows its start.

### The filter box

The filter box uses the same language as the [Parquet Preview](/parquet-preview#the-filter-box). Click the `?` beside the box for examples.

| You type                   | What it means                         |
| -------------------------- | ------------------------------------- |
| `acme`                     | any column contains "acme"            |
| `status = active`          | exact match                           |
| `price > 100 and qty <= 5` | combine with `and`, `or`, `not`       |
| `region in (us, eu)`       | set membership                        |
| `id between 100 and 200`   | inclusive range                       |
| `created_at >= 2024-01-15` | compared the way SQLite compares      |
| `name ~ smith`             | contains (ASCII case-insensitive)     |
| `name ~ /^acme-\d+$/`      | regular expression                    |
| `path ^= /var/log`         | starts with (`$=` is ends with)       |
| `notes is null`            | null tests                            |
| `[order id] = 42`          | square brackets for names with spaces |

Terms side by side are combined with `and`. The filter runs in SQLite over the whole table.

Comparisons follow SQLite's own rules for the column's type affinity. `price > 100` compares numbers on an INTEGER or REAL column. A date compares as text where the dates are stored as text. Every value you type is sent as a bound parameter, never pasted into the SQL. `~` matches text with `LIKE`, so `50%` finds the text `50%`.

A bare word skips BLOB columns. To search a BLOB, name the column: `hash ~ ff00` matches its hex.

If the filter does not parse, the box underlines the problem and the last good result stays on screen.

### BLOB values

A BLOB cell shows its size and its first bytes in hex. Open the row as a record to see the first 32 bytes and a **Save to file** button. Maestro writes the whole value to the file you pick. The database does not change.

Before it writes, Maestro checks that the stored value still matches the cell. If the row changed since you read it, the save is refused.

## The schema view

Pick **Schema** in the object header. For a table or view you see:

- **Columns**: name, declared type, affinity, null rule, default, primary key position, and the foreign keys each column is part of.
- **Foreign keys**, when there are any.
- **Editing**: how an edit finds a row (by rowid, or by primary key), or why the object is read-only.
- **CREATE statement**: the original SQL from `sqlite_master`, as written.

For an index you see its key columns with sort order and collation, then its CREATE statement.

## Integrity check

The integrity check reads every page of the file. It runs in a separate process, so the app does not stop while it runs.

- For a database of 256 MB or less, a quick check (`PRAGMA quick_check`) starts when you open the file.
- For a larger database, click **Check integrity** in the summary strip.
- After a quick check passes, click **Full check** to run `PRAGMA integrity_check`. It also checks every index against its table, and it is slower.

A passed check reads **Integrity ok**. A failed one reads, for example, `Integrity: 3 problems (full check, 2s)`. Click it to see the list. The list stops at 100 problems.

## Running queries

Click **Query** in the summary strip. The rail stays on the left as a reference, and an SQL editor takes the content pane. The editor completes keywords, table and view names, and column names from this database.

Click **Run**, or press `Cmd+Enter` / `Ctrl+Enter` in the editor. The result fills a grid like the Browse grid. Scroll to load more rows (500 at a time).

### The read-only rule

With editing off, Query mode runs only statements that read: `SELECT`, `WITH`, `PRAGMA`, `EXPLAIN`, and `VALUES`. Any statement that would change the database is refused. `ATTACH` and `DETACH` are always refused, because they open or close other files.

Run one statement at a time. Text that holds more than one statement is refused.

To change data with SQL, turn on editing. See [Changing data with SQL](#changing-data-with-sql).

### Parameters

Write `?`, `?3`, `:id`, `@id`, or `$id` in the statement, and a value box appears for each parameter, between the toolbar and the grid. Each box has a type:

- **Text** sends the text as typed (an empty box sends an empty string).
- **Number** sends an integer or a decimal. A box that holds no number is refused before the run.
- **NULL** sends NULL.

Values are bound by SQLite, never pasted into the SQL. Press `Enter` in a value box to run.

### Query plan

Switch **Rows / Plan** to **Plan** to see the statement's `EXPLAIN QUERY PLAN` as a tree. Full table scans and temporary sorts show in the warning color. Index searches show in the success color. Hover a step to see what it means. A plan reads none of the table rows.

### Errors

An error shows under the grid, not as a toast. The editor underlines the part of the statement the error is about: the token where a syntax error stopped, or the name of a missing table, column, or function. The line and column show before the message. Click them to put the cursor there.

### Stop and time limits

Click **Stop** to stop a running statement. A statement that runs for 60 seconds is stopped. Queries run in a separate process, so a slow query never stops the app.

### Export

Click **Export** to write **every** row of the result to a file. Choose CSV, or JSON Lines for a `.jsonl` or `.ndjson` name. Export runs the statement that produced the result again, with the same values, and writes the rows straight to disk. It can run for up to 10 minutes. Click **Stop** to cancel; no file is left behind.

To export a whole table, run `SELECT * FROM my_table` and export that result.

Export is not available for a query plan, a dry run, a statement that changed the database, or a result read inside an open transaction.

### History

Click **History** in the toolbar to see the statements run against this database, newest first. Maestro keeps the history per database file, and it stays after you close the file. It includes runs from other tabs and from `maestro-cli sqlite query`.

Click an entry to put its statement, its parameter values, and its Rows or Plan mode back in the editor. It does not run. You can forget one entry or clear the whole history. Maestro keeps the last 100 statements per file.

## Editing

The viewer is read-only until you click **Enable editing** in the summary strip. The switch applies to **this tab only**. Another tab on the same file stays read-only. Click **Lock** to make the tab read-only again.

Editing also turns off when the tab closes or opens another file, and when the app quits. After a reload, the tab starts read-only.

When you click **Enable editing**, Maestro checks that a write could work: the file still exists and is the same file, the file is writable, and its folder is writable (SQLite writes its journal or WAL files beside the database). If not, it tells you why.

### The backup

Before the first change to a file in each app run, Maestro copies the whole database beside it:

```
/work/app.db  ->  /work/app.maestro-backup-20261119-030405.db
```

- The name keeps the original extension, so the backup opens in the viewer like any database.
- If the name is taken, Maestro adds `-2`, `-3`, and so on.
- The copy is written to a `.part` file first, checked, and then renamed. You never see a partial backup under the final name.
- **No backup, no write.** If the backup fails, the change is refused and nothing is written.
- Maestro shows a notice with the backup path, as a toast or, with toasts off, a message in the middle of the window. The change log shows it too.

Maestro does not delete backups. Remove them yourself when you no longer need them.

### Which tables you can edit

An edit must find exactly one row. Maestro finds the row by its **rowid** when the table has one. Otherwise it uses the **primary key**. These are read-only, and the footer and the schema view say why:

- Views, virtual tables, and FTS shadow tables.
- SQLite's own `sqlite_*` tables.
- A table with no rowid that it can reach and no primary key.

A row whose primary key holds NULL cannot be edited. Generated columns are never written, but the rest of the row can be.

With editing on, the footer shows how rows are found (`rows keyed by rowid`, `rows keyed by primary key`) or why the object is read-only.

### Edit a cell

Double-click a cell to open its editor. Press `Enter` or `Tab` to save, `Esc` to cancel. Leaving the box also saves. See [SQLite Cell Editor](/keyboard-shortcuts#sqlite-cell-editor) for the keys.

- **NULL is not an empty string.** Clearing the text saves an empty string, and the box reads `empty string`. To store NULL, click **NULL** in the editor (or use the shortcut). The box then reads a dimmed `NULL`.
- With editing on, double-click the **row number** to open the record view.
- Some cells do not open, and the footer says why: a BLOB, a TEXT value that was cut for display, a generated column, or a key that holds NULL.

**Type affinity.** SQLite converts some values on the way in. For example, the text `007` in an INTEGER column is stored as the number 7. Maestro does not store a converted value. If SQLite would change what you typed, the footer says so, the editor stays open, and nothing is written. Hover the editor to see the column's type and what it accepts.

### Insert a row

With editing on, click **Insert row** in the footer of an editable table. The form has one field per column. Each field starts at its DEFAULT. Type to give a value, or set it to NULL. Generated columns are listed but cannot be set. Press `Enter` in a field to insert.

If SQLite refuses the row (a NOT NULL, UNIQUE, CHECK, or FOREIGN KEY constraint), its message shows in the form, and your values stay so you can fix them.

### Delete a row

Open the row as a record, then click **Delete row**. Click **Confirm delete** to delete it. Foreign keys are enforced: a row that another row still references is refused. If triggers or foreign-key actions changed other rows, the result says how many.

### When a row changed since you read it

Each row on screen carries a version: a hash of all its values. An edit or a delete sends that version with the row's key. If another tab, another program, or a trigger changed the row since you read it, the write changes nothing. The message ends with **Reload**. Click it to read the table again, then decide again.

### Undo

**Undo** in the summary strip takes back the tab's last change: a cell gets its old value back, an inserted row is removed, or a deleted row is put back with its rowid. See [SQLite Undo](/keyboard-shortcuts#sqlite-undo) for the shortcut.

- Undo goes back **one** change only. It stays when you switch tables. **Lock** drops it.
- Undo is refused if the row changed since.
- A change whose triggers or foreign-key actions changed other rows reads **cannot undo**. So does a statement run in Query mode. The backup has the file as it was.

### Changing data with SQL

With editing on, Query mode runs statements that change the database (INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, and others). Each one runs once, in its own transaction, after the same checks and backup as a cell edit. The result says how many rows changed and shows any `RETURNING` rows. It is never paged or exported, because either would run it again.

These stay refused even with editing on: `ATTACH`, `DETACH`, `VACUUM INTO`, and typed `BEGIN` or `COMMIT`. Use **Begin transaction** to group statements.

When a statement changes the schema, the rail updates: a new table shows, a dropped one goes, and completion learns the new names.

### Dry run

With editing on, in Rows mode, **Dry run** tells you what a statement would do without changing anything. Maestro names the kind of statement. For a write, it runs the statement in a transaction and rolls it back. The status line then says how many rows it would change, how many rows triggers and foreign-key actions would change, and which schema objects it would create, drop, or alter. A read is not run. `VACUUM` and a PRAGMA that writes are not tried. A dry run takes no backup.

### Transactions

With editing on, click **Begin transaction** to hold several statements in one transaction:

- Every **Run** goes into the transaction, reads included. A SELECT sees what the UPDATE before it changed.
- A strip under the toolbar says what the transaction holds so far, with **Commit** and **Roll back**.
- Nothing reaches the file until **Commit**. **Roll back** discards everything.
- While it is open, the transaction holds the file's write lock. Other edits to the file, from any tab, are refused. Browse shows a **Transaction open** pill.
- Dry run and Export are not available while it is open.

The transaction rolls back by itself when the tab locks or closes, when you stop a statement in it, when a statement times out, or after 10 minutes with nothing run in it. The strip then says how it ended.

### The change log

Click **Log** in the summary strip to open a rail of every change made to this database through Maestro, newest first. It answers "what did I just do to this database". It includes:

- Cell edits, inserts, deletes, and Undo.
- Query-mode writes and transactions (begin, each write, and how it ended).
- Changes from other tabs, other windows, and `maestro-cli`.

A write inside a transaction that was rolled back is in the log but not in the file, and the row says so. Open a row to see the whole statement with its values, any error, how its transaction ended, and the backup it took. **Clear** forgets the log. Maestro keeps the last 500 changes per file.

The log records changes made through Maestro only. Changes made by other programs are not in it.

## Command line

`maestro-cli sqlite` reads and changes a database the same way the viewer does. It talks to the running Maestro app, so the app must be open. Every verb takes `--json`. Write verbs need `--enable-editing` on each call, the CLI's version of **Enable editing**, and take the same backup before the first change.

| Verb                            | What it does                                                    | Flags                                                                                                                                                                                                                              |
| ------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `info <path>`                   | Header facts from the summary strip                             | `--check quick` or `--check full` also checks integrity, and exits 1 on problems                                                                                                                                                   |
| `tables <path>`                 | Tables, views, indexes, and triggers, with row counts and sizes | `--internal`                                                                                                                                                                                                                       |
| `schema <path> <object>`        | Columns, keys, and CREATE SQL                                   | `--kind <kind>`: `table`, `view`, `index`, or `trigger`                                                                                                                                                                            |
| `rows <path> <object>`          | One window of rows                                              | `--offset <n>`, `--limit <n>` (default 50, at most 1000), `--sort <column>`, `--desc`, `--filter <expr>`                                                                                                                           |
| `count <path> <object>`         | Rows in the table, or rows a filter matches                     | `--filter <expr>`                                                                                                                                                                                                                  |
| `blob <path> <object> <column>` | Save one BLOB cell to a file                                    | `--output <file>` (required), `--rowid <id>` or `--offset <n>`, `--sort <column>`, `--desc`, `--filter <expr>`                                                                                                                     |
| `query <path> <sql>`            | Run one statement, as Query mode does                           | `--param <name=value>`, `--param-number <name=value>`, `--param-null <name>` (all repeatable), `--plan`, `--offset <n>`, `--limit <n>`, `--output <file>`, `--format <format>` (`csv` or `jsonl`), `--enable-editing`, `--dry-run` |
| `history <path>`                | The query history                                               | `--forget <id>`, `--clear`                                                                                                                                                                                                         |
| `log <path>`                    | The change log                                                  | `--limit <n>` (default 20), `--clear`                                                                                                                                                                                              |
| `set <path> <table> <column>`   | Change one cell                                                 | `--rowid <id>` or `--key <column=value>` / `--key-number <column=value>` (repeatable); `--value <text>`, `--value-number <n>`, or `--null`; `--if-version <version>`; `--enable-editing`                                           |
| `insert <path> <table>`         | Add one row                                                     | `--value <column=value>`, `--value-number <column=value>`, `--null <column>` (all repeatable); `--enable-editing`                                                                                                                  |
| `delete <path> <table>`         | Remove one row                                                  | `--rowid <id>` or `--key` / `--key-number`; `--if-version <version>`; `--enable-editing`                                                                                                                                           |
| `undo <path>`                   | Take back one change                                            | `--step <json>` or `--step @file` (the `undo` step that `set`, `insert`, or `delete` printed); `--enable-editing`                                                                                                                  |
| `transaction <path> <sql...>`   | Run several statements in one transaction                       | `--commit` or `--rollback` (one is required), `--limit <n>` (rows per statement, default 50), `--enable-editing`                                                                                                                   |

`--if-version` takes a row version from `sqlite rows --json` (`rowVersions`). With it, the write changes nothing if the row changed since you read it. Without it, the CLI does not check.

Examples:

```bash
# What is in this database?
maestro-cli sqlite tables ./app.db

# Active users, newest first
maestro-cli sqlite rows ./app.db users --filter "status = active" --sort created_at --desc

# A query with a bound parameter
maestro-cli sqlite query ./app.db "SELECT * FROM orders WHERE user_id = :id" --param-number id=42

# Try an UPDATE, change nothing
maestro-cli sqlite query ./app.db "UPDATE users SET plan = 'pro' WHERE id = 7" --enable-editing --dry-run
```

See the [CLI Reference](/cli-reference) for the full option text.

## Limits and caveats

- **Local files only.** A database on an SSH remote is not opened. Copy it to your machine to look at it.
- **Read-only connection.** The viewer opens the file read-only, never creates a file in its place, and turns off `trusted_schema`, so SQL in the file's schema cannot call functions with side effects. Editing uses a second, writable connection with the same guards.
- **Busy files.** If another program holds the database lock for more than 1 second, a read or write fails with a message that says so. Nothing is changed. Try again when that program finishes.
- **WAL databases.** The journal mode shows in the summary strip. In WAL mode, recent writes from another program can be in the `-wal` file beside the database.
- **Encrypted databases.** SQLCipher files are not opened.
- **Large values.** A TEXT value longer than 4,096 characters shows cut and cannot be edited in place. A very large BLOB holds the app while Save to file reads it.
- **Backups are not cleaned up.** Each app run takes a new backup before its first change to a file.
