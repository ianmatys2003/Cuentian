# Cuentian — Architecture & Agent Guidelines (`AGENTS.md`)

> **MANDATORY MAINTENANCE RULE:** Every agent or chat session that modifies features, data schema, files, business rules, or iOS/PWA behavior in this repository **MUST update this `AGENTS.md` file** in the same turn so it remains the single source of truth for future sessions.
>
> **MANDATORY VERSION BACKUP RULE:** Before committing and pushing any new app update (`cuentian-vN`), **ALWAYS create a git backup tag** (e.g. `backup-v23` on the previous stable commit) and push tags (`git push --tags`) so the user can always roll back to any prior stable release in one step.

---

## 1. Project Overview & File Structure

**Cuentian** (formerly *Luma*) is a zero-build, single-file Progressive Web App (PWA) for personal finance tracking in Argentine Pesos (`ARS`) with live `USD` conversion, credit-card billing cycles, installment projections, recurring bills, shared expenses (`Por cobrar`), tags/notes, and multi-period analytics.

- `index.html` — Complete self-contained SPA (HTML + Tailwind CSS CDN + Lucide Icons CDN + Vanilla JS).
- `manifest.json` — Standalone PWA manifest (`Cuentian`, `#F6F6F3` theme/background, **PNG icons only** — no SVG in `icons[]` so iOS Safari never falls back to a generic letter).
- `sw.js` — Auto-updating Service Worker (**network-first** with `cache: 'no-store'` for HTML/navigation and `updateViaCache: 'none'` registration so hosted updates apply automatically without reinstalling; stale-while-revalidate for static assets). **Always bump `CACHE_NAME` (`cuentian-vN`) on every release** (currently `cuentian-v35`). External libraries are **pinned by version** in `index.html` and precached in a separate `CDN_CACHE` (`cuentian-cdn-v1`) so the app opens offline; when changing a CDN URL, update `CDN_ASSETS` and bump `CDN_CACHE` too. `index.html` must still start if a CDN fails (`window.tailwind` / `window.lucide` fallbacks).
- `integrations/mp-sync-apps-script.js` — Self-contained Google Apps Script bridge template (bound to a private Google Sheet `Pendientes`) that schedules Mercado Pago `release_report` CSV generation, collapses multi-leg `SOURCE_ID` rows, enriches titles via `/v1/payments/{id}`, and reports `health` (`lastReportAt`, `lastError`), and exposes a `SYNC_SECRET`-protected `doGet` Web App (`ping`, `list`, `mark`, `syncNow`) consumed by Cuentian without CORS preflight.
- `apple-touch-icon.png` (180×180), `icon-180.png` (180×180), `icon-192.png` (192×192), `icon-512.png` (512×512) — Opaque 24-bit RGB PNG icons (Concept 1: deep forest emerald background, 3D frosted porcelain/emerald `C` ribbon cradling a brushed champagne-gold coin with ascending bars). Linked in `<head>` with clean relative paths (`./apple-touch-icon.png`, `./icon-192.png`, no query strings) so they resolve on both root hosts and subpath hosts like GitHub Pages.
- `icon.svg` — Vector source mark (kept in repo, intentionally excluded from `manifest.json`).

---

## 2. Visual Design System (**Luma Claro Editorial**)

- **Palette**:
  - Canvas (`paper`): `#F6F6F3`
  - Cards (`surface`): `#FFFFFF`
  - Hairlines (`hairline`): `1px solid #E7E7E2`
  - Primary ink (`ink`): `#111110`
  - Secondary muted (`stone`): `#6E6E6A`
  - Positive / Safe / Income (`forest`): `#0F766E`
  - Alert / Credit Card / Installments (`terracotta`): `#C2410C`
  - Primary CTA (`slatecta`): `#1E293B`
- **Typography**: `Instrument Serif` (brand wordmark `Cuentian.`), `Plus Jakarta Sans` (headings & monetary figures), `Inter` (UI labels). Always apply `tabular-nums` (`font-variant-numeric: tabular-nums`) on every monetary figure and date/counter.
- **Viewport & Chrome**:
  - Desktop (`min-width: 481px`): Centered `max-w-[430px]` mobile device frame with subtle shadow and rounded corners.
  - Mobile (`max-width: 480px`, `display-mode: standalone`): Full-bleed native layout.
  - **5-Tab Bottom Nav** (`#app-nav`): `Inicio` | `Movim.` | `Análisis` | `Cuotas` | `Fijos` + fixed floating `+` FAB (`#btn-open-quick-add`) anchored bottom-right above `#app-nav`.
  - Always call `lucide.createIcons()` after every dynamic DOM render.

