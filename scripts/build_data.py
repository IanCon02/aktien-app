"""Erzeugt alle Daten der Aktien-App als statische JSON-Dateien.

Läuft als GitHub Action (siehe .github/workflows/update.yml) und schreibt nach
site/data/. Langsame Abfragen (Kennzahlen, Termine, News) werden in cache/
zwischengespeichert, damit nicht jeder Lauf alles neu von Yahoo holt.

Lokal testen:  python scripts/build_data.py
"""
import datetime as dt
import json
import math
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd
import yfinance as yf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from analysis import clean_float, compute_indicators, evaluate, snapshot  # noqa: E402
from ics_export import build_ics  # noqa: E402
from news import get_news  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.environ.get("OUT_DIR", os.path.join(ROOT, "site", "data"))
CACHE = os.environ.get("CACHE_DIR", os.path.join(ROOT, "cache"))
PAGES_URL = os.environ.get("PAGES_URL", "").rstrip("/")
UTC = dt.timezone.utc

REC_DE = {"strong_buy": "Starker Kauf", "buy": "Kaufen", "hold": "Halten",
          "underperform": "Untergewichten", "sell": "Verkaufen", "strong_sell": "Starker Verkauf"}


# --------------------------------------------------------------------------
# Hilfsfunktionen
# --------------------------------------------------------------------------
def load_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def clean(o):
    """JSON-tauglich machen: NaN -> null, numpy/pandas -> Python."""
    if isinstance(o, dict):
        return {str(k): clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple, set)):
        return [clean(v) for v in o]
    if isinstance(o, np.bool_):
        return bool(o)
    if isinstance(o, np.integer):
        return int(o)
    if isinstance(o, (float, np.floating)):
        return None if math.isnan(o) or math.isinf(o) else float(o)
    if isinstance(o, (pd.Timestamp, dt.datetime, dt.date)):
        return o.isoformat()
    return o


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(clean(data), fh, ensure_ascii=False, separators=(",", ":"))


def cached(kind, key, max_age_h, fn):
    """Datei-Cache zwischen den Läufen (wird von actions/cache aufbewahrt)."""
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", key)
    path = os.path.join(CACHE, kind, safe + ".json")
    hit = load_json(path)
    if hit and time.time() - hit.get("ts", 0) < max_age_h * 3600:
        return hit["value"]
    try:
        value = fn()
    except Exception:
        if hit:  # lieber alte Daten als gar keine
            return hit["value"]
        raise
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"ts": time.time(), "value": clean(value)}, fh, ensure_ascii=False)
    return clean(value)


def to_date(v):
    if v is None:
        return None
    if isinstance(v, dt.datetime):
        return v.date()
    if isinstance(v, dt.date):
        return v
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return dt.datetime.fromtimestamp(v, tz=UTC).date()
    try:
        return pd.Timestamp(v).date()
    except Exception:
        return None


def num_de(v, d=2):
    v = clean_float(v)
    return "–" if v is None else f"{v:,.{d}f}".replace(",", "X").replace(".", ",").replace("X", ".")


def big_de(v):
    v = clean_float(v)
    if v is None:
        return "–"
    for div, unit in ((1e12, "Bio."), (1e9, "Mrd."), (1e6, "Mio.")):
        if abs(v) >= div:
            return f"{num_de(v / div)} {unit}"
    return num_de(v, 0)


