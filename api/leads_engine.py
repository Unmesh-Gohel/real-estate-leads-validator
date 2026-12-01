"""
Real estate buyer leads: readiness + urgency scoring, segments, commission
value, and the dollar case for automating follow-up.

Pure Python, no extra packages. Uses cba_engine for the NPV / ROI / Monte Carlo
part so the dollar case follows the same cost benefit method as the rest of
the tool.

Flow:
  raw rows (any CRM export)  --guess_mapping/map_rows-->  clean leads
  clean leads  --score_lead-->  readiness score, days to buy, segment, reasons
  scored leads + settings  --pipeline/automation_roi-->  dollar case
"""

from __future__ import annotations

import re
from datetime import date, datetime
from statistics import median
from typing import Any

from cba_engine import analyze as cba_analyze

MAX_LEADS = 5000

# ---------------------------------------------------------------------------
# Fields and column guessing
# ---------------------------------------------------------------------------

FIELDS: dict[str, dict[str, Any]] = {
    "name":          {"label": "Buyer name", "synonyms": ["name", "full name", "contact", "contact name", "buyer", "lead name", "client"]},
    "firstName":     {"label": "First name", "synonyms": ["first name", "firstname", "first", "fname", "given name"]},
    "lastName":      {"label": "Last name", "synonyms": ["last name", "lastname", "last", "lname", "surname", "family name"]},
    "email":         {"label": "Email", "synonyms": ["email", "e-mail", "email address", "primary email"]},
    "phone":         {"label": "Phone", "synonyms": ["phone", "mobile", "cell", "phone number", "primary phone", "telephone"]},
    "source":        {"label": "Lead source", "synonyms": ["source", "lead source", "channel", "origin", "how did you hear"]},
    "financing":     {"label": "Pre-approval / financing", "synonyms": ["pre-approval", "preapproval", "pre approved", "preapproved", "pre-approved", "mortgage status", "financing", "finance status", "loan status", "lender status", "mortgage"]},
    "budget":        {"label": "Budget / price", "synonyms": ["budget", "price range", "max price", "price", "price max", "purchase price", "target price", "budget max"]},
    "timeline":      {"label": "Timeline to buy", "synonyms": ["timeline", "timeframe", "time frame", "move date", "when", "buying timeline", "purchase timeframe", "move timeline", "target move"]},
    "moveReason":    {"label": "Reason for moving", "synonyms": ["reason", "reason for moving", "move reason", "motivation", "why moving", "buying reason"]},
    "lastActivity":  {"label": "Last activity date", "synonyms": ["last activity", "last contact", "last touch", "last contacted", "last engagement", "last active", "last seen", "last login", "updated"]},
    "showings":      {"label": "Showings attended", "synonyms": ["showings", "showings attended", "tours", "homes toured", "home tours", "visits attended", "appointments"]},
    "savedHomes":    {"label": "Saved / favorited homes", "synonyms": ["saved homes", "favorites", "favorited", "saved listings", "saved properties", "likes"]},
    "siteVisits":    {"label": "Website visits / email opens", "synonyms": ["site visits", "website visits", "visits", "sessions", "email opens", "opens", "engagement", "page views", "property views"]},
    "homeToSell":    {"label": "Has a home to sell", "synonyms": ["home to sell", "needs to sell", "selling home", "contingent", "current home", "has home to sell"]},
    "firstTimeBuyer": {"label": "First-time buyer", "synonyms": ["first time buyer", "first-time buyer", "first time", "ftb"]},
    "created":       {"label": "Lead created date", "synonyms": ["created", "created date", "date created", "lead date", "registered", "sign up date", "date added"]},
    "agent":         {"label": "Assigned agent", "synonyms": ["agent", "assigned agent", "assigned to", "owner", "lead owner", "realtor"]},
}


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(s).lower()).strip()


