import csv
import pathlib
import sys
from datetime import date

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "api"))

import leads_engine as L  # noqa: E402

AS_OF = "2026-12-01"


def sample_rows():
    with open(ROOT / "samples" / "buyer-leads-sample.csv", newline="") as fh:
        return list(csv.DictReader(fh))


def test_guess_mapping_handles_crm_headers():
    m = L.guess_mapping(["First Name", "Last Name", "E-mail", "Price Range", "Timeframe", "Mortgage Status",
                         "Reason for Moving", "Last Activity Date", "Homes Toured", "Lead Source"])
    assert m["firstName"] == "First Name"
    assert m["lastName"] == "Last Name"
    assert m["lastActivity"] == "Last Activity Date"
    assert m["financing"] == "Mortgage Status"
    assert m["showings"] == "Homes Toured"
    assert m["budget"] == "Price Range"


@pytest.mark.parametrize("raw,expected", [
    ("$450k", 450_000), ("400-500k", 450_000), ("$1.2M", 1_200_000), ("450", 450_000),
    ("$350,000 - $425,000", 387_500), ("", None), ("n/a", None),
])
def test_parse_money(raw, expected):
    assert L.parse_money(raw) == expected


@pytest.mark.parametrize("raw,expected", [
    ("Pre-approved", "preapproved"), ("Cash", "cash"), ("In process", "in_progress"),
    ("Not pre-approved", "none"), ("", "unknown"), ("Pre-approval letter", "preapproved"),
])
def test_parse_financing(raw, expected):
    assert L.parse_financing(raw) == expected


@pytest.mark.parametrize("raw,expected", [("ASAP", 14), ("0-3 months", 45), ("30 days", 30), ("6-12 months", 270), ("Just looking", 365), ("", None)])
def test_parse_timeline(raw, expected):
    assert L.parse_timeline_days(raw) == expected


def lead(**kw):
    base = {"Name": "Test", "Financing": "Pre-approved", "Budget": "$500k", "Timeline": "ASAP",
            "Reason": "Relocating for job", "Last Activity": "2026-11-30", "Showings": "3"}
    base.update(kw)
    return base


def test_ready_buyer_is_hot_and_ranked_first():
    out = L.score_all({"rows": [lead(Name="Cold", Financing="", Timeline="Just looking", Reason="Just looking", **{"Last Activity": "2026-06-01", "Showings": "0"}),
                                lead(Name="Hot")], "asOf": AS_OF})
    first, last = out["leads"]
    assert first["name"] == "Hot" and first["segment"] == "hot" and first["readiness"] >= 80
    assert last["name"] == "Cold" and last["segment"] == "nurture"
    assert first["expectedCommission"] > last["expectedCommission"]


def test_not_preapproved_cannot_be_hot():
    out = L.score_all({"rows": [lead(Financing="Not pre-approved")], "asOf": AS_OF})
    assert out["leads"][0]["segment"] != "hot"


def test_date_timeline_converts_to_days():
    out = L.score_all({"rows": [lead(Timeline="2027-01-15")], "asOf": AS_OF})
    assert out["leads"][0]["timelineDays"] == (date(2027, 1, 15) - date(2026, 12, 1)).days


def test_expected_commission_math():
    out = L.score_all({"rows": [lead()], "asOf": AS_OF, "settings": {"commissionRate": 3}})
    l = out["leads"][0]
    assert l["commissionIfClosed"] == pytest.approx(500_000 * 0.03)
    assert l["expectedCommission"] == pytest.approx(l["commissionIfClosed"] * l["closeProbability"])


def test_sample_dataset_end_to_end():
    out = L.score_all({"rows": sample_rows(), "asOf": AS_OF})
    p = out["pipeline"]
    assert p["totalLeads"] == 60
    assert all(p["segments"][s]["count"] > 0 for s in ("hot", "warm", "nurture"))
    assert sum(p["segments"][s]["count"] for s in ("hot", "warm", "nurture")) == 60
    ranks = [l["rank"] for l in out["leads"]]
    assert ranks == list(range(1, 61))
    a = out["automation"]
    assert len(a["segments"]) == 3
    assert a["cba"]["npv"] > 0
    assert a["cbaPayload"]["alternatives"][0]["items"]


def test_settings_change_roi():
    rows = sample_rows()
    cheap = L.score_all({"rows": rows, "asOf": AS_OF, "settings": {"setupCost": 1000}})["automation"]["cba"]["npv"]
    pricey = L.score_all({"rows": rows, "asOf": AS_OF, "settings": {"setupCost": 50000}})["automation"]["cba"]["npv"]
    assert cheap > pricey


def test_rejects_empty():
    with pytest.raises(ValueError):
        L.score_all({"rows": []})


def test_excel_serial_dates():
    assert L.parse_date("46357") == date(2026, 12, 1)
    assert L.parse_date(46357) == date(2026, 12, 1)
    assert L.parse_date("12/1/26") == date(2026, 12, 1)