# --------------------------------------------------------------------------
# Yahoo-Abfragen
# --------------------------------------------------------------------------
INFO_KEYS = ["shortName", "longName", "currency", "financialCurrency", "quoteType", "exchange",
             "fullExchangeName", "sector", "industry", "country", "website", "fullTimeEmployees",
             "longBusinessSummary", "marketCap", "trailingPE", "forwardPE", "trailingPegRatio", "pegRatio",
             "priceToBook", "priceToSalesTrailing12Months", "enterpriseToEbitda", "trailingEps", "forwardEps",
             "dividendRate", "trailingAnnualDividendYield", "payoutRatio", "totalRevenue", "revenueGrowth",
             "earningsGrowth", "grossMargins", "operatingMargins", "profitMargins", "returnOnEquity",
             "returnOnAssets", "freeCashflow", "operatingCashflow", "totalCash", "totalDebt", "debtToEquity",
             "currentRatio", "beta", "recommendationKey", "targetMeanPrice", "targetHighPrice",
             "targetLowPrice", "numberOfAnalystOpinions", "earningsCallTimestampStart",
             "earningsTimestampStart", "earningsTimestamp", "isEarningsDateEstimate"]


def get_info(sym, hours):
    def load():
        t = yf.Ticker(sym)
        try:
            info = t.info or {}
        except Exception:
            info = {}
        info = {k: info.get(k) for k in INFO_KEYS if info.get(k) is not None}
        if not info.get("currency"):
            try:
                info["currency"] = t.fast_info.get("currency")
            except Exception:
                pass
        if not info.get("shortName") and not info.get("longName"):
            raise ValueError("keine Stammdaten")
        return info
    try:
        return cached("info", sym, hours, load)
    except Exception:
        return {}


def get_calendar(sym, hours):
    def load():
        cal = yf.Ticker(sym).calendar
        if cal is None:
            return {}
        if isinstance(cal, pd.DataFrame):
            out = {}
            for idx, row in cal.iterrows():
                vals = [v for v in row.values if pd.notna(v)]
                out[str(idx)] = vals if len(vals) > 1 else (vals[0] if vals else None)
            cal = out
        out = {}
        for k, v in cal.items():
            if isinstance(v, (list, tuple)):
                out[k] = [to_date(x).isoformat() if to_date(x) else x for x in v]
            elif isinstance(v, (dt.date, dt.datetime, pd.Timestamp)):
                out[k] = to_date(v).isoformat()
            else:
                out[k] = v
        return out
    try:
        return cached("calendar", sym, hours, load)
    except Exception:
        return {}


def get_prep(sym, hours):
    def load():
        t = yf.Ticker(sym)
        out = {"history": [], "recommendations": None}
        try:
            eh = t.earnings_history
            if eh is not None and not eh.empty:
                for idx, r in eh.tail(4).iterrows():
                    est, act = clean_float(r.get("epsEstimate")), clean_float(r.get("epsActual"))
                    sur = (act - est) / abs(est) * 100 if est not in (None, 0) and act is not None else None
                    q = to_date(idx)
                    out["history"].append({"quarter": q.isoformat() if q else str(idx),
                                           "estimate": est, "actual": act, "surprise_pct": sur})
        except Exception:
            pass
        try:
            rec = t.recommendations
            if rec is not None and not rec.empty:
                r = rec.iloc[0]
                out["recommendations"] = {k: int(clean_float(r.get(k)) or 0)
                                          for k in ("strongBuy", "buy", "hold", "sell", "strongSell")}
        except Exception:
            pass
        return out
    try:
        return cached("prep", sym, hours, load)
    except Exception:
        return {"history": [], "recommendations": None}


def fx_to_eur(ccy):
    """Kurs einer Währungseinheit in Euro."""
    if not ccy:
        return None
    factor, c = 1.0, ccy
    if c in ("GBp", "GBX"):
        c, factor = "GBP", 0.01
    if c in ("ILA",):
        c, factor = "ILS", 0.01
    if c.upper() == "EUR":
        return factor

    def load():
        h = yf.Ticker(f"{c.upper()}EUR=X").history(period="5d")
        return float(h["Close"].dropna().iloc[-1])
    try:
        return cached("fx", c.upper(), 2, load) * factor
    except Exception:
        return None


# --------------------------------------------------------------------------
# Termine
# --------------------------------------------------------------------------
def uid(*parts):
    return re.sub(r"[^a-z0-9\-.@]", "", "-".join(str(p) for p in parts).lower()) + "@aktien-app"