def guess_mapping(headers: list[str]) -> dict[str, str | None]:
    """Best-guess column for each field. Exact synonym beats partial match."""
    normed = {h: _norm(h) for h in headers}
    used: set[str] = set()
    mapping: dict[str, str | None] = {}
    # Pass 1 exact, pass 2 "contains". In each pass the longest synonym wins first,
    # so "last activity" claims its column before "last" can.
    pairs = sorted(((f, _norm(syn)) for f, spec in FIELDS.items() for syn in spec["synonyms"]), key=lambda p: -len(p[1]))
    for exact in (True, False):
        for field, s in pairs:
            if mapping.get(field):
                continue
            for h, n in normed.items():
                if h in used:
                    continue
                hit = (n == s) if exact else (len(s) > 3 and f" {s} " in f" {n} ")
                if hit:
                    mapping[field] = h
                    used.add(h)
                    break
    return {f: mapping.get(f) for f in FIELDS}


# ---------------------------------------------------------------------------
# Value parsing
# ---------------------------------------------------------------------------

def parse_money(v: Any) -> float | None:
    """'$450k', '450,000', '400-500k', '$1.2M', '400000 - 500000' -> number (midpoint for ranges)."""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v) if v > 0 else None
    s = str(v).lower().replace(",", "").replace("$", "").strip()
    if not s:
        return None
    parts = re.findall(r"(\d+(?:\.\d+)?)\s*([km]?)", s)
    vals = []
    suffix_all = "m" if s.rstrip().endswith("m") else "k" if s.rstrip().endswith("k") else ""
    for num, suf in parts:
        x = float(num)
        suf = suf or suffix_all
        if suf == "k":
            x *= 1_000
        elif suf == "m":
            x *= 1_000_000
        elif x < 10_000 and suffix_all == "":
            # "450" in a price column almost always means 450k
            x *= 1_000 if x >= 50 else 1
        vals.append(x)
    vals = [x for x in vals if x >= 10_000]
    if not vals:
        return None
    return sum(vals[:2]) / len(vals[:2])


def parse_int(v: Any) -> int:
    if v is None or v == "":
        return 0
    try:
        return max(0, int(float(str(v).replace(",", "").strip())))
    except ValueError:
        m = re.search(r"\d+", str(v))
        return int(m.group()) if m else 0


DATE_FORMATS = ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%d-%m-%Y", "%Y/%m/%d", "%b %d, %Y", "%B %d, %Y", "%d %b %Y", "%m-%d-%Y", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%m/%d/%Y %H:%M")


def parse_date(v: Any) -> date | None:
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    if isinstance(v, (int, float)) and 20000 < v < 80000:  # Excel serial date
        return date.fromordinal(date(1899, 12, 30).toordinal() + int(v))
    s = str(v).strip()
    if re.fullmatch(r"\d{5}(\.\d+)?", s):  # Excel serial date sent as text
        return parse_date(float(s))
    s = re.sub(r"(\.\d+)?(Z|[+-]\d\d:?\d\d)$", "", s)
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def parse_yes(v: Any) -> bool | None:
    if v is None or v == "":
        return None
    s = _norm(v)
    if s in ("y", "yes", "true", "1", "contingent", "needs to sell", "must sell"):
        return True
    if s in ("n", "no", "false", "0", "none", "already sold", "sold", "renting", "renter"):
        return False
    return None


def parse_financing(v: Any) -> str:
    s = _norm(v)
    if not s:
        return "unknown"
    if "cash" in s:
        return "cash"
    if s in ("no", "n", "none", "false", "not started") or re.search(r"\b(not|no|needs?|haven t|hasn t|without)\b", s):
        return "none"
    if any(k in s for k in ("progress", "pending", "applied", "process", "working", "submitted", "review", "started")):
        return "in_progress"
    if any(k in s for k in ("approved", "approval", "yes", "qualified", "letter")) or s in ("y", "true"):
        return "preapproved"
    return "unknown"


