Chart.js (lokal eingebunden – es werden keine Daten an Dritte gesendet)

  Datei:    chart.umd.js  (bereits minimiert)
  Version:  4.5.1
  Lizenz:   MIT (siehe LICENSE-chartjs.md)
  Quelle:   npm-Paket "chart.js@4.5.1", Datei dist/chart.umd.js
  SHA-256:  ecc3cd1eeb8c34d2178e3f59fd63ec5a3d84358c11730af0b9958dc886d7652a

Prüfen:    sha256sum lib/chart.umd.js
Aktualisieren: neues Paket von npm holen (npm pack chart.js), dist/chart.umd.js hierher kopieren,
               Version und Prüfsumme oben anpassen. wetter.php hängt automatisch eine neue
               Versionsnummer an die Adresse, damit Browser die neue Datei laden.

Die Bibliothek läuft komplett im Browser und baut keine Verbindungen zu anderen Servern auf
(die Content-Security-Policy von wetter.php würde das auch blockieren).