---

## 3. Data Model & `localStorage` Schema

All user data is persisted under a single versioned key: **`luma_finance_v1`**. Any schema addition **must** be backward-compatible via `migrateLoadedData(parsed)`.

```js
{
  settings: {
    monthlyBudget: 950000, // ARS monthly target for spending-pace chart
    accountingMode: 'consumo', // 'consumo' (purchase date) | 'resumen' (statement due month)
    tutorialSeen: false,   // False on fresh createDemoData(); migrated to true for returning users
    isDemoData: true,      // True while demo dataset is active; cleared when starting fresh
    fx: {
      preferredRateType: 'tarjeta', // 'tarjeta' | 'bolsa' | 'blue' | 'oficial' | 'manual'
      manualRate: 1450,
      rates: { tarjeta: 1480, bolsa: 1210, blue: 1240, oficial: 1120 },
      updatedAt: 'ISO-8601 string | null'
    },
    sync: {
      url: '',          // Optional Google Apps Script Web App URL (/exec)
      secret: '',       // User's private SYNC_SECRET
      lastSyncAt: null  // ISO-8601 string | null
    }
  },
  cards: [
    // Dynamic user-editable credit cards (CRUD in Ajustes)
    { id: 'visa', name: 'Visa Galicia', bank: 'Galicia', last4: '4829', closeDay: 24, dueDay: 5, color: '#0F766E' }
  ],
  categories: [
    // Dynamic user-editable expense categories (CRUD + pointer drag-and-drop reorder in Ajustes)
    { id: 'comida', name: 'Comida', icon: 'utensils', color: '#0F766E' }
  ],
  contacts: ['Sofi', 'Mati', 'Lucas'], // Reusable people names for shared expenses
  paidCardCycles: { '2026-12|visa': true }, // Optional manual override for card due-date settlement ('YYYY-MM|<cardId>': boolean)
  processedExternalIds: { 'mp-192705778130': 'approved' }, // Deduplication map ('approved' | 'dismissed') for synced external items
  categoryMemory: { 'carrefour': 'comida' }, // Learned merchant -> category map updated automatically on every gasto save/edit
  transactions: [
    {
      id: 'tx-...',
      type: 'gasto' | 'ingreso',
      month: 'YYYY-MM',           // Billing/statement month where it impacts totals
      day: 18,                    // 1..31
      title: 'Carrefour Express',
      category: 'comida',         // Category id (or 'ingresos' for cash income)
      amount: 68400,              // Fixed ARS amount per month/installment
      paymentMethod: 'contado' | '<card.id>',
      paymentMethodName: '...',   // Preserved fallback if a card is later deleted
      installments: 1,
      currentInstallment: 1,
      planTotal: 100000,          // Exact purchase total (only when installments > 1, since v33)
      planTotalUsd: 100,          // Same, in USD (only USD installment plans)
      planId: 'plan-...',         // Shared across projected installments of one purchase
      purchaseMonth: 'YYYY-MM',   // Original purchase month (set when post-closing offset applies)
      purchaseDay: 26,
      billingOffset: 0 | 1,       // 1 if purchaseDay > card.closeDay
      isFixed: false,
      fixedId: 'fix-...',
      // Optional USD fields (when logged in USD)
      currency: 'USD',            // Omitted or 'ARS' for peso transactions
      usdAmount: 25,              // USD amount for this entry
      fxRate: 1480,               // Snapshot ARS/USD rate frozen at save time
      fxType: 'tarjeta',          // 'tarjeta' | 'bolsa' | 'blue' | 'oficial' | 'manual'
      // Optional Note & Tags
      note: 'Cumple de Lucas',    // Optional free-text note
      tags: ['amigos', 'viaje'],  // Normalized lowercase tags without '#'
      // Optional Shared Expense / Split Bill (for gastos)
      split: {
        mode: 'equal' | 'custom',
        includeMe: true,
        myShare: 20000,
        status: 'open' | 'settled',
        closedAt: 'ISO-8601 | null',
        reimbursementTxId: 'tx-... | null',
        participants: [
          { id: 'p-1', name: 'Sofi', amount: 20000, paid: false }
        ]
      }
    }
  ],
  fixedBills: [
    {
      id: 'fix-1',
      title: 'Alquiler + Expensas',
      category: 'servicios',
      amount: 420000,
      dueDay: 5,
      paymentMethod: 'contado' | '<card.id>',
      paidMonths: { '2026-12': true }
    }
  ]
}
```