def parse_timeline_days(v: Any) -> int | None:
    """Turn 'ASAP', '0-3 months', '6-12 mo', '30 days', '2027-03-01', '1 year+' into days."""
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)):
        return int(v)  # assume days when a bare number is given
    s = _norm(v)
    if not s:
        return None
    if any(k in s for k in ("asap", "immediately", "now", "urgent", "this month", "right away")):
        return 14
    if any(k in s for k in ("just looking", "browsing", "curious", "not sure", "unsure", "someday", "no rush", "unknown")):
        return 365
    d = parse_date(v)
    if d:
        return None if d.year < 2000 else ("DATE", d)  # type: ignore[return-value]
    nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", s)]
    if not nums:
        if "year" in s:
            return 365
        if "month" in s:
            return 30
        return None
    # Midpoint of a range: '3-6 months' -> 4.5 months. '12+' -> 12.
    n = nums[0] if len(nums) == 1 else (nums[0] + nums[1]) / 2
    if "day" in s:
        return int(n)
    if "week" in s or re.search(r"\bwk", s):
        return int(n * 7)
    if "year" in s or re.search(r"\byr", s):
        return int(n * 365)
    return int(n * 30)  # default unit: months


STRONG_REASONS = ("relocat", "job", "transfer", "lease", "rent end", "divorce", "baby", "sold", "closing", "estate", "military", "pcs", "school year", "new job", "retire")
MODERATE_REASONS = ("family", "upsiz", "downsiz", "bigger", "smaller", "invest", "first home", "first time", "school", "commute", "married", "wedding")
WEAK_REASONS = ("just looking", "browsing", "curious", "someday", "dream", "not sure")


def reason_strength(v: Any) -> str:
    s = _norm(v)
    if not s:
        return "unknown"
    if any(k in s for k in WEAK_REASONS):
        return "weak"
    if any(k in s for k in STRONG_REASONS):
        return "strong"
    if any(k in s for k in MODERATE_REASONS):
        return "moderate"
    return "moderate"


# ---------------------------------------------------------------------------
# Mapping raw rows -> clean leads
# ---------------------------------------------------------------------------

def map_rows(rows: list[dict], mapping: dict[str, str | None] | None = None) -> list[dict]:
    if not isinstance(rows, list):
        raise ValueError("rows must be a list")
    if len(rows) > MAX_LEADS:
        raise ValueError(f"Up to {MAX_LEADS} leads per run")
    if not rows:
        return []
    if not mapping:
        mapping = guess_mapping(list(rows[0].keys()))

    def get(row: dict, field: str) -> Any:
        col = mapping.get(field)
        v = row.get(col) if col else None
        return v.strip() if isinstance(v, str) else v

    leads = []
    for i, row in enumerate(rows):
        name = get(row, "name") or " ".join(x for x in (get(row, "firstName"), get(row, "lastName")) if x) or get(row, "email") or f"Lead {i + 1}"
        timeline_raw = get(row, "timeline")
        leads.append({
            "row": i + 1,
            "name": str(name)[:120],
            "email": str(get(row, "email") or "")[:160],
            "phone": str(get(row, "phone") or "")[:40],
            "source": str(get(row, "source") or "Unknown")[:60] or "Unknown",
            "agent": str(get(row, "agent") or "")[:60],
            "financingRaw": str(get(row, "financing") or "")[:60],
            "financing": parse_financing(get(row, "financing")),
            "budget": parse_money(get(row, "budget")),
            "timelineRaw": str(timeline_raw or "")[:60],
            "timelineDays": parse_timeline_days(timeline_raw),
            "moveReason": str(get(row, "moveReason") or "")[:120],
            "reasonStrength": reason_strength(get(row, "moveReason")),
            "lastActivity": parse_date(get(row, "lastActivity")),
            "created": parse_date(get(row, "created")),
            "showings": parse_int(get(row, "showings")),
            "savedHomes": parse_int(get(row, "savedHomes")),
            "siteVisits": parse_int(get(row, "siteVisits")),
            "homeToSell": parse_yes(get(row, "homeToSell")),
            "firstTimeBuyer": parse_yes(get(row, "firstTimeBuyer")),
        })
    return leads


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------

