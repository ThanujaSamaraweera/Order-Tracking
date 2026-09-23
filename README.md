# Basilur Order Atlas

Order lifecycle dashboard from order date through material receipt, MRN date, and shipment.

## Run locally

```powershell
npm install
npm start
```

Open `http://localhost:5063`. Restart the Node process after changing server files, or use `npm run dev` for automatic restarts.

Copy `.env.example` to `.env` when setting up another machine. Local credentials in `.env` are ignored by Git. Set `DEMO_MODE=false` to query SQL Server; the default is demo mode.

## Search, counts and pagination

- Search is case-insensitive across every eligible order/suffix, customer number and material lot, including lots not displayed in the summary.
- Search and status filters run on the server before pagination. Changing a filter returns to page one. Filters persist through pagination and refresh.
- The four cards count all matching order/suffix records, not only the visible page. Their status counts add up to the total card. The table also shows the unfiltered total.
- Orders are served from the last successful snapshot immediately, even when it is older than five minutes. The server refreshes it in the background, with a single shared rebuild and a one-minute retry delay after ERP failures. Refresh starts a background update while keeping the current results visible.
- Compressed snapshots are saved atomically under the Git-ignored `.cache/` directory, separated by ERP server/database/user. Startup restores this data and warms the cache automatically. Keep this directory to retain fast startup; deleting it requires a full initial rebuild. Full rebuilds can still take a few minutes, but cached viewing does not wait for them.
- The page displays the snapshot date/time, explains background updates or update failures, and polls for completed updates. Material reports and repeated page/filter responses also have bounded memory caches. Material reports expire after five minutes and are invalidated by a successful order update.
- Results are ordered by order date descending, order number, then suffix to keep page boundaries stable.

## ERP data mapping and limitations

The query supports SQL Server 2008 R2 and uses temporary tables without changing ERP tables or indexes.

- Eligible customer numbers begin with `E` or `L`. Eligibility comes from `dbo.co`, with invoice-history fallback for orders no longer in that table.
- Rows represent distinct job/order and suffix pairs from `dbo.job` (type `J`) or `dbo.k105_job_picklist`. Jobs without pick lists or invoices are included. Customer orders without any job/suffix are outside this view.
- Order date comes from `co.order_date`; missing historical dates stay blank.
- `BI_IXS_Sales_Analysis.inv_date` supplies the latest invoice date, matched by `co_num = job`. The UI calls this shipped. It is an order-wide invoice indicator, not proof that every suffix or quantity has shipped.
- Material receipt dates come from `dbo.lot.create_date` matched by item and lot. The summary uses the latest date only when every listed pick-list material/lot has a date. Missing or untracked lots remain pending; this is not a quantity-based receipt-completion calculation.
- Shipped takes precedence; otherwise, a complete set of dated material receipts means awaiting shipment. Remaining rows are in progress.
- `dbo.k105_Rpt_JobMaterialPickListNewSp(@PickListNum, @R_PrintFlg = 0)` remains the compulsory material-detail source. Results are restricted to the requested job/suffix, deduplicated, and enriched with receipt dates.
- The ERP has no verified MRN print timestamp. **MRN date (estimate)** displays pick-list `CreateDate`, not an actual printing event. A true print date requires print-history data.
- Summary material counts are distinct item counts; the detail ledger counts receipt rows, which may include several lots or pick lists per item.

## API

- `GET /api/orders?page=1&pageSize=100&search=kz&status=all`
  - `page`: positive integer; pages beyond the result range are clamped.
  - `pageSize`: 1?100.
  - `search`: up to 200 characters, literal case-insensitive substring.
  - `status`: `all`, `shipped`, `awaiting`, or `progress`.
  - `refresh=1`: start a background update and immediately return saved orders when available.
  - Returns `orders`, filtered `total`, unfiltered `totalOrders`, `stats`, `page`, `pageSize`, `updatedAt`, `demo`, `refreshing`, `stale`, and `refreshError`.
- `GET /api/orders/status`: lightweight update status and snapshot timestamp, used for polling.
- `GET /api/orders/:orderNumber/:suffix/materials`: selected order's material ledger.
- `GET /api/health`: checks database connectivity; demo mode reports `connected: false`.
- Demo and live modes use the same filtering and pagination contract. Invalid parameters return HTTP 400; HTTP 202 means the first snapshot is being built. ERP failures return HTTP 503 only when no snapshot is available; otherwise saved data remains available with a freshness warning.

## Checks

```powershell
npm test
```

Tests cover full-dataset search and counts, combined filters, pagination bounds, persistent cache recovery, corrupt files, stale data during ERP failures, background refresh, material-cache bounds and concurrency, request races, error states, escaped ERP text, detail-dialog races, and the HTTP API in demo mode.