def build_events(sym, name, info, cal):
    today = dt.date.today()
    min_date = today - dt.timedelta(days=7)
    link = f"{PAGES_URL}/#stock={sym}" if PAGES_URL else None
    fccy = info.get("financialCurrency") or info.get("currency") or ""
    events = []

    raw = cal.get("Earnings Date")
    if raw is not None and not isinstance(raw, (list, tuple)):
        raw = [raw]
    dates = sorted(d for d in (to_date(x) for x in (raw or [])) if d)

    call_dt = None
    for key in ("earningsCallTimestampStart", "earningsTimestampStart", "earningsTimestamp"):
        ts = clean_float(info.get(key))
        if ts:
            cand = dt.datetime.fromtimestamp(ts, tz=UTC)
            if cand.date() >= min_date:
                call_dt = cand
                break
    if not dates and call_dt:
        dates = [call_dt.date()]

    if dates:
        d0, d1 = dates[0], dates[-1]
        timed = call_dt if (call_dt and d0 - dt.timedelta(days=1) <= call_dt.date()
                            <= d1 + dt.timedelta(days=1)) else None
        if timed and timed.hour == 0 and timed.minute == 0:
            timed = None
        ev_date = timed.date() if timed else d0
        estimate = bool(info.get("isEarningsDateEstimate")) or d0 != d1
        det = {
            "eps_avg": clean_float(cal.get("Earnings Average")),
            "eps_low": clean_float(cal.get("Earnings Low")),
            "eps_high": clean_float(cal.get("Earnings High")),
            "rev_avg": clean_float(cal.get("Revenue Average")),
            "window_end": d1.isoformat() if d1 != d0 else None,
            "currency": fccy,
        }
        if ev_date >= min_date:
            desc = [f"Quartalszahlen {name} ({sym})"]
            if estimate:
                desc.append("Datum ist noch eine Schätzung")
            if det["eps_avg"] is not None:
                desc.append(f"EPS-Schätzung: {num_de(det['eps_avg'])} {fccy} "
                            f"(Spanne {num_de(det['eps_low'])}–{num_de(det['eps_high'])})")
            if det["rev_avg"] is not None:
                desc.append(f"Umsatz-Schätzung: {big_de(det['rev_avg'])} {fccy}")
            if link:
                desc.append(f"Vorbereitung in der App: {link}")
            events.append({"uid": uid(sym, "earnings", ev_date), "symbol": sym, "name": name,
                           "type": "earnings", "date": ev_date.isoformat(),
                           "datetime": timed.isoformat() if timed else None,
                           "title": f"Earnings {name} ({sym})", "description": "\n".join(desc),
                           "estimate": estimate, "details": det, "url": link})

    rate = clean_float(info.get("dividendRate"))
    for key, typ, label in (("Ex-Dividend Date", "ex_dividend", "Ex-Dividende"),
                            ("Dividend Date", "dividend", "Dividendenzahlung")):
        d = to_date(cal.get(key))
        if d and d >= min_date:
            desc = [f"{label} {name} ({sym})"]
            if rate:
                desc.append(f"Dividende (annualisiert): {num_de(rate)} {info.get('currency', '')}")
            events.append({"uid": uid(sym, typ, d), "symbol": sym, "name": name, "type": typ,
                           "date": d.isoformat(), "datetime": None, "title": f"{label} {name} ({sym})",
                           "description": "\n".join(desc), "estimate": False,
                           "details": {"dividend_rate": rate}, "url": link})
    events.sort(key=lambda e: e["date"])
    return events


