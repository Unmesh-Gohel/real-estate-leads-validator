"""
Azure Functions (Python v2 model) API for the Cost Benefit Analysis tool.

Routes (all under /api):
  GET  /health                     -> status + which optional services are on
  POST /analyze                    -> run the full analysis, returns JSON
  POST /summary                    -> plain-English executive summary
                                      (Azure OpenAI if configured, else rule-based)
  GET  /analyses                   -> list saved analyses        (needs storage)
  POST /analyses                   -> save an analysis           (needs storage)
  GET  /analyses/{id}              -> load one saved analysis    (needs storage)
  PUT  /analyses/{id}/actuals      -> record actual results for post-launch review
  DELETE /analyses/{id}            -> delete a saved analysis

App settings (all optional):
  STORAGE_CONNECTION_STRING        Azure Storage account (Table storage)
  CBA_TABLE_NAME                   default "analyses"
  AZURE_OPENAI_ENDPOINT            e.g. https://my-aoai.openai.azure.com
  AZURE_OPENAI_API_KEY
  AZURE_OPENAI_DEPLOYMENT          chat model deployment name, e.g. gpt-4o-mini
  AZURE_OPENAI_API_VERSION         default 2024-10-21
"""

from __future__ import annotations

import json
import logging
import os
import uuid
from datetime import datetime, timezone

import azure.functions as func

from cba_engine import ValidationError, analyze
from leads_engine import FIELDS, guess_mapping, score_all

app = func.FunctionApp(http_auth_level=func.AuthLevel.ANONYMOUS)

MAX_BODY = 60_000  # Table storage property limit is 64 KB


def _json(data, status: int = 200) -> func.HttpResponse:
    return func.HttpResponse(
        json.dumps(data, default=str),
        status_code=status,
        mimetype="application/json",
    )


def _error(message: str, status: int = 400) -> func.HttpResponse:
    return _json({"error": message}, status)


def _body(req: func.HttpRequest, limit: int = MAX_BODY) -> dict:
    raw = req.get_body()
    if len(raw) > limit:
        raise ValidationError(f"Request is too large (max {limit // 1000:,} KB)")
    try:
        return json.loads(raw or b"{}")
    except json.JSONDecodeError:
        raise ValidationError("Body must be valid JSON") from None


# ---------------------------------------------------------------------------
# Storage (optional)
# ---------------------------------------------------------------------------

def _table():
    conn = os.environ.get("STORAGE_CONNECTION_STRING")
    if not conn:
        return None
    from azure.data.tables import TableServiceClient  # imported lazily

    service = TableServiceClient.from_connection_string(conn)
    return service.create_table_if_not_exists(os.environ.get("CBA_TABLE_NAME", "analyses"))


def _owner(req: func.HttpRequest) -> str:
    """Partition by signed-in user when Static Web Apps auth is on."""
    principal = req.headers.get("x-ms-client-principal-id")
    return principal or "shared"


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.route(route="health", methods=["GET"])
def health(req: func.HttpRequest) -> func.HttpResponse:
    return _json({
        "status": "ok",
        "storage": bool(os.environ.get("STORAGE_CONNECTION_STRING")),
        "openai": bool(os.environ.get("AZURE_OPENAI_ENDPOINT") and os.environ.get("AZURE_OPENAI_API_KEY")),
    })


@app.route(route="analyze", methods=["POST"])
def analyze_route(req: func.HttpRequest) -> func.HttpResponse:
    try:
        return _json(analyze(_body(req)))
    except ValidationError as exc:
        return _error(str(exc))
    except Exception:  # pragma: no cover
        logging.exception("analyze failed")
        return _error("Analysis failed. Check the inputs and try again.", 500)