DEFAULT_SETTINGS: dict[str, Any] = {
    "commissionRate": 0.025,        # buyer-side commission
    "defaultPrice": 400_000,        # used when a lead has no budget
    "closeRate": {"hot": 0.30, "warm": 0.12, "nurture": 0.04},
    "listMonths": 3,                # how many months of leads this file holds
    # Follow-up today (manual)
    "manualHoursPerLeadMonth": {"hot": 2.0, "warm": 1.0, "nurture": 0.5},
    "followUpCoverage": {"hot": 0.9, "warm": 0.5, "nurture": 0.2},  # share of leads that actually get followed up today
    "hourlyValue": 50,
    # Automation
    "setupCost": 5000,
    "monthlyToolCost": 300,
    "hoursSavedPct": 0.6,
    "conversionLift": {"hot": 0.05, "warm": 0.15, "nurture": 0.30},  # relative lift in close rate
    "horizonYears": 3,
    "discountRate": 0.10,
}

SEGMENTS = ("hot", "warm", "nurture")
SEGMENT_LABEL = {"hot": "Hot (0-30 days)", "warm": "Warm (31-90 days)", "nurture": "Nurture (90+ days)"}
NEXT_ACTION = {
    "hot": "Call today. Book a showing this week.",
    "warm": "Check in weekly. Send new listings that match.",
    "nurture": "Monthly drip: market updates and a pre-approval nudge.",
}


def _merge_settings(s: dict | None) -> dict:
    out = {k: (dict(v) if isinstance(v, dict) else v) for k, v in DEFAULT_SETTINGS.items()}
    for k, v in (s or {}).items():
        if k not in out:
            continue
        if isinstance(out[k], dict) and isinstance(v, dict):
            for seg in SEGMENTS:
                if v.get(seg) not in (None, ""):
                    out[k][seg] = float(v[seg])
        elif v not in (None, ""):
            out[k] = float(v)
    if out["commissionRate"] > 1:
        out["commissionRate"] /= 100
    if out["discountRate"] > 1:
        out["discountRate"] /= 100
    out["horizonYears"] = int(max(1, min(10, out["horizonYears"])))
    out["listMonths"] = max(0.25, out["listMonths"])
    return out


def score_lead(lead: dict, as_of: date) -> dict:
    pts: list[tuple[str, int]] = []

    fin = lead["financing"]
    pts.append({"cash": ("Cash buyer", 25), "preapproved": ("Pre-approved", 25), "in_progress": ("Pre-approval in progress", 12),
                "none": ("Not pre-approved", 0), "unknown": ("Financing unknown", 4)}[fin])

    if lead["budget"]:
        pts.append(("Has a budget", 8))

    t = lead["timelineDays"]
    if isinstance(t, tuple):  # an actual date was given
        t = max(0, (t[1] - as_of).days)
        lead["timelineDays"] = t
    if t is None:
        pts.append(("No timeline given", 4))
    elif t <= 30:
        pts.append((f"Timeline: {lead['timelineRaw'] or str(t) + ' days'}", 22))
    elif t <= 90:
        pts.append(("Wants to buy in 1-3 months", 16))
    elif t <= 180:
        pts.append(("Wants to buy in 3-6 months", 9))
    elif t <= 365:
        pts.append(("Buying in 6-12 months", 4))
    else:
        pts.append(("Buying in 12+ months", 0))

    rs = lead["reasonStrength"]
    pts.append({"strong": (f"Strong reason to move ({lead['moveReason']})", 15), "moderate": ("Moderate reason to move", 8),
                "weak": ("Just looking", 1), "unknown": ("Reason to move unknown", 4)}[rs])

    sh = lead["showings"]
    if sh:
        pts.append((f"{sh} showing{'s' if sh != 1 else ''} attended", 12 if sh >= 3 else 9 if sh == 2 else 6))

    days_idle = (as_of - lead["lastActivity"]).days if lead["lastActivity"] else None
    lead["daysSinceActivity"] = days_idle
    if days_idle is None:
        pts.append(("No activity date", 3))
    elif days_idle <= 3:
        pts.append(("Active in the last 3 days", 13))
    elif days_idle <= 7:
        pts.append(("Active this week", 10))
    elif days_idle <= 14:
        pts.append(("Active in the last 2 weeks", 7))
    elif days_idle <= 30:
        pts.append(("Active this month", 4))
    elif days_idle <= 60:
        pts.append(("Quiet for 1-2 months", 1))
    else:
        pts.append((f"Gone quiet ({days_idle} days)", 0))

    online = lead["savedHomes"] + lead["siteVisits"] / 3
    if online:
        pts.append(("Saving homes / visiting site", min(5, round(online))))

    if lead["homeToSell"] is True:
        pts.append(("Must sell a home first", -6))

    score = max(0, min(100, sum(p for _, p in pts)))

    # Estimated days until purchase: start from the stated timeline, then adjust by behaviour.
    days = t if t is not None else 180
    if score >= 75:
        days *= 0.5
    elif score >= 60:
        days *= 0.75
    elif score < 35:
        days = days * 1.5 + 60
    if fin in ("none", "unknown") and days < 45:
        days = 45  # can't close fast without money lined up
    if days_idle is not None and days_idle > 60:
        days += 90
    if lead["homeToSell"] is True:
        days += 30
    days = int(round(days))

    segment = "hot" if days <= 30 else "warm" if days <= 90 else "nurture"
    reasons = [label for label, p in sorted(pts, key=lambda x: -abs(x[1])) if p != 0][:4]
    risks = [label for label, p in pts if p <= 1 and label not in ("Has a budget",)]

    return {
        **lead,
        "readiness": score,
        "estDaysToBuy": days,
        "segment": segment,
        "reasons": reasons,
        "risks": risks[:3],
        "nextAction": NEXT_ACTION[segment] if not (days_idle and days_idle > 60) else "Re-engage: they went quiet. Send a short personal check-in.",
    }