# --------------------------------------------------------------------------
# Kennzahlen fürs Dashboard
# --------------------------------------------------------------------------
def build_stats(info, snap):
    g = info.get
    price = snap.get("price")
    ccy = g("currency") or ""
    fccy = g("financialCurrency") or ccy
    div_yield = None
    if clean_float(g("dividendRate")) and price:
        div_yield = g("dividendRate") / price
    elif clean_float(g("trailingAnnualDividendYield")) is not None:
        div_yield = g("trailingAnnualDividendYield")
    tgt = clean_float(g("targetMeanPrice"))
    upside = (tgt / price - 1) * 100 if tgt and price else None

    def item(label, value, fmt, unit=None, hint=None):
        return {"label": label, "value": value, "fmt": fmt, "unit": unit, "hint": hint}

    groups = [
        ("Bewertung", [
            item("Marktkapitalisierung", g("marketCap"), "big", ccy),
            item("KGV", g("trailingPE"), "ratio", hint="Kurs-Gewinn-Verhältnis, letzte 12 Monate"),
            item("KGV erwartet", g("forwardPE"), "ratio"),
            item("PEG-Ratio", g("trailingPegRatio") or g("pegRatio"), "ratio", hint="KGV ÷ Gewinnwachstum"),
            item("KBV", g("priceToBook"), "ratio", hint="Kurs-Buchwert-Verhältnis"),
            item("KUV", g("priceToSalesTrailing12Months"), "ratio", hint="Kurs-Umsatz-Verhältnis"),
            item("EV/EBITDA", g("enterpriseToEbitda"), "ratio"),
            item("Gewinn je Aktie", g("trailingEps"), "num", ccy),
        ]),
        ("Dividende", [
            item("Rendite", div_yield, "pct"),
            item("Je Aktie (p. a.)", g("dividendRate"), "num", ccy),
            item("Ausschüttungsquote", g("payoutRatio"), "pct"),
        ]),
        ("Wachstum & Marge", [
            item("Umsatz (12 M.)", g("totalRevenue"), "big", fccy),
            item("Umsatzwachstum", g("revenueGrowth"), "pct"),
            item("Gewinnwachstum", g("earningsGrowth"), "pct"),
            item("Bruttomarge", g("grossMargins"), "pct"),
            item("Operative Marge", g("operatingMargins"), "pct"),
            item("Nettomarge", g("profitMargins"), "pct"),
            item("Eigenkapitalrendite", g("returnOnEquity"), "pct"),
        ]),
        ("Bilanz", [
            item("Free Cashflow", g("freeCashflow"), "big", fccy),
            item("Liquide Mittel", g("totalCash"), "big", fccy),
            item("Schulden", g("totalDebt"), "big", fccy),
            item("Verschuldungsgrad", g("debtToEquity"), "pct_raw"),
        ]),
        ("Kurs & Risiko", [
            item("52W-Hoch", snap.get("high_52w"), "num", ccy),
            item("52W-Tief", snap.get("low_52w"), "num", ccy),
            item("Abstand 52W-Hoch", snap.get("dist_high_pct"), "pct_raw"),
            item("Seit Jahresbeginn", snap.get("perf_ytd"), "pct_raw"),
            item("1 Jahr", snap.get("perf_1y"), "pct_raw"),
            item("Volatilität p. a.", snap.get("volatility"), "pct_raw"),
            item("Max. Drawdown 1 J.", snap.get("max_drawdown_1y"), "pct_raw"),
            item("Beta", g("beta"), "ratio"),
        ]),
        ("Technik", [
            item("50-Tage-Linie", snap.get("sma50"), "num", ccy),
            item("200-Tage-Linie", snap.get("sma200"), "num", ccy),
            item("Abstand 200T", snap.get("dist_sma200_pct"), "pct_raw"),
            item("RSI (14)", snap.get("rsi"), "ratio"),
            item("MACD", snap.get("macd"), "num"),
        ]),
        ("Analysten", [
            item("Konsens", REC_DE.get(g("recommendationKey")), "text"),
            item("Ø Kursziel", tgt, "num", ccy),
            item("Höchstes Ziel", g("targetHighPrice"), "num", ccy),
            item("Niedrigstes Ziel", g("targetLowPrice"), "num", ccy),
            item("Potenzial", upside, "pct_raw"),
            item("Analysten", g("numberOfAnalystOpinions"), "int"),
        ]),
    ]
    return [{"group": name, "items": [i for i in items if i["value"] is not None]}
            for name, items in groups if any(i["value"] is not None for i in items)]


