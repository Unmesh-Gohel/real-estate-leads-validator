# Real Estate Buyer Lead Scorer + Cost Benefit Analyzer (Azure)

Two tools in one Azure app:

1. **Buyer Lead Scorer** (`leads.html`): upload a buyer lead export from any CRM. It tells you who is ready to buy, how soon, what each lead is worth in commission, and the dollar case for automating follow-up.
2. **Cost Benefit Analyzer** (`index.html`): NPV, ROI, payback, risk and impact for any decision. The lead scorer feeds its dollar case into this.

## Buyer Lead Scorer

**Try it:** run `python3 dev_server.py`, open http://localhost:8080/leads.html, click **Use 60 sample leads**, then **Score my leads**.

### How it works
1. **Import.** CSV or Excel (.xlsx). The file is read in the browser.
2. **Match columns.** It guesses which column is which (works with Follow Up Boss, kvCORE, Lofty, Sierra, HubSpot or a spreadsheet). You fix anything it got wrong.
3. **Score.** Each buyer gets a **readiness score (0-100)** and an **estimated days to buy**, then lands in a segment:

| Segment | Buys in | What to do |
|---|---|---|
| Hot | 0-30 days | Call today. Book a showing this week. |
| Warm | 31-90 days | Check in weekly. Send new listings that match. |
| Nurture | 90+ days | Monthly drip: market updates and a pre-approval nudge. |

Leads quiet for 60+ days get a "re-engage" action instead.

### What goes into the score

| Signal | Points (max) | Notes |
|---|---|---|
| Financing | 25 | Cash or pre-approved 25, in progress 12, none 0 |
| Timeline | 22 | ASAP / under 30 days 22, 1-3 months 16, 3-6 months 9, 6-12 months 4 |
| Reason to move | 15 | Strong (job move, lease ending, divorce, new baby) 15, moderate 8, "just looking" 1 |
| Recent activity | 13 | Last 3 days 13, this week 10, 2 weeks 7, this month 4 |
| Showings attended | 12 | 3+ showings 12, 2 = 9, 1 = 6 |
| Has a budget | 8 | |
| Saved homes / site visits | 5 | |
| Must sell a home first | -6 | |

Days to buy starts from the buyer's stated timeline, then moves with behaviour: a high score halves it, a low score stretches it, no financing means at least 45 days, 60+ days quiet adds 90, a home to sell adds 30.

### The dollar case
- **Expected commission per lead** = budget x commission % x chance of closing. Chance of closing = segment close rate x readiness.
- **Automation ROI per segment**: today's manual follow-up cost, hours saved, extra deals from faster and steadier follow-up, extra commission, year 1 ROI.
- The whole thing runs through the cost benefit engine: **NPV, ROI, payback and a 5,000-run Monte Carlo**. Click **Open full cost benefit analysis** to see the full breakdown.

Every number (commission %, close rates, hours per lead, lift from automation, setup cost, tools per month) can be changed under **Your numbers**.

The defaults are cautious placeholders. Swap in the realtor's real close rates before showing them the numbers.

### Lead API (for n8n, Make, Zapier)

| Method | Route | What it does |
|---|---|---|
| POST | `/api/leads/fields` | Send `{"headers": [...]}`, get the guessed column mapping |
| POST | `/api/leads/score` | Send `{"rows": [...], "mapping": {...}?, "settings": {...}?, "asOf": "YYYY-MM-DD"?}` |

`rows` are raw rows straight from the CRM export. Leave out `mapping` and it guesses. Up to 5,000 leads per call.

---

# Cost Benefit Analyzer

A web tool that tells you if a project is worth the money. You list the costs and benefits of each option. It gives you NPV, ROI, payback, the odds of making money, what could go wrong, and a plain-English recommendation.

Built from the techniques in *cost benefit analysis.docx*.

## What it does (mapped to the document)