---

## 4. Key Business Rules

1. **Dual Accounting Mode (`Consumo` vs `Resumen`) & Card Statement Due Month**:
   - Users can switch at any time via the `Consumo | Resumen` segmented toggle in `Inicio`, `Movimientos`, and `Análisis` (persisted in `settings.accountingMode`, default `'consumo'`):
     - **`Consumo` (`consumo`)**: Measures real consumption in the month of purchase (`getTxPurchaseMonth(tx)` / `getTxPurchaseDay(tx)`). When a card expense closes into a later statement (`tx.month !== monthKey`), `renderMovementRow` shows a muted **`Resumen <Mes>`** pill.
     - **`Resumen` (`resumen`)**: Measures cash + credit card charges billed in that statement month (`tx.month === monthKey`, due day `tx.day`), including 1-pago card purchases from the previous month that enter this month's statement and excluding post-closing purchases billed next month. In `Movimientos` (and as a jump card in `Inicio → Últimos movimientos`), past-month non-installment card items (`isPastMonthCardTx(tx, monthKey)`) are grouped into a dedicated expandable **`Tarjeta · Meses anteriores`** card (with `Compra <D> <Mes>` pills inside) so they stay clearly separated from the current month's daily movements.
   - Totals across `Inicio`, `Movimientos`, and `Análisis` always match 1:1 in whichever mode is active.
   - **Credit Card Statement Schedule (`getCardBillingOffset` / `Resúmenes de tarjeta` / `Cuotas`)**: Determines which statement month (`tx.month`) each installment or 1-pago card purchase is actually billed & paid to the bank:
     - `dueInNextMonth = card.dueDay < card.closeDay ? 1 : 0` (card closes late in month `M`, due early in `M+1`).
     - `postClosing = purchaseDay > card.closeDay ? 1 : 0`.
     - `billingOffset = dueInNextMonth + postClosing` (`0`, `1`, or `2` months).
     - `paidCardCycles` (`Ya lo pagué` / `Pagada ✓`) is purely a bank-settlement status toggle and never hides or defers transactions out of consumption or statement totals.
2. **Installment Visibility (`Movimientos` vs `Inicio` vs `Cuotas` vs `Análisis`)**:
   - Purchases in installments appear in `Movimientos` and `Inicio → Últimos movimientos` **only on their purchase month** (`currentInstallment === 1`, displaying the monthly cuota amount with `Cuota 1/N · Total $X` in the badge). Subsequent monthly cuotas (`currentInstallment > 1`, `isRecurringInstallment(tx)`) are hidden from `Movimientos` and `Últimos movimientos` so they don't clutter daily activity.
   - `Inicio` (`Gastos del mes`) and `Análisis` still include all active cuotas of the month so totals match 1:1. In `Movimientos`, whenever previous-month cuotas match the active filters, a dedicated expandable **`Cuotas anteriores`** drawer card appears at the top of the list (included in `Neto en vista actual`) listing each installment inline with a footer link (`Ver proyección y ciclos en Cuotas`) into the `Cuotas` tab.
   - The `Cuotas` tab is the dedicated card/installment hub: quick card filter strip (`Todas` | per-card) + interactive `Ciclos de tarjetas` cards (with days-to-close/due hints), 6-month projection, "Alivio del próximo mes" callout when plans finish (`currentInstallment === installments`), and separated **`Planes en cuotas`** (progress bar, total compra, end month, remaining balance) vs **`1 pago y devoluciones`** sections.