# --------------------------------------------------------------------------
# Eine Aktie komplett
# --------------------------------------------------------------------------
SECTOR_DE = {"Technology": "Technologie", "Communication Services": "Kommunikation",
             "Consumer Cyclical": "Zyklischer Konsum", "Consumer Defensive": "Basiskonsum",
             "Healthcare": "Gesundheit", "Financial Services": "Finanzen", "Industrials": "Industrie",
             "Energy": "Energie", "Utilities": "Versorger", "Basic Materials": "Rohstoffe & Chemie",
             "Real Estate": "Immobilien"}


def process(entry, cfg):
    sym = entry["symbol"].strip().upper()
    core = bool(entry.get("_core"))
    th = cfg["thresholds"]
    hist = yf.Ticker(sym).history(period="2y", auto_adjust=True)
    if hist is None or hist.empty or "Close" not in hist:
        raise ValueError(f"Keine Kursdaten für {sym}. Symbol prüfen.")
    hist = hist.dropna(subset=["Close"])
    df = compute_indicators(hist)
    snap = snapshot(df)
    info = get_info(sym, cfg.get("fundamentals_refresh_hours", 6))
    name = entry.get("name") or info.get("longName") or re.sub(r"\s{2,}.*$", "", info.get("shortName") or "").strip() or sym
    ev = evaluate(snap, info, th)
    cal = get_calendar(sym, 12)
    events = build_events(sym, name, info, cal)
    prep = get_prep(sym, 12)
    try:
        news = cached("news", sym, cfg.get("news_refresh_hours", 3) if core else cfg.get("pool_news_refresh_hours", 8),
                      lambda: get_news(sym, info.get("longName") or name, cfg["news_feeds"],
                                       int(cfg.get("news_max_age_days", 7))))
        news = {"items": news["items"][:40], "sources": news["sources"], "query_name": news["query_name"]}
    except Exception as e:
        news = {"items": [], "sources": [], "error": str(e)[:200]}

    s = df.iloc[-520:]
    rnd = lambda col, d: [round(v, d) if pd.notna(v) else None for v in s[col]]  # noqa: E731
    series = {"dates": [d.strftime("%Y-%m-%d") for d in s.index], "close": rnd("close", 4),
              "sma50": rnd("sma50", 4), "sma200": rnd("sma200", 4), "rsi": rnd("rsi", 1)}

    today = dt.date.today().isoformat()
    nxt = next((e for e in events if e["type"] == "earnings" and e["date"] >= today), None)
    ccy = info.get("currency")
    qtype = info.get("quoteType")
    sector = entry.get("_sector") or ("ETFs" if qtype == "ETF" else SECTOR_DE.get(info.get("sector"), info.get("sector") or "Sonstige"))
    for e in events:
        e["core"] = core
    row = {
        "symbol": sym, "name": name, "sector": sector, "core": core, "currency": ccy, "type": info.get("quoteType"),
        "price": snap["price"], "change_pct": snap["change_pct"], "dist_sma200_pct": snap["dist_sma200_pct"],
        "rsi": snap["rsi"], "perf_1y": snap["perf_1y"], "score": ev["score"], "verdict": ev["verdict"],
        "sma50": snap["sma50"], "sma200": snap["sma200"], "prev_close": snap["prev_close"],
        "next_earnings": {"date": nxt["date"], "estimate": nxt["estimate"]} if nxt else None,
        "spark": [round(v, 4) for v in df["close"].iloc[-60:].tolist()],
        "last_date": series["dates"][-1],
    }
    detail = {
        "symbol": sym, "row": row, "snapshot": snap, "evaluation": ev, "stats": build_stats(info, snap),
        "series": series, "events": events, "prep": prep, "news": news,
        "profile": {"name": name, "long_name": info.get("longName"), "currency": ccy,
                    "exchange": info.get("fullExchangeName") or info.get("exchange"),
                    "sector": info.get("sector"), "industry": info.get("industry"),
                    "country": info.get("country"), "website": info.get("website"),
                    "employees": info.get("fullTimeEmployees"),
                    "summary": (info.get("longBusinessSummary") or "")[:900]},
    }
    return row, detail, events