# ---------------------------------------------------------------------------
# Pipeline + automation ROI
# ---------------------------------------------------------------------------

def score_all(payload: dict) -> dict:
    rows = payload.get("rows")
    if rows is None and payload.get("leads") is not None:
        rows = payload["leads"]
    if not isinstance(rows, list) or not rows:
        raise ValueError("Send at least one lead in 'rows'")
    as_of = parse_date(payload.get("asOf")) or date.today()
    settings = _merge_settings(payload.get("settings"))
    leads = map_rows(rows, payload.get("mapping"))

    budgets = [l["budget"] for l in leads if l["budget"]]
    fallback_price = median(budgets) if budgets else settings["defaultPrice"]

    scored = []
    for l in leads:
        s = score_lead(l, as_of)
        price = s["budget"] or fallback_price
        base_rate = settings["closeRate"][s["segment"]]
        s["closeProbability"] = round(min(0.95, base_rate * (0.5 + s["readiness"] / 100)), 4)
        s["commissionIfClosed"] = price * settings["commissionRate"]
        s["expectedCommission"] = s["commissionIfClosed"] * s["closeProbability"]
        s["budgetUsed"] = price
        s["budgetEstimated"] = s["budget"] is None
        scored.append(s)

    scored.sort(key=lambda x: (SEGMENTS.index(x["segment"]), -x["readiness"], x["estDaysToBuy"]))
    for i, s in enumerate(scored):
        s["rank"] = i + 1
        for k in ("lastActivity", "created"):
            s[k] = s[k].isoformat() if s[k] else None

    pipeline = summarize(scored, settings)
    automation = automation_roi(pipeline, settings)
    return {
        "asOf": as_of.isoformat(),
        "settings": settings,
        "leads": scored,
        "pipeline": pipeline,
        "automation": automation,
    }