3. **Card Refunds (`Devolución`)**: A movement with `type === 'ingreso'` and `paymentMethod !== 'contado'` represents a credit card refund. It reduces that card's net cycle total and net monthly expenses without inflating cash income.
4. **Fixed ARS Snapshot for USD Transactions**: Live ARS/USD rates are fetched from `https://dolarapi.com/v1/dolares` (with cached offline fallback). When a `USD` transaction is saved, its `amount` in `ARS` is calculated and frozen using the selected `fxRate`, so historical totals never drift when future exchange rates move.
5. **Safe Deletions**:
   - Deleting a card stamps `paymentMethodName` on existing transactions/fixed bills so historical rows remain readable.
   - Deleting a category is blocked if only 1 category remains, and reassigns existing transactions/fixed bills to `otros` (or the first remaining category).
6. **Inicio Hero Hierarchy & Decluttered Layout**: `Inicio` tracks **monthly consumption by purchase date** (`getMonthConsumptionTransactions(monthKey)` matching `Análisis`) in the headline numbers (`Gastos del mes`, `Contado / Débito` vs `Tarjetas`), paired with a single-line daily **`Ritmo de gasto`** curve (`computeDailyCumulativeSeries(monthKey, filterMode)` with 3 segmented buttons `Ambos` | `Contado` | `Tarjeta` via `state.homeChartFilter`, vertical Y-axis, no card closing markers (removed by user request), an opt-in `vs. <MesAnt>` toggle OFF by default, and **finger scrubbing on the chart itself** (same behavior as the user's Inversian app: dashed cursor + dot follow the finger, the date and the **running total up to that day** (not that day's own spending, by explicit user request) appear next to the filters, and everything resets on release; no range bar or detail card, by explicit user request). `showHomeChartDay()` updates the DOM in place, never via `renderApp()`), followed by (2) `Por cobrar · Compartidos` (when non-empty), and (3) `Últimos movimientos` (5 most recent consumption rows sorted by purchase day). Credit card statement summaries (`Ciclos de tarjetas`) live exclusively in the `Cuotas` tab.
7. **Análisis Periods & Consumption-Date Model**: Supports `Día`, `Mes` (**daily `Evolución diaria` stacked bars** with vertical Y-axis, `1..daysInMonth`), `3M`, `Año`, and custom `Rango` (`Desde` / `Hasta` inclusive by `YYYY-MM-DD`), with interactive SVG Donut, adaptive Contado-vs-Tarjeta SVG Evolution chart with vertical Y-axis (`getNiceAxisMax`), dynamic payment split, Top 5 concepts, `Por etiqueta (#tags)` breakdown (when tagged expenses exist), and auto-generated insights. Uses `getTxAnalisisMonth(tx)` and `getTxSpendingDay(tx)`.
8. **Shared Expenses (`Gastos Compartidos`)**:
   - Any `gasto` can be split (`equal` or `custom`, with optional `includeMe`) among reusable `contacts`.
   - From creation onward, `getMyExpenseAmount(tx)` computes **only the user's real share (`myShare`)** in `Gastos del mes`, `Movimientos`, `Por categoría`, and `Análisis`, while `Cuotas` and `Resúmenes de tarjeta` preserve the **full bank charge (`tx.amount`)** so card statements and installments remain exact.
   - Whenever a card cycle has `bankTotal !== myRealTotal` (in `Inicio → Resúmenes de tarjeta` or `Cuotas → Ciclos de tarjetas`), an explicit `Tu parte: $ X · De terceros: $ Y` subline is shown.
   - Shared rows in `Movimientos` & `Inicio` display as a normal expense of `myShare` with a 1-tap expandable drawer showing full bill details (`Total pagado`, `Tu parte`, `Te deben / Cobrado`, participants) and direct `Gestionar cobros` / `Editar gasto` actions.
   - Open splits surface in **`Por cobrar · Compartidos`** on `Inicio` and via the **`Por cobrar`** filter chip in `Movimientos`.
   - Tapping a shared bill opens **`#split-detail-modal`** with live 1-tap participant paid checklist, WhatsApp-ready `Copiar resumen`, and `Cerrar cuenta` (marks all paid and settled without inflating income). Settled splits can be reopened (`Reabrir cuenta`).
9. **Card Statement Detail (`Resúmenes de tarjeta` & `Cuotas`)**:
   - Within `Inicio → Resúmenes de tarjeta` (`Vence este mes` / `Próximo resumen`) and `Cuotas → Ciclos de tarjetas`, card items are grouped per bank cycle on due-date basis (`tx.month === monthKey`) and sorted inside the expandable card drawer by purchase date descending (`purchaseMonth`, `purchaseDay`). `Inicio → Últimos movimientos` and `Movimientos` list individual consumption movements directly by real purchase date (`getTxSpendingDay(tx)`).
