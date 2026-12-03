# PiDRA: lokale Multi-User-Abnahme

Stand: isolierter Worktree `pidra-multi-user` auf Prenix. Der ursprüngliche Checkout und
der bestehende Einzelbetrieb sind unverändert. Dies ist keine Freigabe für die Beta.

## Start und Abnahme

Aus dem Worktree-Root mit Bun, PostgreSQL-17-Werkzeugen im PATH und lokalem Chromium.
Diese Befehle verwenden nur Wegwerf-Datenbanken; keine echte Dienst-URL oder Schlüssel
eintragen. Die Browser-Tests starten Vite selbst, erzeugen die virtuellen Passkeys und
Testkonten und räumen Datenbank und Server am Ende auf. Die Browser-Befehle
nacheinander starten, da sie sich den Vite-Arbeitsordner teilen.

```sh
export DATABASE_URL=postgres://fixture@127.0.0.1:1/pidra_test
export OPENAI_API_KEY=synthetic-test BRAVE_SEARCH_API_KEY=synthetic-test
bun --no-env-file scripts/migrations/rehearse.ts --through=13 --enforce
PIDRA_TENANT_ACCESS_BROWSER=1 bun run test:db tests-db/dashboard-beta-access.test.ts
PIDRA_TENANT_LOGIN_BROWSER=1 bun run test:db tests-db/dashboard-fixture-login.test.ts
PIDRA_PROFILE_PAGES_BROWSER=1 bun run test:db tests-db/dashboard-profile-pages.test.ts
PIDRA_TENANT_ROUTE_BROWSER=1 bun run test:db tests-db/dashboard-tenant-route.test.ts
bun run check
```

Abnahme für Offline-Notizen: Migration bis 0012 und Wiederholung ohne offene Schritte,
der gezielte Zwei-Konten-Chromium-Lauf, 480 Unit-, 619 Datenbank- und 149
Komponententests bestanden. Svelte meldete keine Fehler oder Warnungen. Der
Blackhole-Gesamtlauf hatte einen Timeout auf der Alt-Route `/runs/[id]` (411/412);
der gezielte Nachlauf dieser Route bestand 4/4.

Abnahme für Zugang/Recovery: Migration bis 0013 einschließlich Wiederholung ohne offene
Schritte, beide gezielten Chromium-Läufe (neuer Zugang und bisheriger Test-Login),
480 Unit-, 621 Datenbank- und 149 Komponententests. Die aktuelle Gesamtprüfung war grün,
inklusive Svelte (0 Fehler, 0 Warnungen) und vollständigem Blackhole-Lauf.

- **Lokal tatsächlich verbunden:** Die sichtbare Anmeldung mit virtuellen Passkeys und
  getrennten Test-PINs, der enge Cookie-Resolver, pro Konto abgeschirmte Berichts- und Notizseiten,
  geräteinterner Offline-Speicher und Wechsel/Widerruf. Ab 0012 lassen sich neue Notizen
  mit kontoeigener ID offline anlegen und bearbeiten; gleiche IDs aus verschiedenen
  Konten werden getrennt gespeichert. Der lokale Scheduler führt
  synthetische Mail und Primärkalender über die echten privaten Briefing-Stufen bis in
  Chromium. Tagesaufträge bleiben bei Neustart eindeutig; nach einem Crash wird nur ein
  exakt nachgewiesener Bericht abgeschlossen, nie neu generiert. Mail holt pro bestätigtem
  Postfach maximal drei Tage nach. Abdeckung einzelner APIs und weitere Checks:
  [Rehearsal-README](README.md).
- **Zugang lokal verifiziert:** Zwei fiktive Konten richten über einen befristeten
  Einmalcode je einen virtuellen Passkey ein und melden sich mit dem Test-PIN an.
  Ein gültiger Recovery-Code und ein verifizierter Ersatz-Passkey widerrufen nur
  die alten Passkeys und Sitzungen des betroffenen Kontos. Kein Widerruf bei
  Abbruch oder ungültigem Versuch. Die App-Rolle kann die Session-Tabelle nicht lesen.
  Ohne verbundene Quelle zeigt die Startseite „No report for …“. Beim simulierten
  06:30-Termin erstellt der lokale Lauf mit zwei leeren Modell-Mocks und ohne Suche
  eine Berichtshülle. Nach Neuladen stehen nur datierte Überschrift und Trennlinie da,
  keine Inhalte oder Aufforderung zum Verbinden einer Quelle.
