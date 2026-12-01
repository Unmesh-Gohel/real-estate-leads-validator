"""
Cost Benefit Analysis engine.

Pure Python (no third-party packages) so it runs anywhere: Azure Functions,
a laptop, or a test runner.

Techniques implemented (from the source document):
  1. Itemized costs and benefits, each tagged with a data category
     (financial, operational, market, hr) and a data source.
  2. Time value of money: discounting to present value.
  3. Decision metrics: NPV, benefit-cost ratio (BCR), ROI, IRR, payback.
  4. Range estimates (low / base / high) instead of point estimates.
  5. Scenario planning: worst / base / best case.
  6. Sensitivity analysis: one-at-a-time swings (tornado chart data).
  7. Monte Carlo simulation: probability of a positive NPV and outcome range.
  8. Adoption curves / implementation delay via per-item ramp-up years.
  9. Economic impact assessment: direct, indirect and induced effects.
 10. Qualitative factors: weighted scoring for things you cannot price.
 11. Data quality check: how much of the analysis rests on sourced ranges.
 12. Comparison of alternatives and a plain recommendation.
 13. Post-implementation review: projected vs actual.
"""

from __future__ import annotations

import math
import random
from typing import Any

CATEGORIES = ("financial", "operational", "market", "hr", "other")


class ValidationError(ValueError):
    pass


# ---------------------------------------------------------------------------
# Input normalisation
# ---------------------------------------------------------------------------

def _num(value: Any, field: str, default: float | None = None) -> float:
    if value is None or value == "":
        if default is None:
            raise ValidationError(f"'{field}' is required")
        return float(default)
    try:
        out = float(value)
    except (TypeError, ValueError):
        raise ValidationError(f"'{field}' must be a number") from None
    if math.isnan(out) or math.isinf(out):
        raise ValidationError(f"'{field}' must be a finite number")
    return out


def normalize_item(raw: dict, horizon: int, idx: int) -> dict:
    label = str(raw.get("label") or f"Item {idx + 1}").strip()[:120]
    kind = str(raw.get("type", "")).lower()
    if kind not in ("cost", "benefit"):
        raise ValidationError(f"'{label}': type must be 'cost' or 'benefit'")
    base = _num(raw.get("base"), f"{label}.base")
    low = _num(raw.get("low"), f"{label}.low", base)
    high = _num(raw.get("high"), f"{label}.high", base)
    if base < 0 or low < 0 or high < 0:
        raise ValidationError(f"'{label}': amounts must be zero or positive (use type to set direction)")
    low, high = min(low, base), max(high, base)
    start = int(_num(raw.get("startYear"), f"{label}.startYear", 0))
    end = int(_num(raw.get("endYear"), f"{label}.endYear", start))
    start = max(0, min(start, horizon))
    end = max(start, min(end, horizon))
    category = str(raw.get("category", "financial")).lower()
    if category not in CATEGORIES:
        category = "other"
    return {
        "label": label,
        "type": kind,
        "category": category,
        "low": low,
        "base": base,
        "high": high,
        "startYear": start,
        "endYear": end,
        "growth": _num(raw.get("growth"), f"{label}.growth", 0.0),
        "rampYears": max(0, int(_num(raw.get("rampYears"), f"{label}.rampYears", 0))),
        "source": str(raw.get("source") or "").strip()[:200],
    }