10. **Quick-Add Modal (`#tx-modal`) Date & Simplicity**:
   - New movements default to **today's real date** (`new Date()`), using native `<select>` controls (`#tx-day` and `#tx-month`, `16px` mobile for iOS scroll wheel) plus a toggleable inline mini-calendar popover (`#tx-mini-calendar`) with `<` / `>` month navigation and `Hoy` button.
   - Category chips use a single horizontal scrollable pill strip; **Dividir cuenta** and **Nota / #etiqueta** are collapsed behind compact toggle buttons by default for new movements and auto-expanded when editing a movement that has them.
11. **First-Time Onboarding Tutorial (`#tutorial-modal`) & Demo Mode**:
   - Fresh visitors with no `luma_finance_v1` in `localStorage` receive an enriched demo (`createDemoData()`) covering USD transactions (`ChatGPT Plus`), card shared bills (`Asado con amigos` on Visa), credit card refunds (`Reintegro Supermercado Visa`), post-closing 3-cuota purchases (`Mercado Libre · Parlante JBL`), settled/collapsed `Resumen · Mastercard BBVA`, pending `Visa Galicia`, and an interactive **Demo Mercado Pago Inbox** (`createDemoSyncItems()` seeded via `seedDemoSyncItemsIfNeeded()` when `isDemoData && !isSyncConfigured()`) showcasing open-split settlement (`Parrilla Don Julio` · `Sofi`), auto-detected shared bill (`Cervecería Antares` + 2 transfers), 2 identical transfers without a MP expense, and a regular 1-tap expense (`PedidosYa · Empanadas`).
   - When `settings.tutorialSeen === false`, `init()` opens `#tutorial-modal`: a concise 5-step guided tour that navigates tabs in the background (`inicio` → `cuotas` → `movimientos` → `analisis` → `inicio`). Pre-existing users missing `tutorialSeen` migrate to `tutorialSeen: true, isDemoData: false` so their workflow is uninterrupted.
   - While `settings.isDemoData === true`, `Inicio` shows a slim **Modo demo activo** banner (`Tutorial` / `Borrar demo`) and Step 5 of the tutorial offers **`Borrar demo y empezar de cero`** (via `clearDemoAndStartFresh()`, clearing `transactions`, `fixedBills`, `paidCardCycles`, and `contacts`, preserving `cards` & `categories`, and setting `tutorialSeen: true, isDemoData: false`). Replaying the tutorial from Settings (`#btn-open-tutorial`) on real user data (`isDemoData: false`) never offers to clear data.
12. **Mercado Pago Sync & Pending Inbox (`#sync-inbox-modal`)**:
   - Configured optionally in `#settings-modal` (**Sincronización · Mercado Pago**) using a private Google Apps Script Web App URL (`settings.sync.url`) and `SYNC_SECRET` (`settings.sync.secret`), backed by `integrations/mp-sync-apps-script.js`.
   - Fetches pending items silently on `init()` and `visibilitychange` (throttled to 2 min) via GET endpoints (`ping`, `list`, `mark`, `syncNow`) to avoid CORS preflight issues from GitHub Pages.
   - When MP sync is configured (`isSyncConfigured()`), `Inicio` always displays a Mercado Pago sync bar at the top: either a compact 1-line `Mercado Pago · Últ. sync HH:MM` bar with a direct **`Sincronizar`** button, or (when pending items exist) the green **Pendientes de Mercado Pago** banner with both a refresh icon button and **`Revisar`** opening `#sync-inbox-modal`, where each movement can be 1-tap loaded (`Cargar`, with auto-matched category), pre-filled into `#tx-modal` (`Editar`), or discarded (`✕`). Approved/dismissed IDs are stored both remotely in the Google Sheet and locally in `processedExternalIds` to prevent duplicates.
   - **Auto-Detection of Shared Bills (`detectSharedClusters`), Open-Split Auto-Settlement (`detectOpenSplitSettlements`) & Reimbursement Linking**: Inside `#sync-inbox-modal`, Cuentian automatically (1) matches incoming transfers against unpaid participants of open `Por cobrar` shared bills using global accent-insensitive name/prefix scoring (`scoreParticipantNameMatch`) plus a 1-tap participant selector (`¿Quién pagó?`) whenever multiple unpaid participants share the same amount (`Marcar pagado (<Nombre>) ✓`, auto-closing the split when the last participant pays), (2) detects when 1+ incoming transfers match a pending or recently saved expense (within `[-1, +6]` days) or when 2+ incoming transfers share the same amount within 5 days (`Confirmar compartido`), and (3) exposes a **`Compartido`** button on individual incoming transfers to manually link them against any recent expense. `integrations/mp-sync-apps-script.js` extracts sender names from `point_of_interaction.transaction_data.bank_info.payer` (`long_name`/`account_holder_name`), `payer`, `additional_info.payer`, `nickname`, `email` handle, and CSV counterparty columns.
   - **Learned Category Memory (`categoryMemory`)**: Every saved or edited `gasto` teaches `detectCategoryFromTitle` the normalized merchant → category mapping, taking priority over default keyword rules in both `#tx-modal` and `#sync-inbox-modal`.