- **Noch nicht aktiviert:** Live-Tenant-Auth, echte Einladungen/Recovery, produktiver Scheduler
  oder Connectoren, gemeinsame Quellen, echte Provider, Audio-Auslieferung im Tenant-UI
  und Billing. Per-Konto-Modell-/Audio-Messpfade sind lokal erprobt, keine Abrechnung; die
  bisherige Brave-Kappe bleibt global. Der Scope-Check verhindert neue ungebundene
  DB-Zugriffe, meldet aber noch 352 Altzugriffe. Kein Produktiv-Backup oder Rollout wurde
  geprüft. Der Browser widerruft über die Test-DB, nicht über eine neue Logout-Route.

## Vor der ersten echten Aktivierung

1. **Zugang und Migration:** Festlegen, wie der Einladungsnachweis und die
   Identitätsprüfung real erfolgen, wie Teilnehmer Recovery-Codes erhalten und aufbewahren,
   ob der PIN in der Beta nötig bleibt und wie Suspendierung und Logout erfolgen. Erst danach den verifizierten Alt-Eigentümer sowie Backup,
   Wiederherstellung, Rollback und getrennte Runtime-Rollen für einen realen Wechsel
   bestätigen. Empfehlenswert: geschlossene Einladung mit verifizierter Identität, kein
   allgemeiner Zugriff auf die Sitzungs- oder Zugangsdatenbank.
2. **Private Quellen und geteilte Inhalte:** Explizit freigeben, welche Mail-/Kalenderfelder
   nach welcher Einwilligung verarbeitet werden. OAuth, Schlüssel und tatsächliche
   Anbieterrechte/-Kapazität separat klären. Der gemeinsame Feed bleibt aus; alte
   Berichte/Analysen bleiben privat und sind nie Feed-Backfill.
3. **Offline-Altbestand:** Neue Offline-Notizen haben jetzt den Schlüssel `(user_id,id)`.
   Separat offen bleibt, ob und wie alte nicht zugeordnete Browser-Aktionen nach eindeutigem
   Eigentumsnachweis übernommen werden. Ohne Nachweis nicht automatisch zuordnen.
4. **Betrieb mit 100 Testern:** Später entscheiden, wie ungeklärte Scheduler-/Audio-Aufträge
   und längere Ausfälle behandelt werden, ob eine eng begrenzte Brave-Schreibberechtigung
   für die Kontozählung erteilt wird, und wann bestätigte Tarife tatsächlich aktiviert werden.
   Das bleibt getrennt von den intern geschätzten Verbrauchskosten.

## Lokale 100-Konten-Lastprobe

```sh
bun --no-env-file scripts/phase0/beta-load.ts
bun run test:db tests-db/brave-quota.test.ts
```

Nacheinander ausführen. Die Lastprobe erzeugt die Wegwerf-Datenbank selbst, nimmt keine
Dienstverbindung an und begrenzt die gleichzeitigen Briefings auf vier in einem Bun-Prozess.
Für jedes Konto werden private Mail, Newsletter und ein Primärkalendertermin simuliert
(je Quelle gleiche externe ID für alle Konten) und vier Modellantworten mit je 15 ms
simuliert. Ausgehende HTTP-Aufrufe sind im Lasttest-Worker gesperrt.

| Messung auf Prenix | Beobachtet |
|---|---:|
| Zuordnung und veröffentlichte Berichte | 100/100, je nur eigene Inhalte |
| Einreihen / Abarbeiten | 0,20 s / 3,24 s |
| p95 vom Einreihen bis zum Start / ab Start bis Abschluss | 3,01 s / 0,16 s |
| Höchster RSS des Worker-Prozesses / Wachstum der Test-DB | ca. 137 MiB / 1,66 MiB |
| Offene Worker-Transaktionen beim gehaltenen Abruf / bei der Synthese | 0 / 0 |
| Frischer Worker nach Neustart | 100 erkannt, 0 neue Läufe oder Mock-Aufrufe |

**Keine Produktionsprognose:** Der Lauf prüft lokale DB-/Worker-Orchestrierung mit kleinen
Daten und schnellen Mocks, nicht Anbieter-Latenzen, Limits, Schreiblast bei dauerhaftem
Betrieb, einen simultanen 100-Browser-Login oder den Zielhost. Die getrennte Brave-Probe
mit dem bestehenden Client ließ 30 von 100 synthetischen Suchanfragen bis zum HTTP-Mock
durch; 70 wurden abgewiesen. Die 30 Anfragen gelten weiterhin global pro UTC-Tag, inklusive
Retries. Der private 100-Konten-Lauf macht keine Suche und erhält keinen Zugriff auf den
Brave-Zähler. Die Aussagen gelten daher nicht für 100 persönliche Newsläufe. Bis zu den
offenen Entscheidungen oben ist keine weitere Aktivierung erfolgt.