def main():
    t0 = time.time()
    cfg = load_json(os.path.join(ROOT, "config", "settings.json"), {})
    wl = load_json(os.path.join(ROOT, "config", "watchlist.json"), {"symbols": []})
    entries = [dict(e, _core=True) if isinstance(e, dict) else {"symbol": e, "_core": True} for e in wl.get("symbols", [])]
    pool = load_json(os.path.join(ROOT, "config", "pool.json"), {"sectors": {}})
    for sec, items in pool.get("sectors", {}).items():
        entries += [dict(e, _sector=sec) for e in items]
    seen, uniq = set(), []
    for e in entries:
        s = (e.get("symbol") or "").strip().upper()
        if s and s not in seen:
            seen.add(s)
            uniq.append(e)

    def run(e):
        try:
            try:
                return process(e, cfg)
            except Exception as first:  # z. B. "database is locked" im yfinance-Cache: einmal neu versuchen
                if "Keine Kursdaten" in str(first):
                    raise
                time.sleep(3)
                return process(e, cfg)
        except Exception as ex:
            print(f"  FEHLER {e['symbol']}: {ex}", flush=True)
            return ({"symbol": e["symbol"].upper(), "name": e.get("name") or e["symbol"],
                     "sector": e.get("_sector") or "Sonstige", "core": bool(e.get("_core")),
                     "error": str(ex)[:200]}, None, [])

    with ThreadPoolExecutor(max_workers=6) as ex:
        results = list(ex.map(run, uniq))

    rows, events = [], []
    for row, detail, evs in results:
        rows.append(row)
        events.extend(evs)
        if detail:
            write_json(os.path.join(OUT, "stocks", f"{row['symbol']}.json"), detail)
            print(f"  ok {row['symbol']:10} {row.get('verdict', ''):6} Score {row.get('score')}", flush=True)
    events.sort(key=lambda e: (e["date"], e["symbol"]))

    currencies = {r.get("currency") for r in rows if r.get("currency")}
    fx = {c: fx_to_eur(c) for c in sorted(currencies)}
    now = dt.datetime.now(UTC)
    write_json(os.path.join(OUT, "overview.json"), {"updated": now.isoformat(timespec="seconds"), "rows": rows})
    write_json(os.path.join(OUT, "calendar.json"), {"events": events})
    write_json(os.path.join(OUT, "meta.json"), {
        "updated": now.isoformat(timespec="seconds"), "fx": fx, "thresholds": cfg.get("thresholds", {}),
        "repo": os.environ.get("GITHUB_REPOSITORY", ""), "count": len(rows),
        "errors": [r["symbol"] for r in rows if r.get("error")]})
    core_ev = [e for e in events if e.get("core")]
    with open(os.path.join(OUT, "earnings.ics"), "w", encoding="utf-8", newline="") as fh:
        fh.write(build_ics([e for e in core_ev if e["type"] == "earnings"], "Earnings-Kalender"))
    with open(os.path.join(OUT, "termine.ics"), "w", encoding="utf-8", newline="") as fh:
        fh.write(build_ics(core_ev, "Aktien-Termine"))
    ok = sum(1 for r in rows if not r.get("error"))
    print(f"\nFertig: {ok}/{len(rows)} Werte, {len(events)} Termine, {time.time() - t0:.0f} s")
    if ok == 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