def normalize(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ValidationError("Body must be a JSON object")
    horizon = int(_num(payload.get("horizonYears"), "horizonYears", 5))
    if not 1 <= horizon <= 30:
        raise ValidationError("horizonYears must be between 1 and 30")
    rate = _num(payload.get("discountRate"), "discountRate", 0.08)
    if rate > 1:  # allow "8" meaning 8%
        rate = rate / 100
    if not -0.5 < rate < 1:
        raise ValidationError("discountRate must be between -50% and 100%")
    runs = int(_num(payload.get("monteCarloRuns"), "monteCarloRuns", 5000))
    runs = max(100, min(runs, 20000))

    eco = payload.get("economicImpact") or {}
    economic = {
        "enabled": bool(eco.get("enabled", True)),
        "indirectMultiplier": _num(eco.get("indirectMultiplier"), "indirectMultiplier", 0.4),
        "inducedMultiplier": _num(eco.get("inducedMultiplier"), "inducedMultiplier", 0.25),
        "localSpendShare": min(1.0, max(0.0, _num(eco.get("localSpendShare"), "localSpendShare", 0.5))),
    }

    alts_raw = payload.get("alternatives")
    if not isinstance(alts_raw, list) or not alts_raw:
        raise ValidationError("Add at least one alternative")
    if len(alts_raw) > 10:
        raise ValidationError("Up to 10 alternatives per analysis")

    alternatives = []
    for a_idx, alt in enumerate(alts_raw):
        items_raw = alt.get("items") or []
        if not items_raw:
            raise ValidationError(f"Alternative {a_idx + 1} has no costs or benefits")
        if len(items_raw) > 100:
            raise ValidationError("Up to 100 items per alternative")
        items = [normalize_item(it, horizon, i) for i, it in enumerate(items_raw)]
        qual = []
        for q in alt.get("qualitative") or []:
            qual.append({
                "factor": str(q.get("factor") or "Factor").strip()[:120],
                "weight": max(0.0, _num(q.get("weight"), "weight", 1)),
                "score": min(5.0, max(0.0, _num(q.get("score"), "score", 3))),
            })
        actuals = {}
        for k, v in (alt.get("actuals") or {}).items():
            try:
                year = int(k)
            except (TypeError, ValueError):
                continue
            if v is not None and v != "" and 0 <= year <= horizon:
                actuals[year] = _num(v, f"actuals[{k}]")
        alternatives.append({
            "id": str(alt.get("id") or f"alt{a_idx + 1}")[:40],
            "name": str(alt.get("name") or f"Option {a_idx + 1}").strip()[:120],
            "items": items,
            "qualitative": qual,
            "actuals": actuals,
        })

    return {
        "name": str(payload.get("name") or "Untitled analysis").strip()[:160],
        "currency": str(payload.get("currency") or "USD")[:3].upper(),
        "horizonYears": horizon,
        "discountRate": rate,
        "monteCarloRuns": runs,
        "seed": payload.get("seed"),
        "economicImpact": economic,
        "assumptions": str(payload.get("assumptions") or "")[:4000],
        "alternatives": alternatives,
    }


# ---------------------------------------------------------------------------
# Core finance math
# ---------------------------------------------------------------------------

def item_flows(item: dict, amount: float, horizon: int) -> list[float]:
    """Yearly amounts for one item, with growth and adoption ramp-up."""
    flows = [0.0] * (horizon + 1)
    for year in range(item["startYear"], item["endYear"] + 1):
        n = year - item["startYear"]
        value = amount * ((1 + item["growth"]) ** n)
        ramp = item["rampYears"]
        if ramp > 0 and item["type"] == "benefit":
            value *= min(1.0, (n + 1) / (ramp + 1))
        flows[year] = value
    return flows


def build_flows(items: list[dict], horizon: int, amounts: list[float]) -> tuple[list[float], list[float]]:
    costs = [0.0] * (horizon + 1)
    benefits = [0.0] * (horizon + 1)
    for item, amount in zip(items, amounts):
        f = item_flows(item, amount, horizon)
        target = costs if item["type"] == "cost" else benefits
        for y, v in enumerate(f):
            target[y] += v
    return costs, benefits


def discount_factors(rate: float, horizon: int) -> list[float]:
    return [1 / ((1 + rate) ** y) for y in range(horizon + 1)]


def npv(net: list[float], rate: float) -> float:
    return sum(v / ((1 + rate) ** y) for y, v in enumerate(net))


def irr(net: list[float]) -> float | None:
    """IRR by bisection. None when there is no sign change."""
    if not any(v < 0 for v in net) or not any(v > 0 for v in net):
        return None
    lo, hi = -0.99, 10.0
    f_lo, f_hi = npv(net, lo), npv(net, hi)
    if f_lo * f_hi > 0:
        return None
    for _ in range(200):
        mid = (lo + hi) / 2
        f_mid = npv(net, mid)
        if abs(f_mid) < 1e-7:
            return mid
        if f_lo * f_mid < 0:
            hi, f_hi = mid, f_mid
        else:
            lo, f_lo = mid, f_mid
    return (lo + hi) / 2


def payback(net: list[float]) -> float | None:
    """Years until cumulative net turns positive (interpolated)."""
    cum = 0.0
    for y, v in enumerate(net):
        prev = cum
        cum += v
        if cum >= 0 and (prev < 0 or y == 0):
            if y == 0 or v == 0:
                return float(y)
            return round(y - 1 + (-prev / v), 2)
    return None


def metrics(costs: list[float], benefits: list[float], rate: float) -> dict:
    df = discount_factors(rate, len(costs) - 1)
    net = [b - c for b, c in zip(benefits, costs)]
    disc_net = [v * d for v, d in zip(net, df)]
    pv_c = sum(c * d for c, d in zip(costs, df))
    pv_b = sum(b * d for b, d in zip(benefits, df))
    total_c, total_b = sum(costs), sum(benefits)
    return {
        "pvCosts": pv_c,
        "pvBenefits": pv_b,
        "npv": pv_b - pv_c,
        "bcr": (pv_b / pv_c) if pv_c else None,
        "roiPct": ((pv_b - pv_c) / pv_c * 100) if pv_c else None,
        "simpleRoiPct": ((total_b - total_c) / total_c * 100) if total_c else None,
        "irr": irr(net),
        "paybackYears": payback(net),
        "discountedPaybackYears": payback(disc_net),
        "totalCosts": total_c,
        "totalBenefits": total_b,
    }


# ---------------------------------------------------------------------------
# Uncertainty: scenarios, sensitivity, Monte Carlo
# ---------------------------------------------------------------------------

def scenario_amounts(items: list[dict], case: str) -> list[float]:
    out = []
    for it in items:
        if case == "base":
            out.append(it["base"])
        elif case == "worst":
            out.append(it["high"] if it["type"] == "cost" else it["low"])
        else:  # best
            out.append(it["low"] if it["type"] == "cost" else it["high"])
    return out


def sensitivity(items: list[dict], horizon: int, rate: float) -> list[dict]:
    base_amounts = [it["base"] for it in items]
    c, b = build_flows(items, horizon, base_amounts)
    base_npv = metrics(c, b, rate)["npv"]
    rows = []
    for i, it in enumerate(items):
        res = {}
        for which in ("low", "high"):
            amounts = list(base_amounts)
            amounts[i] = it[which]
            c, b = build_flows(items, horizon, amounts)
            res[which] = metrics(c, b, rate)["npv"]
        swing = abs(res["high"] - res["low"])
        rows.append({
            "label": it["label"],
            "type": it["type"],
            "npvAtLow": res["low"],
            "npvAtHigh": res["high"],
            "swing": swing,
            "baseNpv": base_npv,
        })
    # Discount rate is also a key variable: test +/- 2 points.
    c, b = build_flows(items, horizon, base_amounts)
    lo_r, hi_r = metrics(c, b, rate - 0.02)["npv"], metrics(c, b, rate + 0.02)["npv"]
    rows.append({
        "label": f"Discount rate ({(rate - 0.02) * 100:.0f}% to {(rate + 0.02) * 100:.0f}%)",
        "type": "assumption",
        "npvAtLow": lo_r,
        "npvAtHigh": hi_r,
        "swing": abs(hi_r - lo_r),
        "baseNpv": base_npv,
    })
    rows.sort(key=lambda r: r["swing"], reverse=True)
    return rows


def _triangular(rng: random.Random, low: float, mode: float, high: float) -> float:
    if high <= low:
        return mode
    return rng.triangular(low, high, mode)


def _percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * p
    f, c = math.floor(k), math.ceil(k)
    if f == c:
        return sorted_vals[int(k)]
    return sorted_vals[f] + (sorted_vals[c] - sorted_vals[f]) * (k - f)


def monte_carlo(items: list[dict], horizon: int, rate: float, runs: int, seed: Any = None) -> dict:
    rng = random.Random(seed if seed is not None else 42)
    # Pre-compute per-unit flows so each run is cheap.
    unit = [item_flows(it, 1.0, horizon) for it in items]
    df = discount_factors(rate, horizon)
    unit_pv = [sum(f * d for f, d in zip(u, df)) for u in unit]
    npvs, rois = [], []
    for _ in range(runs):
        pv_c = pv_b = 0.0
        for it, upv in zip(items, unit_pv):
            amt = _triangular(rng, it["low"], it["base"], it["high"])
            if it["type"] == "cost":
                pv_c += amt * upv
            else:
                pv_b += amt * upv
        npvs.append(pv_b - pv_c)
        if pv_c:
            rois.append((pv_b - pv_c) / pv_c * 100)
    npvs.sort()
    rois.sort()
    mean = sum(npvs) / len(npvs)
    sd = math.sqrt(sum((x - mean) ** 2 for x in npvs) / len(npvs))
    # Histogram, 20 bins
    lo, hi = npvs[0], npvs[-1]
    bins = 20
    width = (hi - lo) / bins if hi > lo else 1.0
    counts = [0] * bins
    for x in npvs:
        i = min(bins - 1, int((x - lo) / width)) if hi > lo else 0
        counts[i] += 1
    return {
        "runs": runs,
        "meanNpv": mean,
        "stdDevNpv": sd,
        "p10Npv": _percentile(npvs, 0.10),
        "p50Npv": _percentile(npvs, 0.50),
        "p90Npv": _percentile(npvs, 0.90),
        "probPositiveNpv": sum(1 for x in npvs if x > 0) / len(npvs),
        "p10RoiPct": _percentile(rois, 0.10) if rois else None,
        "p50RoiPct": _percentile(rois, 0.50) if rois else None,
        "p90RoiPct": _percentile(rois, 0.90) if rois else None,
        "histogram": [
            {"from": lo + i * width, "to": lo + (i + 1) * width, "count": counts[i]}
            for i in range(bins)
        ],
    }


# ---------------------------------------------------------------------------
# Economic impact, qualitative, data quality, post-implementation review
# ---------------------------------------------------------------------------

def economic_impact(m: dict, eco: dict) -> dict | None:
    """
    Simple multiplier model (input-output style).
      Direct   = value created for the organisation (NPV).
      Indirect = spending that flows to suppliers/partners
                 (PV of costs x local spend share x indirect multiplier).
      Induced  = wider spending from the income created
                 ((direct benefits + indirect) x induced multiplier).
    Multipliers are user inputs. Defaults are conservative placeholders.
    """
    if not eco["enabled"]:
        return None
    direct = m["npv"]
    supplier_spend = m["pvCosts"] * eco["localSpendShare"]
    indirect = supplier_spend * eco["indirectMultiplier"]
    induced = (max(m["pvBenefits"], 0) + indirect) * eco["inducedMultiplier"]
    return {
        "direct": direct,
        "supplierSpend": supplier_spend,
        "indirect": indirect,
        "induced": induced,
        "total": direct + indirect + induced,
    }


def qualitative_score(factors: list[dict]) -> dict | None:
    if not factors:
        return None
    total_w = sum(f["weight"] for f in factors)
    if total_w <= 0:
        return None
    score = sum(f["weight"] * f["score"] for f in factors) / total_w
    return {"score": round(score, 2), "outOf": 5, "factors": factors}


def data_quality(items: list[dict], horizon: int, rate: float) -> dict:
    df = discount_factors(rate, horizon)
    by_cat: dict[str, dict[str, float]] = {}
    total = 0.0
    sourced = ranged = 0
    for it in items:
        pv = sum(f * d for f, d in zip(item_flows(it, it["base"], horizon), df))
        total += pv
        cat = by_cat.setdefault(it["category"], {"cost": 0.0, "benefit": 0.0})
        cat[it["type"]] += pv
        if it["source"]:
            sourced += 1
        if it["high"] > it["low"]:
            ranged += 1
    n = len(items)
    score = round(100 * (0.5 * sourced / n + 0.5 * ranged / n)) if n else 0
    warnings = []
    if sourced < n:
        warnings.append(f"{n - sourced} of {n} items have no data source noted.")
    if ranged < n:
        warnings.append(f"{n - ranged} of {n} items use a single guess instead of a low/high range.")
    benefit_cats = {c for c, v in by_cat.items() if v["benefit"] > 0}
    if len(benefit_cats) == 1 and n > 2:
        warnings.append("All benefits come from one data category. Check for missed impacts.")
    return {
        "score": score,
        "itemsWithSource": sourced,
        "itemsWithRange": ranged,
        "itemCount": n,
        "pvByCategory": by_cat,
        "warnings": warnings,
    }


def post_review(net: list[float], actuals: dict[int, float]) -> dict | None:
    if not actuals:
        return None
    rows = []
    for year in sorted(actuals):
        planned = net[year]
        actual = actuals[year]
        var = actual - planned
        rows.append({
            "year": year,
            "plannedNet": planned,
            "actualNet": actual,
            "variance": var,
            "variancePct": (var / abs(planned) * 100) if planned else None,
        })
    tp = sum(r["plannedNet"] for r in rows)
    ta = sum(r["actualNet"] for r in rows)
    return {
        "years": rows,
        "plannedToDate": tp,
        "actualToDate": ta,
        "varianceToDate": ta - tp,
        "onTrack": ta >= tp * 0.9 if tp > 0 else ta >= tp,
    }


# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------

def analyze_alternative(alt: dict, cfg: dict) -> dict:
    h, r = cfg["horizonYears"], cfg["discountRate"]
    items = alt["items"]
    scenarios = {}
    for case in ("worst", "base", "best"):
        c, b = build_flows(items, h, scenario_amounts(items, case))
        scenarios[case] = metrics(c, b, r)
    c, b = build_flows(items, h, scenario_amounts(items, "base"))
    base = scenarios["base"]
    df = discount_factors(r, h)
    net = [bb - cc for bb, cc in zip(b, c)]
    cum = 0.0
    cum_disc = 0.0
    yearly = []
    for y in range(h + 1):
        cum += net[y]
        cum_disc += net[y] * df[y]
        yearly.append({
            "year": y,
            "costs": c[y],
            "benefits": b[y],
            "net": net[y],
            "discountFactor": df[y],
            "discountedNet": net[y] * df[y],
            "cumulativeNet": cum,
            "cumulativeDiscountedNet": cum_disc,
        })
    mc = monte_carlo(items, h, r, cfg["monteCarloRuns"], cfg.get("seed"))
    return {
        "id": alt["id"],
        "name": alt["name"],
        "metrics": base,
        "yearly": yearly,
        "scenarios": scenarios,
        "sensitivity": sensitivity(items, h, r),
        "monteCarlo": mc,
        "economicImpact": economic_impact(base, cfg["economicImpact"]),
        "qualitative": qualitative_score(alt["qualitative"]),
        "dataQuality": data_quality(items, h, r),
        "postReview": post_review(net, alt["actuals"]),
        "items": items,
    }


def verdict(res: dict) -> str:
    m, mc = res["metrics"], res["monteCarlo"]
    p = mc["probPositiveNpv"]
    if m["npv"] > 0 and p >= 0.8:
        return "Strong go"
    if m["npv"] > 0 and p >= 0.6:
        return "Go, with risk controls"
    if m["npv"] > 0:
        return "Marginal. Reduce uncertainty first"
    if p >= 0.4:
        return "Unlikely to pay off. Rework the plan"
    return "No go"


def recommend(results: list[dict], currency: str) -> dict:
    ranked = sorted(
        results,
        key=lambda x: (x["metrics"]["npv"] > 0, x["monteCarlo"]["probPositiveNpv"] >= 0.6, x["metrics"]["npv"]),
        reverse=True,
    )
    top = ranked[0]
    m, mc = top["metrics"], top["monteCarlo"]
    lines = []
    if m["npv"] <= 0:
        lines.append(f"None of the options pays back at this discount rate. Best is '{top['name']}' with NPV {currency} {m['npv']:,.0f}.")
    else:
        lines.append(
            f"Pick '{top['name']}'. It returns {currency} {m['npv']:,.0f} in today's money "
            f"(ROI {m['roiPct']:.0f}%, BCR {m['bcr']:.2f})."
        )
    lines.append(f"There is a {mc['probPositiveNpv'] * 100:.0f}% chance it makes money, based on {mc['runs']:,} simulations.")
    if top["sensitivity"]:
        key = top["sensitivity"][0]
        lines.append(f"The input that matters most is '{key['label']}'. Nail that number down before you commit.")
    if m["paybackYears"] is not None:
        lines.append(f"Payback in about {m['paybackYears']:.1f} years.")
    return {
        "bestId": top["id"],
        "ranking": [{"id": r["id"], "name": r["name"], "npv": r["metrics"]["npv"], "verdict": verdict(r)} for r in ranked],
        "summary": " ".join(lines),
    }


def analyze(payload: dict) -> dict:
    cfg = normalize(payload)
    results = [analyze_alternative(a, cfg) for a in cfg["alternatives"]]
    for r in results:
        r["verdict"] = verdict(r)
    return {
        "name": cfg["name"],
        "currency": cfg["currency"],
        "horizonYears": cfg["horizonYears"],
        "discountRate": cfg["discountRate"],
        "assumptions": cfg["assumptions"],
        "economicImpactSettings": cfg["economicImpact"],
        "alternatives": results,
        "recommendation": recommend(results, cfg["currency"]),
    }
