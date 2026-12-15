"""Technische Indikatoren, Go/No-Go-Bewertung und Halten/Verkaufen-Logik.

Alle Schwellenwerte kommen aus der Konfiguration (Tab "Einstellungen" in der App)
und können dort angepasst werden. Das ist ein regelbasiertes Werkzeug,
keine Anlageberatung.
"""
import math

import numpy as np
import pandas as pd


def clean_float(x):
    """Wandelt beliebige Zahlen in float um, NaN/Inf/ungültig -> None."""
    try:
        if x is None:
            return None
        x = float(x)
        if math.isnan(x) or math.isinf(x):
            return None
        return x
    except (TypeError, ValueError):
        return None


_f = clean_float


def _fmt(v, d=2):
    return "–" if v is None else f"{v:,.{d}f}".replace(",", "X").replace(".", ",").replace("X", ".")


# --------------------------------------------------------------------------
# Indikatoren
# --------------------------------------------------------------------------
def compute_indicators(hist: pd.DataFrame) -> pd.DataFrame:
    df = pd.DataFrame({"close": hist["Close"].astype(float)})
    if "Volume" in hist:
        df["volume"] = hist["Volume"]
    c = df["close"]
    df["sma50"] = c.rolling(50).mean()
    df["sma200"] = c.rolling(200).mean()

    # RSI (14) nach Wilder
    delta = c.diff()
    gain = delta.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    loss = (-delta.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    rs = gain / loss.replace(0, np.nan)
    df["rsi"] = 100 - 100 / (1 + rs)
    df.loc[loss == 0, "rsi"] = 100.0

    # MACD (12, 26, 9)
    ema12 = c.ewm(span=12, adjust=False).mean()
    ema26 = c.ewm(span=26, adjust=False).mean()
    df["macd"] = ema12 - ema26
    df["macd_signal"] = df["macd"].ewm(span=9, adjust=False).mean()
    return df


def snapshot(df: pd.DataFrame) -> dict:
    """Aktuelle Kennzahlen aus der Kurshistorie."""
    c = df["close"].dropna()
    last = df.iloc[-1]
    price = _f(c.iloc[-1])
    prev = _f(c.iloc[-2]) if len(c) > 1 else None

    def ret(days):
        if len(c) > days:
            return (c.iloc[-1] / c.iloc[-1 - days] - 1) * 100
        return None

    year = c.iloc[-252:]
    sma200 = _f(last.get("sma200"))
    sma200_prev = _f(df["sma200"].iloc[-21]) if len(df) > 220 else None
    daily = c.pct_change().dropna()
    vol = daily.iloc[-252:].std() * math.sqrt(252) * 100 if len(daily) > 20 else None
    dd = ((year / year.cummax()) - 1).min() * 100 if len(year) else None

    ytd = None
    try:
        this_year = c[c.index.year == c.index[-1].year]
        prev_year = c[c.index.year < c.index[-1].year]
        base = prev_year.iloc[-1] if len(prev_year) else this_year.iloc[0]
        ytd = (c.iloc[-1] / base - 1) * 100
    except Exception:
        pass

    high = _f(year.max())
    return {
        "price": price,
        "prev_close": prev,
        "change_pct": (price / prev - 1) * 100 if price and prev else None,
        "sma50": _f(last.get("sma50")),
        "sma200": sma200,
        "sma200_prev": sma200_prev,
        "dist_sma200_pct": (price / sma200 - 1) * 100 if price and sma200 else None,
        "rsi": _f(last.get("rsi")),
        "macd": _f(last.get("macd")),
        "macd_signal": _f(last.get("macd_signal")),
        "high_52w": high,
        "low_52w": _f(year.min()),
        "dist_high_pct": (price / high - 1) * 100 if price and high else None,
        "perf_1m": _f(ret(21)),
        "perf_3m": _f(ret(63)),
        "perf_6m": _f(ret(126)),
        "perf_1y": _f(ret(252)),
        "perf_ytd": _f(ytd),
        "volatility": _f(vol),
        "max_drawdown_1y": _f(dd),
        "history_days": int(len(c)),
    }


# --------------------------------------------------------------------------
# Go / No-Go
# --------------------------------------------------------------------------
VERDICT_LABELS = {"GO": "GO", "WATCH": "BEOBACHTEN", "NOGO": "NO-GO"}
DECISION_LABELS = {"HOLD": "HALTEN", "WATCH": "BEOBACHTEN", "SELL": "VERKAUF PRÜFEN"}


def evaluate(snap: dict, info: dict, th: dict) -> dict:
    crit = []

    def add(group, name, passed, detail, weight=1):
        crit.append({"group": group, "name": name, "passed": passed,
                     "detail": detail, "weight": weight})

    p, s50, s200 = snap.get("price"), snap.get("sma50"), snap.get("sma200")
    s200p = snap.get("sma200_prev")

    # ---- Trend
    if p and s200:
        add("Trend", "Kurs über 200-Tage-Linie", p > s200,
            f"Kurs {_fmt(p)} vs. SMA200 {_fmt(s200)} ({'+' if snap['dist_sma200_pct'] > 0 else ''}{_fmt(snap['dist_sma200_pct'], 1)} %)", 2)
    else:
        add("Trend", "Kurs über 200-Tage-Linie", None, "Zu wenig Kurshistorie (unter 200 Handelstage)", 2)

    if s200 and s200p:
        add("Trend", "200-Tage-Linie steigt", s200 > s200p,
            f"SMA200 heute {_fmt(s200)} vs. vor 20 Tagen {_fmt(s200p)}")
    else:
        add("Trend", "200-Tage-Linie steigt", None, "Zu wenig Kurshistorie")

    if s50 and s200:
        add("Trend", "50-Tage über 200-Tage-Linie (Golden Cross)", s50 > s200,
            f"SMA50 {_fmt(s50)} vs. SMA200 {_fmt(s200)}" + ("" if s50 > s200 else " – Death Cross aktiv"))
    else:
        add("Trend", "50-Tage über 200-Tage-Linie (Golden Cross)", None, "Zu wenig Kurshistorie")

    # ---- Momentum
    rsi = snap.get("rsi")
    if rsi is not None:
        state = ("überkauft" if rsi > th["rsi_high"] else
                 "überverkauft" if rsi < th["rsi_low"] else "neutral")
        add("Momentum", f"RSI(14) zwischen {th['rsi_low']:g} und {th['rsi_high']:g}",
            th["rsi_low"] <= rsi <= th["rsi_high"], f"RSI {rsi:.0f} – {state}")
    else:
        add("Momentum", "RSI(14) im neutralen Bereich", None, "Keine Daten")

    m, ms = snap.get("macd"), snap.get("macd_signal")
    add("Momentum", "MACD über Signallinie", (m > ms) if m is not None and ms is not None else None,
        f"MACD {_fmt(m, 3)} vs. Signal {_fmt(ms, 3)}" if m is not None else "Keine Daten")

    p6 = snap.get("perf_6m")
    add("Momentum", "Performance 6 Monate positiv", (p6 > 0) if p6 is not None else None,
        f"{p6:+.1f} %".replace(".", ",") if p6 is not None else "Keine Daten")

    dh = snap.get("dist_high_pct")
    add("Momentum", f"Max. {th['max_dist_high']:g} % unter 52-Wochen-Hoch",
        (dh >= -th["max_dist_high"]) if dh is not None else None,
        f"{dh:+.1f} % vom Hoch".replace(".", ",") if dh is not None else "Keine Daten")

    # ---- Bewertung
    fpe = _f(info.get("forwardPE"))
    if fpe is None:
        add("Bewertung", f"KGV (erwartet) unter {th['max_forward_pe']:g}", None, "Keine Daten")
    elif fpe <= 0:
        add("Bewertung", f"KGV (erwartet) unter {th['max_forward_pe']:g}", False, "Negativer erwarteter Gewinn")
    else:
        add("Bewertung", f"KGV (erwartet) unter {th['max_forward_pe']:g}",
            fpe <= th["max_forward_pe"], f"KGV erwartet {_fmt(fpe, 1)}")

    peg = _f(info.get("trailingPegRatio") or info.get("pegRatio"))
    add("Bewertung", f"PEG-Ratio unter {th['max_peg']:g}",
        (0 < peg <= th["max_peg"]) if peg is not None else None,
        f"PEG {_fmt(peg)}" if peg is not None else "Keine Daten")

    # ---- Qualität
    pm = _f(info.get("profitMargins"))
    add("Qualität", f"Nettomarge über {th['min_profit_margin']:g} %",
        (pm * 100 >= th["min_profit_margin"]) if pm is not None else None,
        f"Nettomarge {_fmt(pm * 100, 1)} %" if pm is not None else "Keine Daten")

    rg = _f(info.get("revenueGrowth"))
    add("Qualität", "Umsatz wächst", (rg > 0) if rg is not None else None,
        f"Umsatzwachstum {_fmt(rg * 100, 1)} % (ggü. Vorjahresquartal)" if rg is not None else "Keine Daten")

    de = _f(info.get("debtToEquity"))
    add("Qualität", f"Verschuldungsgrad unter {th['max_debt_to_equity']:g} %",
        (de <= th["max_debt_to_equity"]) if de is not None else None,
        f"Fremd-/Eigenkapital {_fmt(de, 0)} %" if de is not None else "Keine Daten")

    fcf = _f(info.get("freeCashflow"))
    add("Qualität", "Free Cashflow positiv", (fcf > 0) if fcf is not None else None,
        "Positiv" if fcf and fcf > 0 else ("Negativ" if fcf is not None else "Keine Daten"))

    # ---- Analysten
    tgt = _f(info.get("targetMeanPrice"))
    if tgt and p:
        up = (tgt / p - 1) * 100
        add("Analysten", f"Kursziel mind. {th['min_upside']:g} % über Kurs", up >= th["min_upside"],
            f"Ø Kursziel {_fmt(tgt)} ({_fmt(up, 1)} % Potenzial)")
    else:
        add("Analysten", f"Kursziel mind. {th['min_upside']:g} % über Kurs", None, "Keine Analystendaten")

    total = sum(c["weight"] for c in crit if c["passed"] is not None)
    got = sum(c["weight"] for c in crit if c["passed"])
    score = round(got / total * 100) if total else None
    trend_ok = bool(p and s200 and p > s200)

    if score is None:
        verdict, summary = "WATCH", "Zu wenig Daten für eine Bewertung."
    elif score >= th["go_score"] and trend_ok:
        verdict, summary = "GO", "Die meisten Kriterien sind erfüllt und der langfristige Aufwärtstrend ist intakt."
    elif score < th["nogo_score"]:
        verdict, summary = "NOGO", "Zu viele Kriterien werden verfehlt."
    elif score >= th["go_score"] and not trend_ok:
        verdict, summary = "WATCH", "Starke Kennzahlen, aber der Kurs liegt unter der 200-Tage-Linie – Trendwende abwarten."
    else:
        verdict, summary = "WATCH", "Gemischtes Bild – auf der Watchlist beobachten."

    evaluated = sum(1 for c in crit if c["passed"] is not None)
    return {
        "score": score,
        "verdict": verdict,
        "verdict_label": VERDICT_LABELS[verdict],
        "summary": summary,
        "criteria": crit,
        "coverage": f"{evaluated} von {len(crit)} Kriterien mit Daten",
    }


# --------------------------------------------------------------------------
# Halten / Verkaufen für Depotpositionen
# --------------------------------------------------------------------------
def evaluate_position(pos: dict, price_pos, snap: dict, ev: dict, th: dict) -> dict:
    qty = _f(pos.get("qty")) or 0
    buy = _f(pos.get("buy_price"))
    value = price_pos * qty if price_pos is not None else None
    cost = buy * qty if buy else None
    pl = value - cost if value is not None and cost is not None else None
    pl_pct = (price_pos / buy - 1) * 100 if price_pos and buy else None

    reasons, sev = [], 0
    p, s50, s200, rsi = snap.get("price"), snap.get("sma50"), snap.get("sma200"), snap.get("rsi")

    if pl_pct is not None and pl_pct <= -th["stop_loss"]:
        sev = 2
        reasons.append(f"Stop-Loss erreicht: {_fmt(pl_pct, 1)} % unter Einstand (Grenze −{th['stop_loss']:g} %)")

    trend_break = bool(p and s200 and p < s200 * (1 - th["trend_break_buffer"] / 100))
    death = bool(s50 and s200 and s50 < s200)
    if trend_break and death:
        sev = 2
        reasons.append("Trendbruch: Kurs deutlich unter der 200-Tage-Linie und Death Cross (50T < 200T)")
    elif trend_break:
        sev = max(sev, 1)
        reasons.append(f"Kurs mehr als {th['trend_break_buffer']:g} % unter der 200-Tage-Linie")
    elif death:
        sev = max(sev, 1)
        reasons.append("Death Cross: 50-Tage-Linie unter 200-Tage-Linie")

    if rsi is not None and rsi > th["rsi_overheated"]:
        sev = max(sev, 1)
        reasons.append(f"RSI {rsi:.0f} – stark überkauft, Teilgewinne sichern prüfen")

    if ev.get("verdict") == "NOGO":
        sev = max(sev, 1)
        reasons.append(f"Gesamtscore nur {ev.get('score')}/100")

    if not reasons:
        reasons.append("Trend intakt, keine Warnsignale")

    decision = ["HOLD", "WATCH", "SELL"][sev]
    return {
        "decision": decision,
        "decision_label": DECISION_LABELS[decision],
        "reasons": reasons,
        "qty": qty,
        "buy_price": buy,
        "price": price_pos,
        "value": value,
        "cost": cost,
        "pl": pl,
        "pl_pct": pl_pct,
        "currency": pos.get("currency") or "EUR",
    }
