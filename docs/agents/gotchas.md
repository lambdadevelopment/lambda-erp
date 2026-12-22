# Gotchas

Landmines this codebase has stepped on. If you're about to do one of
these, stop and read the note.

## SQLite

- **Quoted-identifier quirk.** `SELECT "unknown_column" FROM "Table"` in
  SQLite **does not raise** — it returns the string literal
  `"unknown_column"` for every row. This masked a bug for a long time
  where `db.get_value("Company", ..., "stock_in_hand_account")` silently
  returned `None` because the column wasn't in the schema. When reading
  a column whose existence is uncertain, check `PRAGMA table_info(table)`
  first or add a migration.
- **Concurrency requires `self._lock` on every `.sql()` call, reads too.**
  `check_same_thread=False` alone is not enough. Concurrent read+write on
  the same connection throws "bad parameter or other API misuse". The
  lock is in `Database.sql` — don't bypass it with `self.conn.execute(...)`
  directly.
- **`db.set_value` bypasses `save()`.** It writes to disk without running
  `validate()`, `_validate_links`, etc. Use it only for the narrow set of
  post-submit updates that legitimately need to mutate submitted rows
  (`outstanding_amount`, `billed_qty`, `modified`). For anything else,
  the caller should be a DRAFT document going through `save()`.
- **Initialize a worker connection before setting transaction state.** The
  connection opener resets thread-local state. `Database.atomic()` initializes
  first; reversing that order makes fresh-thread inserts commit inside an
  allegedly atomic block and masks failures with missing-savepoint errors.
- **Dual backend (SQLite *and* Postgres) since 0.1.5.** The data layer also
  speaks Postgres when `LAMBDA_ERP_DB` is a `postgresql://…` URL; `db.dialect`
  says which. Write portable SQL: `COALESCE` not `IFNULL`, `substr` not
  `strftime`, and `?` placeholders (the layer translates to `%s` for PG). Two
  Postgres differences that bite: (1) a single failed statement **aborts the
  whole transaction** — never run a query that may error mid-transaction and
  swallow it (this is why naming-series seeding runs on its own autocommit
  connection and only probes name-bearing tables); (2) the
  quoted-identifier quirk above does **not** apply on PG — it errors on an
  unknown column, so `get_value`/`get_all` now select only existing columns and
  pad the rest as `NULL` (prefer them over hand-written `SELECT "maybe_missing"`).
  CI runs the validation suite against both backends on every push.

## Schema / migrations

- **Never renumber or remove existing migrations.** The `_SchemaMigrations`
  table tracks applied versions by integer. Append new migrations with
  the next integer — entries 1-7 are load-bearing.
- **`CREATE TABLE IF NOT EXISTS` doesn't run `ALTER TABLE`.** When adding
  a column to an existing table, add a new numbered migration too,
  otherwise long-lived databases won't pick up the change.

## React

- **`useSearchParams` caches `searchParamsRef`.** Multiple sync
  `setSearchParams` calls in one handler all see the same `prev`, and the
  last one wins. Use the `useUrlPatch` helper from
  `hooks/use-url-state.ts` for multi-param updates — it batches everything
  into a single navigate.
- **StrictMode double-mounts effects.** A `let cancelled = false` flipped
  in cleanup doesn't protect you — the first mount's cleanup flips it,
  the second mount's early-return via `startedRef` means no new
  `cancelled` is created, and when the fetch resolves it sees `cancelled
  = true` and never runs. Use ref-based once-only guards **without** a
  cancelled flag (or put `cancelled` on a ref too).

## Backend / deploy

- **Several processes need Postgres.** SQLite is single-writer, so the
  SQLite image pins `--workers 1`. On Postgres, processes (workers, replicas,
  an old and a new revision during a deploy) share everything that must be
  shared: document numbers come from `_NamingSeries`, startup migrations run
  under an advisory lock, and a chat turn holds a lease on its session row.
  Still per-process, and acceptable: the 60 s list-count cache, demo spend
  reservations (public demo only), and one DB connection per worker thread
  (size Postgres `max_connections` for threads × processes).
- **Never number records in process memory.** Use `new_name(prefix)` (or
  `db.next_in_series(prefix)` with your own padding); both draw from the shared
  series, which is seeded once from existing `PREFIX-<digits>` names. A
  process-local counter collided with numbers another process had used
  (LEAD-90951, 28 Oct 2026). Names given explicitly are fine: document and
  master creation skip a number that is already taken.
- **`bootstrap_demo()` runs on every container start when
  `LAMBDA_ERP_AUTO_DEMO=1`.** It's idempotent (checks existence before
  writing), but the historical simulator is deterministic — adding new
  non-deterministic seeding paths will break the demo chat script that
  references specific invoice names from the sim.

## Frontend

- **Only `customer`/`supplier`/`item`/`warehouse` have a MasterForm page.**
  `company`, `cost_center`, `account` are pseudo-masters without CRUD
  UIs. The `linkRefHref` helper in `document-form.tsx` routes `account`
  clicks to `/reports/general-ledger?account=<name>` and renders the
  others as plain text. Don't generate raw `/masters/{type}/{name}` links
  for non-whitelisted types — it'll land the user on a blank page.
- **Don't add `Link` navigation for `master_type` = `account`.** See
  above — send them to the pre-filtered GL report.

## Chat

- **WebSocket auth falls back to `public_manager` when no cookie.** This
  is intentional for demo mode (the `/demo` URL). Before a real deploy,
  disable the public_manager user via the admin UI. The WebSocket endpoint
  in `api/main.py` checks for an enabled demo user.
- **A model can request an unlisted tool.** Check the profile and live role
  again at dispatch. Route from the current user text before adding file
  contents or replaying the conversation as model input.

## Returns / refunds

- **PE `party_type` isn't redundant with `payment_type`.** Four valid
  combos exist: Receive+Customer (normal), Pay+Supplier (normal),
  Pay+Customer (customer refund), Receive+Supplier (supplier refund).
  `_get_gl_entries` reads `self.party_type` — don't hardcode it inside a
  payment_type branch like the original code did.
- **`make_sales_return` / `make_purchase_return` MUST copy `update_stock`
  from the original.** Without it, a return against a direct-ship invoice
  reverses the revenue but leaves stock stranded.
