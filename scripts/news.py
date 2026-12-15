"""News-Aggregation aus mehreren Portalen (RSS) plus Yahoo-Finance-API.

Die Feeds stehen in der Konfiguration und lassen sich in der App unter
"Einstellungen" bearbeiten. Platzhalter in den URLs:
  {symbol}       z. B. SAP.DE
  {symbol_base}  z. B. SAP
  {name_q}       Firmenname in Anführungszeichen, URL-kodiert
  {query_de}     "<Name>" Aktie (URL-kodiert)
  {query_en}     <Name> stock (URL-kodiert)
"""
import datetime as dt
import html
import re
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote_plus

import feedparser
import requests

UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"}

_SUFFIX = re.compile(
    r"\b(inc|corp|corporation|co|ltd|limited|plc|ag|se|sa|nv|n\.v|kgaa|gmbh|holdings?|group|"
    r"class [a-c]|aktiengesellschaft|the)\b\.?", re.I)


def clean_name(name: str) -> str:
    n = _SUFFIX.sub("", name or "")
    n = re.sub(r"[,\.&]+", " ", n)
    n = re.sub(r"\s+", " ", n).strip()
    return n or name


def _strip_html(s):
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html.unescape(s or ""))).strip()


def _entry_time(e):
    for k in ("published_parsed", "updated_parsed"):
        t = e.get(k)
        if t:
            return dt.datetime(*t[:6], tzinfo=dt.timezone.utc)
    return None


def _fetch_feed(feed, ctx):
    url = feed["url"].format(**ctx)
    r = requests.get(url, headers=UA, timeout=8)
    r.raise_for_status()
    parsed = feedparser.parse(r.content)
    is_google = "news.google." in url
    items = []
    for e in parsed.entries[:40]:
        title = _strip_html(e.get("title"))
        src = None
        s = e.get("source")
        if isinstance(s, dict):
            src = s.get("title")
        if src and title.endswith(" - " + src):
            title = title[: -(len(src) + 3)]
        summary = "" if is_google else _strip_html(e.get("summary"))[:300]
        items.append({
            "title": title,
            "url": e.get("link"),
            "source": src or feed["name"],
            "feed": feed["name"],
            "published": _entry_time(e),
            "summary": summary,
        })
    return items


def _yahoo_api_news(symbol):
    import yfinance as yf
    out = []
    for n in (yf.Ticker(symbol).news or [])[:25]:
        c = n.get("content") or n
        url = ((c.get("canonicalUrl") or {}).get("url")
               or (c.get("clickThroughUrl") or {}).get("url") or n.get("link"))
        prov = (c.get("provider") or {}).get("displayName") or n.get("publisher") or "Yahoo Finance"
        pub = None
        if c.get("pubDate"):
            try:
                pub = dt.datetime.fromisoformat(str(c["pubDate"]).replace("Z", "+00:00"))
            except ValueError:
                pub = None
        elif n.get("providerPublishTime"):
            pub = dt.datetime.fromtimestamp(n["providerPublishTime"], tz=dt.timezone.utc)
        if c.get("title") and url:
            out.append({"title": c["title"], "url": url, "source": prov, "feed": "Yahoo Finance (API)",
                        "published": pub, "summary": _strip_html(c.get("summary"))[:300]})
    return out


def get_news(symbol: str, name: str, feeds: list, max_age_days: int = 7) -> dict:
    cname = clean_name(name)
    ctx = {
        "symbol": quote_plus(symbol),
        "symbol_base": quote_plus(symbol.split(".")[0]),
        "name_q": quote_plus(f'"{cname}"'),
        "query_de": quote_plus(f'"{cname}" Aktie'),
        "query_en": quote_plus(f"{cname} stock"),
    }
    jobs = [(f["name"], (lambda f=f: _fetch_feed(f, ctx))) for f in feeds if f.get("enabled", True)]
    jobs.append(("Yahoo Finance (API)", lambda: _yahoo_api_news(symbol)))

    items, errors = [], []
    with ThreadPoolExecutor(max_workers=6) as ex:
        futures = {ex.submit(fn): label for label, fn in jobs}
        for fut, label in futures.items():
            try:
                items.extend(fut.result(timeout=15))
            except Exception as e:  # ein kaputter Feed soll den Rest nicht blockieren
                errors.append({"feed": label, "error": str(e)[:160]})

    now = dt.datetime.now(dt.timezone.utc)
    cutoff = now - dt.timedelta(days=max_age_days)
    today_local = dt.datetime.now().astimezone().date()

    seen, out = set(), []
    for it in items:
        pub = it["published"]
        if pub and pub < cutoff:
            continue
        key = re.sub(r"\W+", "", (it["title"] or "").lower())[:80]
        if not key or key in seen:
            continue
        seen.add(key)
        it["is_today"] = bool(pub and pub.astimezone().date() == today_local)
        it["published"] = pub.isoformat() if pub else None
        out.append(it)

    out.sort(key=lambda x: x["published"] or "", reverse=True)
    return {
        "items": out[:100],
        "errors": errors,
        "sources": sorted({i["source"] for i in out}),
        "query_name": cname,
    }