def summarize(scored: list[dict], settings: dict) -> dict:
    segs = {}
    for seg in SEGMENTS:
        group = [s for s in scored if s["segment"] == seg]
        n = len(group)
        segs[seg] = {
            "label": SEGMENT_LABEL[seg],
            "count": n,
            "volume": sum(s["budgetUsed"] for s in group),
            "avgReadiness": round(sum(s["readiness"] for s in group) / n, 1) if n else 0,
            "avgCloseProbability": (sum(s["closeProbability"] for s in group) / n) if n else 0,
            "expectedDeals": sum(s["closeProbability"] for s in group),
            "expectedCommission": sum(s["expectedCommission"] for s in group),
            "avgCommissionIfClosed": (sum(s["commissionIfClosed"] for s in group) / n) if n else 0,
            "nextAction": NEXT_ACTION[seg],
        }
    sources: dict[str, dict[str, float]] = {}
    for s in scored:
        src = sources.setdefault(s["source"], {"leads": 0, "hot": 0, "expectedCommission": 0.0})
        src["leads"] += 1
        src["hot"] += 1 if s["segment"] == "hot" else 0
        src["expectedCommission"] += s["expectedCommission"]
    source_rows = sorted(({"source": k, **v} for k, v in sources.items()), key=lambda x: -x["expectedCommission"])

    n = len(scored)
    def pct(f):
        return round(100 * sum(1 for s in scored if f(s)) / n) if n else 0
    completeness = {
        "financing": pct(lambda s: s["financing"] != "unknown"),
        "budget": pct(lambda s: not s["budgetEstimated"]),
        "timeline": pct(lambda s: s["timelineDays"] is not None),
        "moveReason": pct(lambda s: s["reasonStrength"] != "unknown"),
        "lastActivity": pct(lambda s: s["lastActivity"] is not None),
    }
    gaps = [f"{100 - v}% of leads have no {label}." for k, v in completeness.items() for label in [
        {"financing": "financing status", "budget": "budget (median price used)", "timeline": "timeline", "moveReason": "reason for moving", "lastActivity": "activity date"}[k]
    ] if v < 80]
    return {
        "totalLeads": n,
        "segments": segs,
        "totalVolume": sum(s["budgetUsed"] for s in scored),
        "totalExpectedCommission": sum(s["expectedCommission"] for s in scored),
        "expectedDeals": sum(s["closeProbability"] for s in scored),
        "goneQuiet": sum(1 for s in scored if (s["daysSinceActivity"] or 0) > 60),
        "notPreapproved": sum(1 for s in scored if s["financing"] in ("none", "unknown")),
        "sources": source_rows,
        "dataCompleteness": completeness,
        "dataGaps": gaps,
    }


