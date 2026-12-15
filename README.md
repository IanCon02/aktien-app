# Depot – Aktien-App fürs Handy

Schwarz-weiße Web-App im Stil von Trade Republic: Depot mit Verlauf, Watchlist mit GO/No-Go-Signal, Detailseite je Aktie (Chart mit 200-/50-Tage-Linie, Kennzahlen, Analysten, News) und Termine (Quartalszahlen, Dividenden) zum Abonnieren im Kalender.

**App öffnen:** https://iancon02.github.io/aktien-app/

## So funktioniert es

- Ein GitHub-Actions-Job (`.github/workflows/update.yml`) holt werktags alle 30 Minuten (7–21 Uhr UTC) Kurse, Kennzahlen, Termine und News über Yahoo Finance und Google News, berechnet die Signale und veröffentlicht alles als statische Dateien auf GitHub Pages. Am Wochenende läuft er einmal am Tag.
- Dein PC muss dafür nicht laufen.
- **Login und Verschlüsselung:** Die App öffnet sich erst nach Anmeldung mit E-Mail und Passwort. Dein Depot liegt nur verschlüsselt (AES-256, Schlüssel aus E-Mail + Passwort) in `app/depot.enc.json` und auf dem Handy. Das Passwort selbst ist nirgends gespeichert.

## Aktien-Pool und Watchlist

In `config/pool.json` stehen gut 100 wichtige Aktien aus 11 Sektoren. Sie werden alle mitberechnet. In der App tippst du unter „Watchlist → Alle Aktien“ auf den Stern, um eine Aktie auf deine Watchlist zu setzen. Die Auswahl wird verschlüsselt auf dem Handy gespeichert.

## Aktien zum Pool oder zur Grundliste hinzufügen

1. `config/watchlist.json` auf GitHub öffnen und auf den Stift tippen.
2. Eine Zeile wie `{"symbol": "SAP.DE", "name": "SAP"},` ergänzen. Das Symbol findest du auf finance.yahoo.com (deutsche Börse: `.DE`, Tokio: `.T`, Toronto: `.TO`).
3. „Commit changes“ tippen. Nach etwa 3 Minuten ist die Aktie in der App.

Die Regeln für die Signale (Schwellen für GO/No-Go, Stop-Loss usw.) stehen in `config/settings.json`.

## Termine im Kalender

Im Tab „Termine“ auf „Earnings abonnieren“ tippen. Dann aktualisiert sich dein Kalender von selbst. Alternativ die Adresse `https://iancon02.github.io/aktien-app/data/earnings.ics` (alle Termine: `termine.ics`) im Kalender als Abo eintragen.

## Gut zu wissen

- Kurse sind bis zu 30 Minuten verzögert.
- GitHub pausiert geplante Jobs in öffentlichen Repos nach 60 Tagen ohne Aktivität. Dann unter „Actions“ auf „Enable workflow“ tippen oder einfach irgendeine Datei ändern.
- Die Signale sind feste Regeln auf Basis öffentlicher Daten und **keine Anlageberatung**.

## Aufbau

```
app/                 Web-App (HTML, CSS, JS, Service Worker)
scripts/             Datenjob (Python): analysis.py, news.py, ics_export.py, build_data.py
config/              watchlist.json, settings.json
.github/workflows/   update.yml
```
