import json
import pathlib
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "api"))

from cba_engine import ValidationError, analyze, irr, npv, payback  # noqa: E402


def test_npv_textbook():
    # -1000 now, +500 for 3 years at 10% -> 243.43
    assert npv([-1000, 500, 500, 500], 0.10) == pytest.approx(243.43, abs=0.01)


def test_irr_textbook():
    assert irr([-1000, 500, 500, 500]) == pytest.approx(0.2338, abs=1e-3)
    assert irr([100, 100]) is None


def test_payback():
    assert payback([-1000, 400, 400, 400]) == pytest.approx(2.5)
    assert payback([-1000, 100, 100]) is None


def simple_payload(**over):
    p = {
        "horizonYears": 3,
        "discountRate": 0.10,
        "monteCarloRuns": 500,
        "alternatives": [{
            "name": "A",
            "items": [
                {"label": "Build", "type": "cost", "base": 1000, "startYear": 0, "endYear": 0},
                {"label": "Savings", "type": "benefit", "base": 500, "low": 300, "high": 700, "startYear": 1, "endYear": 3},
            ],
        }],
    }
    p.update(over)
    return p


def test_metrics_match_hand_calc():
    r = analyze(simple_payload())["alternatives"][0]
    m = r["metrics"]
    assert m["npv"] == pytest.approx(243.43, abs=0.01)
    assert m["pvCosts"] == pytest.approx(1000)
    assert m["bcr"] == pytest.approx(1.2434, abs=1e-3)
    assert m["roiPct"] == pytest.approx(24.34, abs=0.01)
    assert m["simpleRoiPct"] == pytest.approx(50)


def test_scenarios_ordered():
    s = analyze(simple_payload())["alternatives"][0]["scenarios"]
    assert s["worst"]["npv"] < s["base"]["npv"] < s["best"]["npv"]


def test_monte_carlo_bounds_and_seed():
    a = analyze(simple_payload(seed=1))["alternatives"][0]["monteCarlo"]
    b = analyze(simple_payload(seed=1))["alternatives"][0]["monteCarlo"]
    assert a["meanNpv"] == b["meanNpv"]
    assert a["p10Npv"] <= a["p50Npv"] <= a["p90Npv"]
    assert 0 <= a["probPositiveNpv"] <= 1
    assert sum(h["count"] for h in a["histogram"]) == 500


def test_sensitivity_sorted_and_includes_rate():
    sens = analyze(simple_payload())["alternatives"][0]["sensitivity"]
    swings = [s["swing"] for s in sens]
    assert swings == sorted(swings, reverse=True)
    assert sens[0]["label"] == "Savings"
    assert any(s["type"] == "assumption" for s in sens)


def test_ramp_up_reduces_early_benefit():
    p = simple_payload()
    p["alternatives"][0]["items"][1]["rampYears"] = 1
    y = analyze(p)["alternatives"][0]["yearly"]
    assert y[1]["benefits"] == pytest.approx(250)
    assert y[2]["benefits"] == pytest.approx(500)


def test_post_review():
    p = simple_payload()
    p["alternatives"][0]["actuals"] = {"0": -1000, "1": 400}
    pr = analyze(p)["alternatives"][0]["postReview"]
    assert pr["varianceToDate"] == pytest.approx(-100)


def test_percent_rate_and_validation():
    assert analyze(simple_payload(discountRate=10))["discountRate"] == pytest.approx(0.10)
    with pytest.raises(ValidationError):
        analyze({"alternatives": []})
    bad = simple_payload()
    bad["alternatives"][0]["items"][0]["type"] = "maybe"
    with pytest.raises(ValidationError):
        analyze(bad)


@pytest.mark.parametrize("name", ["automation-roi.json", "patient-system.json"])
def test_samples_run(name):
    payload = json.loads((ROOT / "samples" / name).read_text())
    out = analyze(payload)
    assert out["recommendation"]["bestId"]
    assert out["recommendation"]["summary"]
    json.dumps(out)  # serialisable