13. **Data Safety**:
   - Never overwrite unreadable data with the demo. `loadState()` keeps the raw text in `luma_finance_v1_damaged` (downloadable from Ajustes), restores the daily copy `luma_finance_v1_backup`, or starts empty, and returns a notice to show.
   - `saveState()` returns `false` and shows an error toast when storage fails.
   - Exported backups never include `SYNC_SECRET` (`buildBackupPayload()`); importing keeps this device's secret for the same bridge.
14. **Months & Dates**: `SELECTABLE_MONTHS` is rebuilt by `rebuildSelectableMonths()` (first movement → 12 months ahead). Never hard-code the current month, day or month index; use `getTodayISO()`, `selectMonth()` and `getElapsedDaysInMonth()` (daily averages). `DEMO_MONTH` is only for demo data. Synced items always keep their real date.
15. **Exact Installments**: `getInstallmentPart()` gives the rounding remainder to the first installment, so the sum equals `planTotal`. Use `getPlanTotal(tx)` instead of `amount * installments`; plans created before v33 have no `planTotal` and fall back to that product.
16. **Shared Clusters**: Always read them through `getInboxClusters()`, both to render and to confirm; otherwise keys differ and the button does nothing.
17. **Deep Links (`?add=1`)**: `monto` goes through `parseMoneyInput()` (accepts `12.500,50`, `12,500.50`, `12500.5`, `12.500`) and is saved with today's date.
18. **Bridge Reliability**: `collectMercadoPagoReports()` uses `LockService`, processes every report after the last one, and the requested window grows after an outage (up to 59 days). **Checked with the user's real account (Dec 2026): `/v1/payments/search` returns 0 results for own expenses while `/v1/payments/{id}` works (8 of 10), so reports are the only way to discover new movements; do not retry replacing them with search.** `getSyncWarning()` shows bridge problems in `Inicio` and Ajustes.

---

## 5. iOS PWA Guardrails (DO NOT REGRESS)

- **No Outer Overscroll / Rubber-Banding**: On `@media (max-width: 480px), (display-mode: standalone)`, `html` is `height: 100%; overflow: hidden;` and `body` / `#app-shell` are pinned with `position: fixed; inset: 0; height: 100% !important; min-height: 0 !important; overflow: hidden;` (overriding Tailwind `min-h-screen` / `items-center` so iOS standalone never shifts or clips `#app-nav` at the bottom). Only `#main-content` and `.sheet-panel` scroll.
- **Dynamic Viewport Height (`--app-vh`)**: `syncViewportHeight()` tracks viewport height while ignoring transient soft-keyboard shrinks so bottom chrome never jumps awkwardly.
- **No iOS Input Auto-Zoom**: Keep `input, select, textarea { font-size: 16px !important; }` inside mobile media queries.
- **No Focus-Scroll Layout Shift**: Keep `#app-shell { overflow: clip; }` and always call `.focus({ preventScroll: true })` on modal inputs.
- **Safe Area Clearance**: Preserve `.safe-top` on `#app-header`, `.safe-bottom` on `#app-nav`, and `.sheet-safe-bottom` on all `.sheet-panel` modals so content never clips behind the iPhone Dynamic Island or Home Indicator.
- **Service Worker Cache**: Bump `CACHE_NAME` in `sw.js` on every update so installed iOS PWAs pick up changes automatically.