def automation_roi(pipeline: dict, st: dict) -> dict:
    """
    Per segment, for ONE YEAR of leads at this list's pace:
      Manual follow-up cost = leads x hours/lead/month x months worked x hourly value x coverage
      Hours saved           = that x hoursSavedPct
      Extra deals           = expected deals x conversion lift  (automation touches every lead, every time)
      Extra commission      = extra deals x avg commission if closed
    Then the whole thing runs through the cost benefit engine (NPV, ROI, payback, Monte Carlo).
    """
    annualize = 12 / st["listMonths"]
    months_worked = {"hot": 1, "warm": 3, "nurture": 6}  # how long a lead sits in each stage
    rows = []
    for seg in SEGMENTS:
        g = pipeline["segments"][seg]
        leads_year = g["count"] * annualize
        manual_hours = leads_year * st["manualHoursPerLeadMonth"][seg] * months_worked[seg] * st["followUpCoverage"][seg]
        manual_cost = manual_hours * st["hourlyValue"]
        hours_saved = manual_hours * st["hoursSavedPct"]
        base_deals = g["expectedDeals"] * annualize
        extra_deals = base_deals * st["conversionLift"][seg]
        extra_comm = extra_deals * g["avgCommissionIfClosed"]
        rows.append({
            "segment": seg,
            "label": SEGMENT_LABEL[seg],
            "leadsPerYear": leads_year,
            "manualHoursPerYear": manual_hours,
            "manualCostPerYear": manual_cost,
            "hoursSavedPerYear": hours_saved,
            "timeValueSavedPerYear": hours_saved * st["hourlyValue"],
            "baseDealsPerYear": base_deals,
            "extraDealsPerYear": extra_deals,
            "extraCommissionPerYear": extra_comm,
            "totalGainPerYear": extra_comm + hours_saved * st["hourlyValue"],
        })

    yearly_tools = st["monthlyToolCost"] * 12
    total_leads = sum(r["leadsPerYear"] for r in rows) or 1
    for r in rows:  # share of automation cost by lead volume
        share = r["leadsPerYear"] / total_leads
        r["costSharePerYear"] = yearly_tools * share
        r["setupShare"] = st["setupCost"] * share
        first_year_cost = r["costSharePerYear"] + r["setupShare"]
        r["firstYearRoiPct"] = ((r["totalGainPerYear"] - first_year_cost) / first_year_cost * 100) if first_year_cost else None

    H = st["horizonYears"]
    items = [
        {"label": "Automation setup", "type": "cost", "category": "financial", "low": st["setupCost"], "base": st["setupCost"], "high": st["setupCost"] * 1.3, "startYear": 0, "endYear": 0, "source": "Agency package price, +30% buffer"},
        {"label": "CRM / texting / AI tools", "type": "cost", "category": "financial", "low": yearly_tools * 0.8, "base": yearly_tools, "high": yearly_tools * 1.4, "startYear": 1, "endYear": H, "source": "Monthly tool cost x 12"},
    ]
    for r in rows:
        if r["extraCommissionPerYear"] > 0:
            v = r["extraCommissionPerYear"]
            items.append({"label": f"Extra commission: {r['label']}", "type": "benefit", "category": "market",
                          "low": v * 0.3, "base": v, "high": v * 1.5, "startYear": 1, "endYear": H, "rampYears": 1 if r["segment"] == "nurture" else 0,
                          "source": f"{r['extraDealsPerYear']:.1f} extra deals/yr from lead scores"})
    time_value = sum(r["timeValueSavedPerYear"] for r in rows)
    if time_value > 0:
        items.append({"label": "Agent time saved", "type": "benefit", "category": "operational", "low": time_value * 0.6, "base": time_value, "high": time_value * 1.2,
                      "startYear": 1, "endYear": H, "source": f"{sum(r['hoursSavedPerYear'] for r in rows):,.0f} hrs/yr x ${st['hourlyValue']:.0f}"})

    cba_payload = {
        "name": "Automate buyer lead follow-up",
        "currency": "USD",
        "horizonYears": H,
        "discountRate": st["discountRate"],
        "monteCarloRuns": 5000,
        "assumptions": (
            f"Lead list covers {st['listMonths']:g} months, scaled to a year. Commission {st['commissionRate'] * 100:.2f}%. "
            f"Automation lifts close rates by {st['conversionLift']['hot'] * 100:.0f}% (hot), {st['conversionLift']['warm'] * 100:.0f}% (warm), "
            f"{st['conversionLift']['nurture'] * 100:.0f}% (nurture) and saves {st['hoursSavedPct'] * 100:.0f}% of manual follow-up time valued at ${st['hourlyValue']:.0f}/hr."
        ),
        "economicImpact": {"enabled": False, "indirectMultiplier": 0.4, "inducedMultiplier": 0.25, "localSpendShare": 0.5},
        "alternatives": [{"id": "alt1", "name": "Automate follow-up", "items": items,
                          "qualitative": [{"factor": "Speed to lead", "weight": 3, "score": 5}, {"factor": "Agent burnout", "weight": 2, "score": 4}]}],
    }
    cba = cba_analyze(cba_payload)
    alt = cba["alternatives"][0]
    return {
        "segments": rows,
        "totals": {
            "extraDealsPerYear": sum(r["extraDealsPerYear"] for r in rows),
            "extraCommissionPerYear": sum(r["extraCommissionPerYear"] for r in rows),
            "hoursSavedPerYear": sum(r["hoursSavedPerYear"] for r in rows),
            "timeValueSavedPerYear": time_value,
            "yearlyToolCost": yearly_tools,
            "setupCost": st["setupCost"],
        },
        "cba": {
            "npv": alt["metrics"]["npv"],
            "roiPct": alt["metrics"]["roiPct"],
            "bcr": alt["metrics"]["bcr"],
            "paybackYears": alt["metrics"]["paybackYears"],
            "probPositiveNpv": alt["monteCarlo"]["probPositiveNpv"],
            "p10Npv": alt["monteCarlo"]["p10Npv"],
            "p90Npv": alt["monteCarlo"]["p90Npv"],
            "verdict": alt["verdict"],
            "topDriver": alt["sensitivity"][0]["label"] if alt["sensitivity"] else None,
        },
        "cbaPayload": cba_payload,
    }
