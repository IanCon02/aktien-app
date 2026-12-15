"""Erzeugt .ics-Kalenderdateien (Outlook, Google Kalender, Apple Kalender)."""
import datetime as dt

UTC = dt.timezone.utc


def _esc(s):
    return (str(s).replace("\\", "\\\\").replace(";", "\\;")
            .replace(",", "\\,").replace("\r\n", "\\n").replace("\n", "\\n"))


def _fold(line):
    if len(line.encode("utf-8")) <= 75:
        return line
    parts, cur, limit = [], "", 75
    for ch in line:
        if len((cur + ch).encode("utf-8")) > limit:
            parts.append(cur)
            cur, limit = ch, 74  # Folgezeilen beginnen mit Leerzeichen
        else:
            cur += ch
    parts.append(cur)
    return "\r\n ".join(parts)


def build_ics(events, calname="Aktien-Cockpit Termine"):
    stamp = dt.datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Aktien-Cockpit//DE",
             "CALSCALE:GREGORIAN", "METHOD:PUBLISH", f"X-WR-CALNAME:{_esc(calname)}"]
    for ev in events:
        lines += ["BEGIN:VEVENT", f"UID:{ev['uid']}", f"DTSTAMP:{stamp}"]
        if ev.get("datetime"):
            start = dt.datetime.fromisoformat(ev["datetime"]).astimezone(UTC)
            end = start + dt.timedelta(hours=1)
            lines += [f"DTSTART:{start:%Y%m%dT%H%M%SZ}", f"DTEND:{end:%Y%m%dT%H%M%SZ}"]
            trigger = "-P1D"
        else:
            d = dt.date.fromisoformat(ev["date"])
            lines += [f"DTSTART;VALUE=DATE:{d:%Y%m%d}",
                      f"DTEND;VALUE=DATE:{d + dt.timedelta(days=1):%Y%m%d}"]
            trigger = "-PT15H"  # Vortag, 9:00 Uhr
        lines.append(f"SUMMARY:{_esc(ev['title'])}")
        if ev.get("description"):
            lines.append(f"DESCRIPTION:{_esc(ev['description'])}")
        if ev.get("url"):
            lines.append(f"URL:{ev['url']}")
        lines.append("TRANSP:TRANSPARENT")
        lines += ["BEGIN:VALARM", "ACTION:DISPLAY", f"DESCRIPTION:{_esc(ev['title'])}",
                  f"TRIGGER:{trigger}", "END:VALARM", "END:VEVENT"]
    lines.append("END:VCALENDAR")
    return "\r\n".join(_fold(l) for l in lines) + "\r\n"