| Technique in the document | Where it lives in the tool |
|---|---|
| List all costs and benefits, put a dollar value on each | Step 2 line items (low / likely / high, years, growth) |
| Business data evaluation (financial, operational, market, HR data) | "Data type" on every line + Data quality panel (score, gaps, value by data type) |
| Time value of money (discounting) | Discount rate in step 1; year-by-year table |
| Benefit-cost ratio, NPV, IRR, ROI | Compare table + Deep dive tiles |
| Range estimates instead of single guesses | Low / Likely / High on every line |
| Scenario planning | Worst / Base / Best case chart |
| Sensitivity analysis | "What moves the result most" tornado chart (incl. discount rate +/- 2 pts) |
| Monte Carlo simulation | 100 to 20,000 runs, chance of profit, P10 to P90 range, histogram |
| Implementation delays and adoption curves | "Ramp yrs" per benefit line, "From yr" start |
| Economic impact: direct, indirect, induced | Economic impact panel (multipliers set in step 1) |
| Qualitative factors you can't price | Weighted factor scores per option |
| Compare alternatives | Multiple options, ranked, with a verdict |
| Document assumptions | Assumptions box, saved with the analysis |
| Post-implementation review | Enter actual results per year, see plan vs actual |

## How it is built

```
Browser  ──>  Azure Static Web App (frontend/)
                  │
                  └── /api/*  ──>  Azure Functions, Python (api/)
                                      ├── cba_engine.py   all the math, no extra packages
                                      ├── Azure Table Storage   saved analyses (optional)
                                      └── Azure OpenAI          written memo (optional)
```

API routes (also usable from n8n, Make, Zapier, Power Automate):

| Method | Route | What it does |
|---|---|---|
| GET | `/api/health` | Shows which optional services are on |
| POST | `/api/analyze` | Runs the full analysis. Send the JSON from `samples/` |
| POST | `/api/summary` | Decision memo (Azure OpenAI if on, else built-in text) |
| GET/POST | `/api/analyses` | List / save analyses |
| GET/DELETE | `/api/analyses/{id}` | Load / delete one |
| PUT | `/api/analyses/{id}/actuals` | Record actual results for the post-launch review |

## Try it on your laptop (no Azure needed)

```bash
python3 dev_server.py
# open http://localhost:8080
```

## Deploy to Azure

You need: an Azure subscription, the Azure CLI (`az login`), and Node.js 18+.

```bash
./deploy.sh my-cba-rg            # app + storage
./deploy.sh my-cba-rg --openai   # also turns on Azure OpenAI summaries
```

The script prints your live URL at the end.

**Auto-deploy from GitHub:** push this folder to a repo, add the token the script prints as the repo secret `AZURE_STATIC_WEB_APPS_API_TOKEN`. Every push to `main` runs the tests, then deploys. Pull requests get their own preview URL.

### What it costs to run
- Static Web App Free plan: $0.
- Table Storage: cents per month at this size.
- Azure OpenAI (optional, gpt-4o-mini): well under 1 cent per summary.

### Lock it down
The app is open to anyone with the link. To require sign-in, switch to the Standard plan and change the `/api/*` route in `frontend/staticwebapp.config.json` from `anonymous` to `authenticated`. Saved analyses are then kept per user automatically.

## Run the tests

```bash
pip install pytest
pytest -q tests
```

## Input format

See `samples/automation-roi.json`. Each line item:

```json
{ "label": "Staff hours saved", "type": "benefit", "category": "operational",
  "low": 15000, "base": 25200, "high": 30000,
  "startYear": 1, "endYear": 3, "growth": 0.03, "rampYears": 1,
  "source": "Time log: 15 hrs/wk x 48 wks x $35" }
```

- Amounts are per year. Year 0 = upfront.
- `growth` is a yearly change (0.03 = 3%).
- `rampYears` phases a benefit in (1 = half in the first year, full after).
- `category`: financial, operational, market, hr, other.

## How the numbers are worked out
- **NPV** = present value of benefits minus present value of costs.
- **ROI** = NPV / present value of costs. Simple ROI (no discounting) is shown too.
- **BCR** = PV benefits / PV costs. Above 1.0 means it pays.
- **IRR** = the discount rate where NPV hits zero.
- **Monte Carlo** draws each line from a triangle shape (low, likely, high) thousands of times.
- **Economic impact**: Indirect = PV of costs x local spend share x indirect multiplier. Induced = (PV benefits + indirect) x induced multiplier. These are rough. Use multipliers from your region or industry if you have them.
- **Verdict**: Strong go = NPV above 0 and 80%+ chance of profit. Go with risk controls = 60%+. Marginal = NPV above 0 but under 60%.

## No-server demo

`frontend/engine.js` is a JavaScript copy of both Python engines. Set `window.CBA_BROWSER_MODE = true` before loading it and every `/api/*` call is answered inside the page, so the tool runs as static files with no backend (good for demos and sales calls). The Python API stays the source of truth for the Azure deployment. Both give the same lead scores on the sample data.
