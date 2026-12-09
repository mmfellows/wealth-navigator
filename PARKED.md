# Parked — 2026-12-09 08:57 on main

## Last session, in short
- Built the **Portfolio Analyst** (`/analyst`, Investing nav; brief in `docs/analyst-agent-brief.md`). Per bet: a blind research pass (tickers and horizon only) giving what changed, risks, opportunities, catalysts, industry trends and macro sensitivities with dated source links, then a thesis check once the thesis and position are revealed. Plus a portfolio view, follow-up chat and saved runs.
- Decisions the user made: inform only (no buy/sell/hold, no price targets; the one exception is flagging when evidence meets a bet's own "what would prove me wrong" criteria); active and planned non-Core bets individually, Core only as a total, Watchlist out; on demand first, weekly email later.
- Added a "What would prove me wrong" field to bets (Bets form and API field `invalidation`).
- Fixed two number problems found during testing: idle brokerage cash was counted both as cash and as a holding (`cd33d23`), and a bet's weight differed between the thesis check and the portfolio view (`23cf88c`).
- Moved the Bets page position calculation into `backend/services/portfolioByBet.js`; output checked identical before and after.
- Changed the budget check-in email from twice a month to weekly (Mondays 9am Pacific, first on Dec 7) in Firestore `report_settings/default`. Monthly, quarterly and annual lookbacks stay on.

## Where things stand
- Deployed: `23cf88c` on Vercel production, auto-deployed from `main`. Verified by two real runs through the signed-in Chrome session on the production site (one bet, then both; all sections, no errors, chat declined to give advice, saved run reopened after reload) and 11 checks in `backend/scripts/checkAnalyst.js`. The last commit (`23cf88c`) was verified by those checks and a reachable route only, not by a third paid run.
- Uncommitted: nothing.
- Blocked on: nothing. Tuning the analyst's guidance is meant to be done with the user, not alone.

## Open issues & ideas (carried forward)
- **Analyst: source quality.** The first briefing leaned on some lower-tier outlets (it labelled them unconfirmed). First thing to tune with the user.
- **Analyst: missing inputs.** Neither active bet has "prove me wrong" criteria; one has no thesis; one has no holdings assigned; the IPS has only a philosophy line, so "Against the IPS" has nothing to measure.
- **Analyst: later steps agreed, not started.** Weekly analyst email, Watchlist coverage, options positions, scoring saved briefings against outcomes.
- Analyst runs cost real API credit (web search on every bet). It can fall back to another model if the first refuses; the user was told and can switch that off.
- Analyst can only be tested end to end in production through a signed-in browser: no API key locally, and production rejects locally minted logins.
- **Ask panel still not confirmed working by the user.** The analyst uses the same SDK version and the same fallback option successfully in production, so those two suspects are cleared; the Ask route itself was not exercised.
- Weekly check-in: confirm the Dec 7 email arrived. The Dec 2 monthly lookback did go out.
- **Project lives in iCloud Drive** and most of `node_modules` is evicted, so local `node` fails. This session built and tested in a scratch clone and pushed from there. Lasting fix: move the repo out of `~/Documents`.
- 2027 plan gaps the user has not closed: travel budget far below last year's actual; several budget lines have no transactions because merchants are filed under other subcategories (vehicle insurance, gym, rideshares, tools & education).
- Trips have no advance bookings attached (flights, hotels paid ahead), so trip totals understate real cost.
- "Keep the budget" on a recommendation is not remembered; the alert stays until the numbers converge.
- A trip cannot be attached from the Expenses page, only from the trip itself.
- No yearly travel allowance that trips draw down; offered, not requested.
- Taxes are deliberately left out of the Year Plan (user will retain tax in the business account). Savings chart therefore excludes taxes.
- Tax payments still show on the Expenses page in their own tile; user was offered to hide them, no answer yet.
- Colour classes with opacity on theme variables (e.g. `border-ever-orange/30`) do not render a tint. Cosmetic.
- `firestore.indexes.json` indexes are not deployed to Firebase; queries are sorted or filtered in memory to avoid them (the analyst's run list too).
- **Idea (user, 2026-11-21): a virtual pet whose health reflects financial health.** Tamagotchi-style animal on its own page that thrives when budgets are on track. To decide when starting: which signals drive which states, how quickly it reacts, and an original look for the creature.
- **Capital One sync errors (logged 2026-11-21, no action wanted yet).** Two failed requests per sync (holdings, investment transactions, "status code 400") on what is a savings account; probably not applicable. Confirm, then stop requesting them or hide the failure.
- Pre-existing log noise: express-rate-limit warns about `X-Forwarded-For` because `trust proxy` is not set.
- Vercel CLI is old (56.x vs 68.x). `@anthropic-ai/sdk` is 0.113 (latest 1.x, a major bump); the analyst works around it with its own loop.

## Next steps
1. With the user: add "prove me wrong" criteria and theses to the bets, then run the analyst and read a briefing together.
2. Tune the analyst's guidance with the user, starting with which sources it may rely on.
3. Fill in measurable IPS targets so the portfolio view can compare against them.
4. Once briefings read well: the weekly analyst email.
5. Confirm the Dec 7 weekly check-in arrived, and ask whether the Ask panel works.
6. Get the repo out of iCloud so local dev works again.

## Resume
`/park resume` — or just ask for the recap.