def _rule_based_summary(result: dict) -> str:
    cur = result["currency"]
    lines = [result["recommendation"]["summary"], ""]
    for alt in result["alternatives"]:
        m, mc = alt["metrics"], alt["monteCarlo"]
        s = alt["scenarios"]
        lines.append(
            f"{alt['name']}: {alt['verdict']}. NPV {cur} {m['npv']:,.0f}, "
            f"worst case {cur} {s['worst']['npv']:,.0f}, best case {cur} {s['best']['npv']:,.0f}. "
            f"80% of simulations land between {cur} {mc['p10Npv']:,.0f} and {cur} {mc['p90Npv']:,.0f}."
        )
        for w in alt["dataQuality"]["warnings"]:
            lines.append(f"  Data check: {w}")
    return "\n".join(lines)


def _openai_summary(result: dict) -> str | None:
    endpoint = os.environ.get("AZURE_OPENAI_ENDPOINT")
    key = os.environ.get("AZURE_OPENAI_API_KEY")
    deployment = os.environ.get("AZURE_OPENAI_DEPLOYMENT", "gpt-4o-mini")
    version = os.environ.get("AZURE_OPENAI_API_VERSION", "2024-10-21")
    if not (endpoint and key):
        return None
    import urllib.request

    # Send a compact view, not the whole result (keeps tokens low).
    compact = {
        "name": result["name"],
        "currency": result["currency"],
        "horizonYears": result["horizonYears"],
        "discountRate": result["discountRate"],
        "assumptions": result["assumptions"],
        "recommendation": result["recommendation"],
        "alternatives": [
            {
                "name": a["name"],
                "verdict": a["verdict"],
                "metrics": a["metrics"],
                "scenarios": {k: {"npv": v["npv"], "roiPct": v["roiPct"]} for k, v in a["scenarios"].items()},
                "monteCarlo": {k: v for k, v in a["monteCarlo"].items() if k != "histogram"},
                "topDrivers": a["sensitivity"][:3],
                "economicImpact": a["economicImpact"],
                "qualitative": a["qualitative"],
                "dataWarnings": a["dataQuality"]["warnings"],
            }
            for a in result["alternatives"]
        ],
    }
    prompt = (
        "You are a CFO writing a one-page decision memo for a busy business owner. "
        "Use simple words a 6th grader understands. Short sentences. No jargon, no hype, no em dashes. "
        "Sections: Decision, Why, Risks, What to check before you commit. "
        "Use only the numbers given. Do not invent data."
    )
    body = json.dumps({
        "messages": [
            {"role": "system", "content": prompt},
            {"role": "user", "content": json.dumps(compact, default=str)},
        ],
        "temperature": 0.2,
        "max_tokens": 700,
    }).encode()
    url = f"{endpoint.rstrip('/')}/openai/deployments/{deployment}/chat/completions?api-version={version}"
    request = urllib.request.Request(url, data=body, headers={"api-key": key, "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=45) as resp:  # noqa: S310 (fixed https endpoint from config)
        data = json.loads(resp.read())
    return data["choices"][0]["message"]["content"]


@app.route(route="summary", methods=["POST"])
def summary_route(req: func.HttpRequest) -> func.HttpResponse:
    try:
        result = analyze(_body(req))
    except ValidationError as exc:
        return _error(str(exc))
    text, source = None, "rules"
    try:
        text = _openai_summary(result)
        if text:
            source = "azure-openai"
    except Exception:
        logging.exception("Azure OpenAI summary failed, falling back to rules")
    if not text:
        text = _rule_based_summary(result)
    return _json({"summary": text, "source": source})


@app.route(route="analyses", methods=["GET", "POST"])
def analyses_route(req: func.HttpRequest) -> func.HttpResponse:
    table = _table()
    if table is None:
        return _error("Saving is off. Set STORAGE_CONNECTION_STRING to turn it on.", 501)
    owner = _owner(req)
    if req.method == "GET":
        rows = table.query_entities("PartitionKey eq @pk", parameters={"pk": owner}, select=["RowKey", "name", "updatedAt", "bestNpv", "verdict"])
        items = [
            {"id": r["RowKey"], "name": r.get("name"), "updatedAt": r.get("updatedAt"), "bestNpv": r.get("bestNpv"), "verdict": r.get("verdict")}
            for r in rows
        ]
        items.sort(key=lambda x: x.get("updatedAt") or "", reverse=True)
        return _json(items)
    try:
        payload = _body(req)
        result = analyze(payload)  # validate before saving
    except ValidationError as exc:
        return _error(str(exc))
    rid = payload.get("id") or uuid.uuid4().hex[:12]
    best = next(a for a in result["alternatives"] if a["id"] == result["recommendation"]["bestId"])
    entity = {
        "PartitionKey": owner,
        "RowKey": str(rid),
        "name": result["name"],
        "payload": json.dumps({**payload, "id": rid}),
        "bestNpv": round(best["metrics"]["npv"], 2),
        "verdict": best["verdict"],
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    table.upsert_entity(entity)
    return _json({"id": rid}, 201)


@app.route(route="analyses/{id}", methods=["GET", "DELETE"])
def analysis_route(req: func.HttpRequest) -> func.HttpResponse:
    table = _table()
    if table is None:
        return _error("Saving is off. Set STORAGE_CONNECTION_STRING to turn it on.", 501)
    rid = req.route_params.get("id")
    owner = _owner(req)
    try:
        entity = table.get_entity(owner, rid)
    except Exception:
        return _error("Not found", 404)
    if req.method == "DELETE":
        table.delete_entity(owner, rid)
        return _json({"deleted": rid})
    return _json(json.loads(entity["payload"]))


@app.route(route="analyses/{id}/actuals", methods=["PUT"])
def actuals_route(req: func.HttpRequest) -> func.HttpResponse:
    """Body: {"alternativeId": "alt1", "actuals": {"1": 12000, "2": 15000}}"""
    table = _table()
    if table is None:
        return _error("Saving is off. Set STORAGE_CONNECTION_STRING to turn it on.", 501)
    rid = req.route_params.get("id")
    owner = _owner(req)
    try:
        entity = table.get_entity(owner, rid)
        body = _body(req)
    except ValidationError as exc:
        return _error(str(exc))
    except Exception:
        return _error("Not found", 404)
    payload = json.loads(entity["payload"])
    alt_id = body.get("alternativeId")
    for alt in payload.get("alternatives", []):
        if alt.get("id") == alt_id:
            alt["actuals"] = body.get("actuals") or {}
            break
    else:
        return _error("alternativeId not found")
    try:
        result = analyze(payload)
    except ValidationError as exc:
        return _error(str(exc))
    entity["payload"] = json.dumps(payload)
    entity["updatedAt"] = datetime.now(timezone.utc).isoformat()
    table.upsert_entity(entity)
    review = next(a["postReview"] for a in result["alternatives"] if a["id"] == alt_id)
    return _json({"id": rid, "postReview": review})


# ---------------------------------------------------------------------------
# Real estate buyer leads
# ---------------------------------------------------------------------------

LEADS_MAX_BODY = 8_000_000  # about 5,000 leads


@app.route(route="leads/fields", methods=["GET", "POST"])
def leads_fields(req: func.HttpRequest) -> func.HttpResponse:
    """GET: list of fields the scorer understands.
    POST {"headers": [...]}: best-guess column mapping for a CRM export."""
    fields = [{"key": k, "label": v["label"]} for k, v in FIELDS.items()]
    if req.method == "GET":
        return _json({"fields": fields})
    try:
        headers = _body(req).get("headers") or []
    except ValidationError as exc:
        return _error(str(exc))
    if not isinstance(headers, list):
        return _error("headers must be a list of column names")
    return _json({"fields": fields, "mapping": guess_mapping([str(h) for h in headers][:300])})


@app.route(route="leads/score", methods=["POST"])
def leads_score(req: func.HttpRequest) -> func.HttpResponse:
    """Body: {"rows": [...raw CRM rows...], "mapping": {field: column}?, "settings": {...}?, "asOf": "YYYY-MM-DD"?}"""
    try:
        return _json(score_all(_body(req, LEADS_MAX_BODY)))
    except (ValidationError, ValueError) as exc:
        return _error(str(exc))
    except Exception:  # pragma: no cover
        logging.exception("lead scoring failed")
        return _error("Lead scoring failed. Check the file and column mapping.", 500)
