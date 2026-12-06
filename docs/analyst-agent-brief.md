# Portfolio Analyst — Feature Brief

**Date:** 2026-12-06
**Goal:** An agent in the investing area that Matt can pull up to analyse his present portfolio: a risk and opportunity analysis per bet, upcoming catalysts, industry trends and the macro factors that bear on each bet, plus a portfolio-level view. It informs; it does not advise.

## Decisions already made

1. **Inform only.** No buy/sell/hold, no price targets of its own. The one exception: it flags when evidence meets a bet's own "what would prove me wrong" criteria.
2. **Coverage.** Each active or planned non-Core bet gets its own briefing. The synthetic Core (retirement) appears only in the portfolio view. Watchlist is out of scope for now.
3. **On demand.** A page Matt opens and runs. A scheduled weekly email is a later step, once the briefings are tuned.

## What exists today (grounding)

- `backend/services/aiResearchService.js` + `src/pages/Research.tsx`: one non-streaming Claude call with a portfolio summary. No tools, no live data; its prompt says it has no live market data. It cannot do catalysts or macro. It stays as it is.
- `backend/services/financeChatService.js` and `planningChatService.js`: the pattern to reuse. Tools built per user, a streaming tool loop, SSE events to the page (`text`, `tool`, `scenario`), threads persisted in Firestore.
- `backend/services/snapshotService.js` `computeSnapshot(userId)`: the single source of truth for holdings, values and bucketing into bets. All portfolio numbers come from here.
- `backend/services/stockService.js`: quotes and basic fundamentals (Yahoo, Alpha Vantage fallback).
- `bets` documents carry `name`, `type`, `tickers[]`, `status`, `thesis`, dates. There is no field for what would falsify the thesis.
- `investment_policy_statements`: Matt's IPS, available as context for the portfolio view.

## What gets built

### A1. "What would prove me wrong" on each bet

A new free-text `invalidation` field on bets (API + the Bets form). It is the yardstick the analyst checks evidence against. Not available on the synthetic Core. Optional; the analyst notes when it is missing.

### A2. Analyst service (`backend/services/analystService.js`)

Runs on the Messages API with a hand-written streaming loop, like the existing chats. Model `claude-opus-5-5`, adaptive thinking.

**Tools**

- Web search and web fetch (Anthropic server tools) for news, filings, event dates, sector and macro reporting.
- `get_bet_position(bet_id)`: value, weight in invested assets, cost basis and gain/loss where known, holdings by ticker. Computed by the app.
- `get_quote_and_fundamentals(ticker)`: price, market cap, the fundamentals `stockService` can supply.
- `get_portfolio_exposure()`: allocation by bet type, top holdings, concentration, cash, Core total.
- `get_ips()`: the IPS text and targets.

**Two passes per bet**

1. *Blind research.* The model gets the tickers and the bet's horizon (Long/Mid/Short) only. No thesis, no invalidation text, no cost basis, no gain/loss. It researches and writes the facts sections.
2. *Thesis check.* The thesis and invalidation criteria are then revealed, and it writes the thesis check against the evidence it already gathered.

The split is enforced in code (two requests, the first without the withheld fields), not left to the prompt.

**Fixed briefing sections**

1. What changed since the last briefing (or "nothing material")
2. Risks: each with basis, source and date
3. Opportunities: same standard as risks
4. Upcoming catalysts: dated, with source; "date not confirmed" where it isn't
5. Industry trends
6. Macro sensitivities: rates, dollar, commodities, policy, and the direction of each effect on this bet
7. Thesis check: evidence for, evidence against, and whether any invalidation criterion is met, partly met or not met

**Portfolio view** (one further run after the bets): concentration, bets that share an underlying driver, exposure against the IPS, Core at the level of its total only.

### A3. Objectivity rules (in the system prompt, and checked in tests)

- No recommendations or price targets. Reports third-party consensus only as attributed fact.
- Every factual claim carries a source and a date. Facts and the model's inferences are labelled separately.
- Bull and bear cases are held to the same evidentiary standard, and neither is padded to balance the other.
- Numbers about Matt's own position come from tools, never from the model's arithmetic.
- "Nothing material" is a valid answer for any section.
- States plainly when a source could not be found or is stale.

### A4. API (`backend/routes/analyst.js`, mounted at `/api/analyst`, authenticated)

- `POST /runs`: start a run; returns the run id and the list of bets to brief.
- `POST /runs/:id/bets/:betId`: brief one bet, streamed as SSE. One request per bet keeps each inside the function time limit.
- `POST /runs/:id/portfolio`: the portfolio view, streamed.
- `GET /runs`, `GET /runs/:id`: saved runs.
- `POST /runs/:id/chat`: follow-up questions on a run, streamed, with the same tools and rules.

Saved in `analyst_runs` (one doc per run: per-bet briefings, sources, portfolio view, model, timestamps). Lists are sorted in memory to avoid a new Firestore index.

### A5. Page (`src/pages/Analyst.tsx`, route `/analyst`, in the investing nav)

- "Run analysis" starts a run and briefs the bets one after another, each streaming into its own card with a status line showing what the agent is doing.
- Each card shows the fixed sections, with sources as links.
- Portfolio view at the top once the bets finish.
- Past runs in a side list; opening one shows it as saved.
- A follow-up chat box under the run.

## Out of scope for now

Scheduled email, Watchlist coverage, options positions, scoring past briefings against outcomes (the saved runs make this possible later).

## Done means

- A1 to A5 built; `tsc` and `vite build` pass.
- Tools unit-checked against real data (position numbers match the Bets page).
- The blind pass verified in code: the first request contains no thesis, invalidation text, cost basis or gain/loss.
- At least one real end-to-end run against the Claude API, with the output read against the objectivity rules: no recommendations, every claim sourced and dated, all seven sections present.
- Deployed, and the page loaded in production.

## Known constraints

- No `ANTHROPIC_API_KEY` locally; the key lives on Vercel. End-to-end runs may have to happen against a deployment.
- The repo sits in iCloud and files get evicted; build and test in a scratch clone.
- Local dev reads and writes the production Firestore.
- Each run uses web search across every bet, so a full run costs real API spend. Tests should run one bet, not the whole portfolio.
