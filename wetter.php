<?php
declare(strict_types=1);

/**
 * WETTERSTATION – DASHBOARD  (wetter.php)
 *
 * Diese eine Datei erfüllt mehrere Aufgaben:
 *   1. wetter.php?api=1               liefert die aufbereiteten Messwerte als JSON (Datenabruf per XHR).
 *   2. wetter.php                     liefert das Dashboard (HTML), das wetter.css und wetter.js lädt.
 *   3. wetter.php?ansicht=charts      liefert die Seite mit den Diagrammen (wetter_charts.js, lib/chart.umd.js).
 *   4. wetter.php?api=charts&range=…  liefert die Diagrammdaten aus der PostgreSQL-Datenbank (day | week | month).
 *
 * Alle Einstellungen stehen in config_wetter.php (Zugangsdaten, Quellen, Datenbank, Diagramme).
 *
 * Datenfluss:
 *   Außensensor: Quelle (URL, seitenweise per ?offset=…)  ->  PHP sammelt alle Seiten ein und
 *                ordnet die Sensoren den Kacheln zu.
 *   Innensensor: JSON-Datei auf dem Server (Pfad in 'indoor_file')  ->  PHP liest Temperatur,
 *                Luftfeuchte und Batterie aus.
 *   Beides geht als JSON an den Browser  ->  wetter.js zeichnet die Werte.
 *
 * Aufbau der Datei
 *   1. Einstellungen laden  config_wetter.php einlesen und prüfen
 *   2. Sicherheit           Zugriffsschutz (Netz-Filter, Passwort), Sicherheits-Header
 *   3. Hilfsfunktionen      Quelle sicher abrufen, Seiten zusammenführen
 *   4. Auswertung           Außensensoren zuordnen, Taupunkt / gefühlte Temperatur berechnen,
 *                           Innensensor-Datei lesen
 *   5. Zwischenspeicher     schützt Sensoren und Datenbank vor zu vielen Abfragen
 *   6. Diagrammdaten        PostgreSQL abfragen (nur lesend) und für die Diagramme aufbereiten
 *   7. XHR-Endpunkte        ?api=1 und ?api=charts
 *   8. Seitenausgabe        Dashboard und Diagramm-Seite (HTML)
 *
 * SICHERHEIT – Überblick der Schutzmaßnahmen
 *   - Zugriffsschutz (optional): erlaubte Netze und/oder Benutzername + Passwort (Abschnitt 1/2)
 *   - Sicherheits-Header: strenge Content-Security-Policy, kein Einbetten in fremde Seiten,
 *     kein Content-Sniffing, keine Referrer, HSTS bei HTTPS
 *   - Abrufe der Sensoren: nur http/https, begrenzte Weiterleitungen, Größenlimit, Zertifikatsprüfung
 *   - Zwischenspeicher: viele Browser/Anfragen belasten die Sensoren nicht (Schutz vor Überlastung)
 *   - Datenschutz: keine MAC-Adressen, WLAN-Namen oder internen Fehlertexte an den Browser
 *   - Dateizugriff: lokale Pfade werden geprüft; Beispiel-/Datendateien liegen in "daten/" (gesperrt)
 *   - Datenbank: nur lesend (Sitzung read-only), vorbereitete Abfragen, Zeitlimit; Zugangsdaten nur in
 *     config_wetter.php; Fehlertexte der Datenbank gelangen nie in den Browser
 *   WICHTIG: Dieses Dashboard sollte nur im eigenen Netz oder hinter HTTPS erreichbar sein.
 *            Siehe Hinweise bei 'allowed_networks' und 'auth_user'.
 */

/* =====================================================================
 *  1. EINSTELLUNGEN LADEN  (die Einstellungen selbst stehen in config_wetter.php)
 * ===================================================================== */
define('WETTER_APP', true);      // erlaubt config_wetter.php, geladen zu werden

// Standardwerte für Abschnitte, die in einer älteren Konfigurationsdatei fehlen könnten
const DEFAULT_DB = [
    'host' => 'localhost', 'port' => 5432, 'name' => 'wetter', 'user' => 'wetter_lesen', 'password' => '',
    'sslmode' => 'prefer', 'connect_timeout' => 5, 'statement_timeout_ms' => 8000,
    'tbl_outdoor' => 'outdoor_weather', 'tbl_indoor' => 'indoor_weather',
    'tbl_outdoor_daily' => 'outdoor_weather_daily', 'tbl_indoor_daily' => 'indoor_weather_daily',
];
const DEFAULT_RAIN = [
    'state_dir' => __DIR__ . '/daten', 'state_file' => 'rain_state.json', 'rising_minutes' => 15, 'midnight_gap_minutes' => 15,
];
const DEFAULT_SCENE = [
    'humidity_limit' => 90, 'latitude' => 51.0, 'longitude' => 10.0, 'clear_index' => 0.70, 'dense_index' => 0.35,
];
const DEFAULT_CHARTS = [
    'daily_hours' => 24, 'weekly_days' => 7, 'monthly_days' => 28, 'max_points' => 1500, 'refresh_seconds' => 60, 'cache_seconds' => 30,
];

/** Gültiger Tabellenname (optional mit Schema) bzw. Spaltenname? Nur Buchstaben, Ziffern, Unterstrich. */
function valid_ident(string $s, bool $allowSchema = true): bool
{
    $re = $allowSchema ? '/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/' : '/^[A-Za-z_][A-Za-z0-9_]*$/';
    return (bool)preg_match($re, $s);
}

/** Bricht mit einer allgemeinen Meldung ab; Einzelheiten stehen nur im Server-Log. */
function config_error(string $detail): void
{
    error_log('[wetter-dashboard] Konfiguration: ' . $detail);
    http_response_code(500);
    header('Content-Type: text/plain; charset=utf-8');
    echo 'Konfiguration fehlt oder ist ungültig (Einzelheiten im Server-Log).';
    exit;
}

/** Lädt config_wetter.php, ergänzt Standardwerte und prüft alle Einstellungen, die in SQL/Befehle einfließen. */
function load_config(): array
{
    $file = __DIR__ . '/config_wetter.php';
    $cfg  = is_file($file) ? (static function () use ($file) { return require $file; })() : null;
    if (!is_array($cfg)) config_error('config_wetter.php nicht gefunden oder liefert kein Array');

    $cfg['db']     = array_replace(DEFAULT_DB,     is_array($cfg['db'] ?? null)     ? $cfg['db']     : []);
    $cfg['charts'] = array_replace(DEFAULT_CHARTS, is_array($cfg['charts'] ?? null) ? $cfg['charts'] : []);
    $cfg['rain']   = array_replace(DEFAULT_RAIN,   is_array($cfg['rain'] ?? null)   ? $cfg['rain']   : []);
    $cfg['scene']  = array_replace(DEFAULT_SCENE,  is_array($cfg['scene'] ?? null)  ? $cfg['scene']  : []);
    $cfg['timezone'] = (string)($cfg['timezone'] ?? 'Europe/Berlin');

    $db = $cfg['db']; $ch = $cfg['charts'];
    if (!in_array($cfg['timezone'], timezone_identifiers_list(), true))        config_error('timezone ungültig');
    if (!preg_match('~^[A-Za-z0-9._:/-]+$~', (string)$db['host']))              config_error('db.host ungültig');
    if (!preg_match('~^[A-Za-z0-9_.-]+$~', (string)$db['name']))                config_error('db.name ungültig');
    if ((int)$db['port'] < 1 || (int)$db['port'] > 65535)                       config_error('db.port ungültig');
    if (!in_array($db['sslmode'], ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'], true)) config_error('db.sslmode ungültig');
    foreach (['tbl_outdoor', 'tbl_indoor', 'tbl_outdoor_daily', 'tbl_indoor_daily'] as $k) {
        if (!valid_ident((string)$db[$k]))                                      config_error("db.$k ungültig");
    }
    $ranges = ['daily_hours' => [1, 168], 'weekly_days' => [2, 31], 'monthly_days' => [2, 366], 'max_points' => [50, 5000],
               'refresh_seconds' => [10, 3600], 'cache_seconds' => [0, 600]];
    foreach ($ranges as $k => [$min, $max]) {
        if (!is_numeric($ch[$k]) || $ch[$k] < $min || $ch[$k] > $max)           config_error("charts.$k muss zwischen $min und $max liegen");
        $cfg['charts'][$k] = (int)$ch[$k];
    }
    $sc = $cfg['scene'];
    if (!is_numeric($sc['humidity_limit']) || $sc['humidity_limit'] < 50 || $sc['humidity_limit'] > 100) config_error('scene.humidity_limit muss zwischen 50 und 100 liegen');
    $hasLoc = $sc['latitude'] !== null && $sc['longitude'] !== null;
    if ($hasLoc && (!is_numeric($sc['latitude']) || abs((float)$sc['latitude']) > 90 || !is_numeric($sc['longitude']) || abs((float)$sc['longitude']) > 180)) {
        config_error('scene.latitude/longitude ungültig (Breite -90..90, Länge -180..180, oder beide null)');
    }
    if (!is_numeric($sc['clear_index']) || !is_numeric($sc['dense_index']) || $sc['dense_index'] < 0.05 || $sc['clear_index'] > 1.0 || $sc['dense_index'] >= $sc['clear_index']) {
        config_error('scene.clear_index/dense_index ungültig (0,05 <= dense_index < clear_index <= 1)');
    }
    $cfg['scene'] = ['humidity_limit' => (float)$sc['humidity_limit'],
                     'latitude' => $hasLoc ? (float)$sc['latitude'] : null, 'longitude' => $hasLoc ? (float)$sc['longitude'] : null,
                     'clear_index' => (float)$sc['clear_index'], 'dense_index' => (float)$sc['dense_index']];
    $rn = $cfg['rain'];
    if (!is_string($rn['state_dir']) || $rn['state_dir'] === '' || str_contains($rn['state_dir'], "\0")) config_error('rain.state_dir ungültig');
    if (!is_string($rn['state_file']) || !preg_match('/^[A-Za-z0-9._-]{1,80}$/', $rn['state_file']))      config_error('rain.state_file ungültig (nur Dateiname, keine Pfade)');
    foreach (['rising_minutes' => [1, 240], 'midnight_gap_minutes' => [1, 180]] as $k => [$min, $max]) {
        if (!is_numeric($rn[$k]) || $rn[$k] < $min || $rn[$k] > $max)                                     config_error("rain.$k muss zwischen $min und $max liegen");
        $cfg['rain'][$k] = (int)$rn[$k];
    }
    date_default_timezone_set($cfg['timezone']);
    return $cfg;
}

$CONFIG = load_config();

// Fehler nie im Browser ausgeben (könnten Pfade verraten); sie landen im Server-Log
@ini_set('display_errors', '0');
define('DEBUG_DETAILS', !empty($CONFIG['debug']));

/* =====================================================================
 *  2. SICHERHEIT
 * ===================================================================== */

/** HTML-Escape-Kurzform. */
function h(string $s): string
{
    return htmlspecialchars($s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}

/**
 * Erzeugt eine Fehlermeldung für den Browser. Die technischen Details (Adressen, Pfade,
 * cURL-Texte) werden nur ins Server-Log geschrieben und erscheinen im Browser nur mit 'debug'.
 */
function fail(string $public, string $detail = ''): RuntimeException
{
    if ($detail !== '') error_log('[wetter-dashboard] ' . $public . ' – ' . $detail);
    return new RuntimeException($public . (DEBUG_DETAILS && $detail !== '' ? ' (' . $detail . ')' : ''));
}

/** Beendet die Anfrage mit Fehlerstatus und kurzer Textmeldung. */
function deny(int $code, string $text, array $headers = []): void
{
    http_response_code($code);
    header('Content-Type: text/plain; charset=utf-8');
    header('Cache-Control: no-store');
    foreach ($headers as $hd) header($hd);
    echo $text;
    exit;
}

/** Liegt die IP-Adresse in einem Netz (CIDR, IPv4 und IPv6)? */
function ip_in_cidr(string $ip, string $cidr): bool
{
    [$subnet, $bits] = array_pad(explode('/', $cidr, 2), 2, null);
    $ipBin  = @inet_pton($ip);
    $subBin = @inet_pton((string)$subnet);
    if ($ipBin === false || $subBin === false || strlen($ipBin) !== strlen($subBin)) return false;
    $max  = strlen($ipBin) * 8;
    $bits = $bits === null ? $max : (int)$bits;
    if ($bits < 0 || $bits > $max) return false;
    $bytes = intdiv($bits, 8); $rest = $bits % 8;
    if ($bytes > 0 && substr($ipBin, 0, $bytes) !== substr($subBin, 0, $bytes)) return false;
    if ($rest === 0) return true;
    $mask = (0xFF << (8 - $rest)) & 0xFF;
    return (ord($ipBin[$bytes]) & $mask) === (ord($subBin[$bytes]) & $mask);
}

/**
 * Prüft den Zugriff (vor jeder Ausgabe):
 *   1. Netz-Filter  'allowed_networks'  (nur die Verbindungsadresse zählt, keine Header wie
 *      X-Forwarded-For, denn die kann jeder Client selbst setzen)
 *   2. Passwort     'auth_user' + 'auth_password_hash'  (HTTP Basic)
 */
function require_access(array $cfg): void
{
    // 1. Netze
    if (!empty($cfg['allowed_networks'])) {
        $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
        if (stripos($ip, '::ffff:') === 0) $ip = substr($ip, 7);          // IPv4 in IPv6-Schreibweise
        $ok = false;
        foreach ($cfg['allowed_networks'] as $net) {
            if (ip_in_cidr($ip, (string)$net)) { $ok = true; break; }
        }
        if (!$ok) deny(403, 'Zugriff nicht erlaubt.');
    }

    // 2. Passwort
    if ($cfg['auth_user'] !== '' && $cfg['auth_password_hash'] !== '') {
        $user = $_SERVER['PHP_AUTH_USER'] ?? null;
        $pass = $_SERVER['PHP_AUTH_PW'] ?? null;
        if ($user === null) {                                              // Server reicht Basic-Auth manchmal nur als Header weiter (CGI/FPM)
            $hdr = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
            if (stripos($hdr, 'basic ') === 0) {
                $dec = base64_decode(substr($hdr, 6), true);
                if ($dec !== false && str_contains($dec, ':')) [$user, $pass] = explode(':', $dec, 2);
            }
        }
        // Beides immer prüfen und zeitkonstant vergleichen, damit man nicht erkennt, welcher Teil falsch war
        $userOk = hash_equals((string)$cfg['auth_user'], (string)$user);
        $passOk = password_verify((string)$pass, (string)$cfg['auth_password_hash']);
        if (!($userOk && $passOk)) {
            usleep(random_int(300000, 600000));                            // bremst Durchprobieren
            deny(401, 'Anmeldung erforderlich.', ['WWW-Authenticate: Basic realm="Wetterstation", charset="UTF-8"']);
        }
    }
}

/**
 * Sicherheits-Header für Seite und Datenabruf.
 *   Content-Security-Policy: es darf nur eigener Code laufen (keine Skripte von außen, keine
 *     eingeschleusten Skripte), Abrufe gehen nur an die eigene Adresse, Einbetten in fremde
 *     Seiten ist verboten. Inline-Stile bleiben erlaubt, weil die Kacheln ihre Position per
 *     style-Attribut setzen (nur Stil-Attribute, keine <style>-Blöcke).
 */
function send_security_headers(bool $isApi): void
{
    header('X-Content-Type-Options: nosniff');                // Browser darf Dateitypen nicht "erraten"
    header('Referrer-Policy: no-referrer');                   // keine Adresse an verlinkte Seiten verraten
    header('X-Frame-Options: DENY');                          // kein Einbetten (Clickjacking), ältere Browser
    header('Cross-Origin-Opener-Policy: same-origin');
    header('Cross-Origin-Resource-Policy: same-origin');
    header('Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    header("Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; "
         . "style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; "
         . "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
    if (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') {
        header('Strict-Transport-Security: max-age=15552000');   // Browser nutzt künftig nur noch HTTPS
    }
    if ($isApi) {
        header('Cache-Control: no-store');
    }
}

/* =====================================================================
 *  3. HILFSFUNKTIONEN: QUELLE ABRUFEN
 * ===================================================================== */

/** Ist der Wert eine http(s)-URL? (sonst wird er als lokale Datei behandelt) */
function is_http(string $u): bool
{
    return (bool)preg_match('~^https?://~i', $u);
}

/**
 * Wandelt einen konfigurierten Dateipfad in einen sicheren, absoluten Pfad um.
 *   absolut (Linux, Windows, UNC)  -> unverändert (bewusste Entscheidung des Betreibers)
 *   relativ                        -> muss existieren und innerhalb dieses Ordners liegen
 *                                     (verhindert "../"-Ausbrüche)
 * Rückgabe null, wenn der Pfad nicht verwendbar ist.
 */
function resolve_path(string $p): ?string
{
    if ($p === '' || str_contains($p, "\0")) return null;
    $absolute = str_starts_with($p, '/') || str_starts_with($p, '\\\\') || preg_match('~^[A-Za-z]:[\\\\/]~', $p);
    if ($absolute) return $p;
    $real = realpath(__DIR__ . '/' . $p);
    $base = realpath(__DIR__);
    if ($real === false || $base === false) return null;
    return str_starts_with($real, $base . DIRECTORY_SEPARATOR) ? $real : null;
}

/** Liest eine lokale Datei, aber höchstens $limit Bytes. Gibt false zurück bei Fehlern/zu groß. */
function read_local_file(string $path, int $limit)
{
    $size = @filesize($path);
    if ($size === false || $size > $limit || !is_file($path)) return false;
    return @file_get_contents($path, false, null, 0, $limit + 1);
}

/**
 * Holt den Rohtext einer URL oder lokalen Datei.
 * Wirft eine RuntimeException mit unbedenklicher Meldung, wenn der Abruf scheitert
 * (Details nur im Server-Log).
 */
function fetch_raw(string $src, array $cfg): string
{
    $timeout = (int)$cfg['http_timeout'];
    $limit   = (int)$cfg['max_bytes'];

    // Lokale Datei (Testbetrieb)
    if (!is_http($src)) {
        $path = resolve_path($src);
        $raw  = $path === null ? false : read_local_file($path, $limit);
        if ($raw === false) throw fail('Quelldatei nicht lesbar', $src);
        return $raw;
    }

    // Per cURL, wenn verfügbar
    if (function_exists('curl_init')) {
        $ch = curl_init($src);
        $buf = '';
        curl_setopt_array($ch, [
            CURLOPT_TIMEOUT         => $timeout,
            CURLOPT_CONNECTTIMEOUT  => $timeout,
            CURLOPT_HTTPHEADER      => ['Accept: application/json'],
            CURLOPT_FOLLOWLOCATION  => true,
            CURLOPT_MAXREDIRS       => 3,                                      // keine endlosen Weiterleitungen
            CURLOPT_PROTOCOLS       => CURLPROTO_HTTP | CURLPROTO_HTTPS,       // kein file://, ftp://, gopher:// …
            CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_SSL_VERIFYPEER  => true,                                   // Zertifikate immer prüfen
            CURLOPT_SSL_VERIFYHOST  => 2,
            // Antwort in Stücken einsammeln und bei Überschreitung des Limits abbrechen
            CURLOPT_WRITEFUNCTION   => static function ($c, string $chunk) use (&$buf, $limit): int {
                $buf .= $chunk;
                return strlen($buf) > $limit ? 0 : strlen($chunk);
            },
        ]);
        $ok   = curl_exec($ch);
        $err  = curl_error($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
        if (strlen($buf) > $limit) throw fail('Antwort der Quelle ist zu groß', $src);
        if ($ok === false)         throw fail('Quelle nicht erreichbar', $err . ' – ' . $src);
        if ($code >= 400)          throw fail('Quelle antwortet mit HTTP ' . $code, $src);
        return $buf;
    }

    // Fallback ohne cURL
    $ctx = stream_context_create([
        'http' => ['timeout' => $timeout, 'header' => "Accept: application/json\r\n", 'max_redirects' => 3],
        'ssl'  => ['verify_peer' => true, 'verify_peer_name' => true],
    ]);
    $raw = @file_get_contents($src, false, $ctx, 0, $limit + 1);
    if ($raw === false)         throw fail('Quelle nicht erreichbar', $src);
    if (strlen($raw) > $limit)  throw fail('Antwort der Quelle ist zu groß', $src);
    return $raw;
}

/** Hängt ?offset=N an die URL an (ein vorhandener offset wird ersetzt). */
function with_offset(string $url, int $offset): string
{
    $url = preg_replace('/([?&])offset=[^&]*&?/', '$1', $url);
    $url = rtrim($url, '?&');
    return $url . (str_contains($url, '?') ? '&' : '?') . 'offset=' . $offset;
}

/**
 * Ruft die Quelle wiederholt mit wachsendem offset auf und akkumuliert alle Seiten
 * zu einer Gesamtliste (bis "total" erreicht ist).
 *
 * Verhalten bei Fehlern:
 *   - erste Seite fehlt    -> Exception (Gesamtfehler, Dashboard zeigt "Keine Daten")
 *   - spätere Seite fehlt  -> bisherige Daten bleiben, Warnung wird mitgeliefert
 *
 * Rückgabe: [Komponenten, total, Anzahl geladener Seiten, Warnung|null]
 */
function load_components(array $cfg): array
{
    $src = $cfg['source_url'];
    $all = []; $seen = []; $offset = 0; $total = null; $pages = 0; $warn = null;
    $maxComponents = 5000;                                   // Obergrenze gegen übergroße Antworten

    for ($page = 0; $page < max(1, (int)$cfg['max_pages']); $page++) {
        try {
            $url  = is_http($src) ? with_offset($src, $offset) : $src;
            $data = json_decode(fetch_raw($url, $cfg), true, 32);
            if (!is_array($data) || !isset($data['components']) || !is_array($data['components'])) {
                throw fail('Antwort der Quelle ist ungültig', 'kein "components"-Feld');
            }
        } catch (RuntimeException $e) {
            if ($page === 0) throw $e;
            $warn = 'Seite ' . ($page + 1) . ' konnte nicht geladen werden';
            break;
        }
        $pages++;
        $chunk = $data['components'];

        // Komponenten dieser Seite anhängen (Dubletten über den key vermeiden)
        foreach ($chunk as $c) {
            if (!is_array($c)) continue;
            $k = (string)($c['key'] ?? '');
            if ($k !== '' && isset($seen[$k])) continue;
            if ($k !== '') $seen[$k] = true;
            $all[] = $c;
        }

        $total   = (int)($data['total'] ?? count($all));
        $offset += count($chunk);
        if (count($all) >= $maxComponents) { $warn = 'Zu viele Komponenten, Rest ignoriert'; break; }
        // Lokale Datei: nur eine Seite. Quelle erschöpft: fertig.
        if (!is_http($src) || !$chunk || $offset >= $total) break;
    }
    if ($total !== null && count($all) < $total && $warn === null) {
        $warn = count($all) . ' von ' . $total . ' Komponenten geladen';
    }
    return [$all, $total ?? count($all), $pages, $warn];
}

/* =====================================================================
 *  4. AUSWERTUNG
 * ===================================================================== */

/** Passt ein Sensor auf eine Zuordnungsregel aus $CONFIG['map']? */
function sensor_matches(array $s, array $rule): bool
{
    if (isset($rule['id'])   && !in_array($s['id'],  $rule['id'],  true)) return false;
    if (isset($rule['obj'])  && !in_array($s['obj'], $rule['obj'], true)) return false;
    if (isset($rule['idx'])  && $s['idx'] !== $rule['idx'])               return false;
    if (isset($rule['name']) && !preg_match($rule['name'], $s['name']))   return false;
    if (isset($rule['not'])  &&  preg_match($rule['not'],  $s['name']))   return false;
    return true;
}

/** Taupunkt (°C) nach der Magnus-Formel aus Temperatur (°C) und Luftfeuchte (%). */
function dew_point(?float $t, ?float $rh): ?float
{
    if ($t === null || $rh === null || $rh <= 0) return null;
    $g = log($rh / 100) + 17.62 * $t / (243.12 + $t);
    return 243.12 * $g / (17.62 - $g);
}

/**
 * Gefühlte Temperatur (°C):
 *   <= 10 °C und Wind  -> Windchill
 *   >= 27 °C und feucht -> Hitzeindex (Rothfusz)
 *   sonst               -> gleich der Lufttemperatur
 */
function feels_like(?float $t, ?float $rh, ?float $ms): ?float
{
    if ($t === null) return null;
    $kmh = ($ms ?? 0) * 3.6;
    if ($t <= 10 && $kmh > 4.8) {
        $p = $kmh ** 0.16;
        return 13.12 + 0.6215 * $t - 11.37 * $p + 0.3965 * $t * $p;
    }
    if ($t >= 27 && $rh !== null && $rh >= 40) {
        $f  = $t * 9 / 5 + 32;
        $hi = -42.379 + 2.04901523 * $f + 10.14333127 * $rh - 0.22475541 * $f * $rh
            - 0.00683783 * $f * $f - 0.05481717 * $rh * $rh + 0.00122874 * $f * $f * $rh
            + 0.00085282 * $f * $rh * $rh - 0.00000199 * $f * $f * $rh * $rh;
        return ($hi - 32) * 5 / 9;
    }
    return $t;
}

/**
 * Liest die Innensensor-Datei und gibt die Werte für den Browser zurück.
 *
 * Rückgabe:
 *   null                    wenn kein Pfad konfiguriert ist
 *   ['ok' => false, ...]    wenn die Datei fehlt oder unbrauchbar ist (mit Fehlertext)
 *   ['ok' => true, ...]     temp (°C), humidity (%), battery (%), battery_v (V),
 *                           ts/age (Zeitstempel des Sensors, Alter in s), stale_after (s), rssi
 * Aus der Datei werden nur diese Werte übernommen – alles andere (WLAN-Name, IP- und
 * MAC-Adressen …) verlässt den Server nicht. Ein Fehler hier lässt den Abruf der Außenwerte
 * nicht scheitern.
 */
function read_indoor(array $cfg): ?array
{
    $configured = trim((string)($cfg['indoor_file'] ?? ''));
    if ($configured === '') return null;

    $path = resolve_path($configured);
    if ($path === null) {
        error_log('[wetter-dashboard] Innensensor-Datei: Pfad nicht verwendbar – ' . $configured);
        return ['ok' => false, 'error' => 'Innensensor-Datei nicht lesbar' . (DEBUG_DETAILS ? ' (' . $configured . ')' : '')];
    }

    // Die Datei wird vom Sensor-Skript regelmäßig neu geschrieben: bei unvollständigem
    // JSON (Datei wird gerade geschrieben) bis zu dreimal kurz wiederholen.
    $data = null; $err = 'Innensensor-Datei nicht lesbar';
    for ($try = 0; $try < 3; $try++) {
        $raw = read_local_file($path, (int)$cfg['max_bytes']);
        if ($raw === false) { error_log('[wetter-dashboard] Innensensor-Datei nicht lesbar – ' . $path); break; }
        $data = json_decode($raw, true, 32);
        if (is_array($data)) { $err = null; break; }
        $err = 'Innensensor-Datei enthält kein gültiges JSON';
        usleep(150000);
    }
    if ($err !== null) return ['ok' => false, 'error' => $err];

    $num = static fn($v): ?float => (is_numeric($v) && !is_bool($v)) ? round((float)$v, 3) : null;
    $out = [
        'temp'      => $num($data['temperature:0']['tC'] ?? null),
        'humidity'  => $num($data['humidity:0']['rh'] ?? null),
        'battery'   => $num($data['devicepower:0']['battery']['percent'] ?? null),
        'battery_v' => $num($data['devicepower:0']['battery']['V'] ?? null),
    ];
    if (count(array_filter($out, static fn($x) => $x !== null)) === 0) {
        return ['ok' => false, 'error' => 'Keine Sensorwerte in der Innensensor-Datei'];
    }

    // Zeitstempel des Sensors; ersatzweise Änderungszeit der Datei
    $ts     = $num($data['sys']['unixtime'] ?? null) ?? (int)@filemtime($path);
    $period = (int)($data['sys']['wakeup_period'] ?? 0);   // Meldeintervall des Sensors (Tiefschlaf)

    return ['ok' => true] + $out + [
        'ts'          => (int)$ts,
        'age'         => $ts ? max(0, time() - (int)$ts) : null,
        // Ein Sensor im Tiefschlaf meldet sich nur alle $period Sekunden: erst deutlich danach "veraltet"
        'stale_after' => $period > 0 ? (int)($period * 1.5) + 60 : (int)$cfg['stale_after'],
        'rssi'        => $num($data['wifi']['rssi'] ?? null),
    ];
}

/* ---------------------------------------------------------------------
 *  Regen: Tagesmenge aus dem aufsummierenden Sensor
 *
 *  Der Sensor meldet einen Zähler, der nur steigt. Die Zustandsdatei (JSON) wird von wetter_db.sh
 *  geschrieben; DAS DASHBOARD LIEST SIE NUR (es schreibt nie dorthin). Inhalt:
 *    baseline          Zählerstand von 0 Uhr (einziges Pflichtfeld)
 *    date              Tag, zu dem baseline gehört (YYYY-MM-DD); fehlt es, gilt baseline für heute
 *    carry             Menge, die vor einem Zurücksetzen des Sensors schon an diesem Tag gefallen war (sonst 0)
 *    last_total/last_ts  zuletzt gelesener Zählerstand und Zeitpunkt (Unix-Zeit)
 *    last_increase_ts  Zeitpunkt des letzten Anstiegs (-> "es regnet")
 *  Tagesmenge = carry + (aktueller Zählerstand - baseline).
 *
 *  Fehlende Felder werden ergänzt, die Datei darf also auch von Hand angelegt werden, z. B.
 *  {"baseline": 263}. Liegt "date" vor heute (das Skript hat noch nicht neu geschrieben), rechnet das
 *  Dashboard den Tageswechsel nur im Speicher durch: Als Mitternachtsstand gilt der letzte Wert kurz vor
 *  0 Uhr (höchstens 'midnight_gap_minutes' davor), sonst der aktuelle Zählerstand.
 *  Dieselbe Rechenregel steckt in wetter_db.sh.
 * ------------------------------------------------------------------- */

/** Ein Rechenschritt (reine Funktion): Zustand + Zählerstand -> neuer Zustand (wird nur berechnet, nicht gespeichert). */
function rain_state_step(?array $st, float $total, int $now, int $gapSec): array
{
    $today = date('Y-m-d', $now);
    if ($st === null) {
        return ['date' => $today, 'baseline' => $total, 'carry' => 0.0,
                'last_total' => $total, 'last_ts' => $now, 'last_increase_ts' => null];
    }
    if ($st['date'] !== $today) {                                   // neuer Tag
        $midnight = (new DateTimeImmutable('@' . $now))->setTimezone(new DateTimeZone(date_default_timezone_get()))
                        ->setTime(0, 0, 0)->getTimestamp();
        $recent = $st['last_ts'] >= $midnight - $gapSec && $st['last_ts'] < $midnight;
        $st['baseline'] = $recent ? $st['last_total'] : $total;
        $st['carry']    = 0.0;
        $st['date']     = $today;
    }
    if ($total < $st['last_total'] - 0.0001) {                      // Sensor wurde zurückgesetzt
        $st['carry']   += max(0.0, $st['last_total'] - $st['baseline']);
        $st['baseline'] = 0.0;
    }
    // Ein Anstieg zählt nur als "es regnet gerade", wenn der vorige Wert höchstens 30 Minuten alt ist
    // (nach einer langen Pause ist der aufgelaufene Anstieg keine Aussage über jetzt)
    if ($total > $st['last_total'] + 0.0001 && $now - $st['last_ts'] <= 1800) $st['last_increase_ts'] = $now;
    $st['last_total'] = $total;
    $st['last_ts']    = $now;
    return $st;
}

/**
 * Liest die Zustandsdatei (nur lesend). Nur "baseline" ist Pflicht, alles andere wird ergänzt.
 * Rückgabe null, wenn die Datei fehlt, nicht lesbar ist oder keine Zahl "baseline" enthält.
 * $why bekommt dann einen kurzen Grund (ohne Pfade), der im Dashboard angezeigt wird.
 */
function rain_state_read(string $file, string $today, ?string &$why = null): ?array
{
    $why = null;
    $dir = dirname($file);
    if (!is_dir($dir))                       { $why = 'Verzeichnis der Zustandsdatei nicht gefunden'; return null; }
    if (!is_executable($dir))                { $why = 'Verzeichnis der Zustandsdatei nicht lesbar (Rechte für den Webserver)'; return null; }
    if (!file_exists($file))                 { $why = 'Zustandsdatei nicht gefunden (wird von wetter_db.sh angelegt)'; return null; }
    if (!is_readable($file))                 { $why = 'Zustandsdatei nicht lesbar (Rechte für den Webserver)'; return null; }
    $raw = @file_get_contents($file, false, null, 0, 65536);
    $d   = $raw === false ? null : json_decode($raw, true, 8);
    if (!is_array($d) || !isset($d['baseline']) || !is_numeric($d['baseline'])) {
        $why = 'Zustandsdatei ungültig (Feld "baseline" fehlt)';
        return null;
    }
    $baseline = (float)$d['baseline'];
    return [
        'date'             => (is_string($d['date'] ?? null) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $d['date'])) ? $d['date'] : $today,
        'baseline'         => $baseline,
        'carry'            => is_numeric($d['carry'] ?? null) ? (float)$d['carry'] : 0.0,
        'last_total'       => is_numeric($d['last_total'] ?? null) ? (float)$d['last_total'] : $baseline,
        'last_ts'          => is_numeric($d['last_ts'] ?? null) ? (int)$d['last_ts'] : 0,
        'last_increase_ts' => is_numeric($d['last_increase_ts'] ?? null) ? (int)$d['last_increase_ts'] : null,
    ];
}

/** Meldet einen Fehler höchstens einmal pro Stunde ins Log (sonst würde jeder Abruf das Log füllen). */
function log_throttled(string $key, string $message, int $seconds = 3600): void
{
    $marker = sys_get_temp_dir() . '/wetter-dashboard-log-' . md5($key);
    if (is_file($marker) && time() - (int)@filemtime($marker) < $seconds) return;
    @touch($marker);
    error_log('[wetter-dashboard] ' . $message);
}

/**
 * Tagesmenge und "es regnet" aus dem aktuellen Zählerstand und der Zustandsdatei (nur lesend).
 * Rückgabe: ['today' => Tagesmenge in mm oder null, 'rising' => Zähler kürzlich gestiegen,
 *            'note' => Grund, warum keine Menge angezeigt werden kann (sonst null)]
 */
function rain_daily(array $cfg, ?float $total): array
{
    if ($total === null) {
        return ['today' => null, 'rising' => false, 'note' => 'kein Zählerstand vom Regensensor (OBJ-ID 95 nicht gefunden)'];
    }

    $rc   = $cfg['rain'];
    $file = rtrim((string)$rc['state_dir'], '/\\') . '/' . $rc['state_file'];
    $now  = time();

    $old = rain_state_read($file, date('Y-m-d', $now), $why);
    if ($old === null) {
        log_throttled('rain-state-read', 'Regen-Zustandsdatei: ' . $why . ' – ' . $file);
        return ['today' => null, 'rising' => false, 'note' => $why];
    }

    $new    = rain_state_step($old, $total, $now, (int)$rc['midnight_gap_minutes'] * 60);   // nur im Speicher
    $today  = round(max(0.0, $new['carry'] + max(0.0, $total - $new['baseline'])), 2);
    $rising = $new['last_increase_ts'] !== null && $now - $new['last_increase_ts'] <= (int)$rc['rising_minutes'] * 60;
    return ['today' => $today, 'rising' => $rising, 'note' => null];
}

/**
 * Baut die JSON-Antwort für den Browser:
 *   values   die Messwerte je Kachel (null = nicht vorhanden)
 *   derived  Namen der Werte, die berechnet statt gemessen wurden
 *   devices  Geräteinfos (nur Signal, Batterie, Fehler, Zeitstempel – keine Adressen)
 *   meta     Zeitstempel, Alter der Daten, Anzahl geladener Komponenten
 *   indoor   Werte des Innensensors (siehe read_indoor)
 */
function build_payload(array $cfg): array
{
    [$components, $total, $pages, $warn] = load_components($cfg);

    // 4a. Komponenten in Sensoren und Geräte aufteilen
    $sensors = []; $devices = [];
    foreach ($components as $c) {
        $key = (string)($c['key'] ?? '');
        $st  = is_array($c['status'] ?? null) ? $c['status'] : [];
        $co  = is_array($c['config'] ?? null) ? $c['config'] : [];
        if (str_starts_with($key, 'bthomesensor:')) {
            $sensors[] = [
                'id'    => (int)($co['id'] ?? 0),
                'name'  => (string)($co['name'] ?? ''),
                'obj'   => (int)($co['obj_id'] ?? -1),
                'idx'   => (int)($co['idx'] ?? 0),
                'value' => $st['value'] ?? null,
                'ts'    => $st['last_updated_ts'] ?? null,
            ];
        } elseif (str_starts_with($key, 'bthomedevice:')) {
            // Bewusst ohne MAC-Adresse, Firmware usw. – der Browser braucht sie nicht
            $devices[] = [
                'id'      => (int)($co['id'] ?? 0),
                'rssi'    => $st['rssi'] ?? null,
                'battery' => $st['battery'] ?? null,
                'errors'  => array_map('strval', array_slice((array)($st['errors'] ?? []), 0, 10)),
                'ts'      => $st['last_updated_ts'] ?? null,
            ];
        }
    }

    // 4b. Sensoren anhand der Regeln den Kacheln zuordnen
    $v = [];
    foreach ($cfg['map'] as $name => $rules) {
        $v[$name] = null;
        foreach ($rules as $rule) {
            foreach ($sensors as $s) {
                if (sensor_matches($s, $rule)) { $v[$name] = $s['value']; break 2; }
            }
        }
    }
    foreach ($v as $k => $val) {                   // nur Zahlen/Wahrheitswerte durchlassen
        if (is_numeric($val) && !is_bool($val)) $v[$k] = round((float)$val, 3);
        elseif (!is_bool($val)) $v[$k] = null;
    }
    if ($v['battery'] === null && $devices) $v['battery'] = $devices[0]['battery'];

    // Regen: Zähler -> Tagesmenge seit 0 Uhr (Zustandsdatei, nur lesend); "es regnet" = Zähler kürzlich gestiegen oder Regen-Sensor "an"
    $rain = rain_daily($cfg, is_numeric($v['rain_total']) ? (float)$v['rain_total'] : null);
    $v['rain_today']  = $rain['today'];
    $v['rain_rising'] = $rain['rising'] || $v['rain_active'] === true || (is_numeric($v['rain_active']) && $v['rain_active'] > 0);

    // 4c. Fehlende Werte berechnen, falls möglich
    $derived = [];
    if ($v['dew_point'] === null && ($d = dew_point($v['temp'], $v['humidity'])) !== null) {
        $v['dew_point'] = round($d, 1); $derived[] = 'dew_point';
    }
    if ($v['feels_like'] === null && ($d = feels_like($v['temp'], $v['humidity'], $v['wind_avg'])) !== null) {
        $v['feels_like'] = round($d, 1); $derived[] = 'feels_like';
    }
    if ($cfg['lux_per_wm2'] > 0) {
        // Die Kachel "Sonnenlicht" kann zwischen W/m² und lux umschalten: fehlt eine Größe, aus der anderen berechnen
        if ($v['sunlight'] === null && $v['lux'] !== null) {
            $v['sunlight'] = round($v['lux'] / $cfg['lux_per_wm2'], 2); $derived[] = 'sunlight';
        } elseif ($v['lux'] === null && $v['sunlight'] !== null) {
            $v['lux'] = round($v['sunlight'] * $cfg['lux_per_wm2']); $derived[] = 'lux';
        }
    }

    // 4d. Zeitstempel: bevorzugt last_updated_ts des konfigurierten Geräts
    $devTs = null;
    foreach ($devices as $dv) { if ($dv['id'] === (int)$cfg['device_id']) $devTs = $dv['ts']; }
    $stamps = array_filter(array_merge(array_column($sensors, 'ts'), array_column($devices, 'ts')), 'is_numeric');
    $latest = $devTs ?: ($stamps ? max($stamps) : null);

    return [
        'ok'      => true,
        'values'  => $v,
        'derived' => $derived,
        'devices' => $devices,
        'indoor'  => read_indoor($cfg),
        'meta'    => [
            'server_time' => time(),
            'latest_ts'   => $latest,
            'device_ts'   => $devTs,
            'pages'       => $pages,
            'warning'     => $warn,
            'age'         => $latest ? max(0, time() - (int)$latest) : null,
            'loaded'      => count($components),
            'total'       => $total,
            'sensors'     => count($sensors),
            'rain_note'   => $rain['note'],                       // Grund, falls die Regenmenge fehlt
        ],
    ];
}

/* =====================================================================
 *  5. ZWISCHENSPEICHER
 *  Jeder Abruf von ?api=1 würde sonst die Sensoren abfragen. Mit vielen offenen Tabs oder
 *  absichtlich vielen Anfragen wäre das eine Überlastung des Sensors (und ein Weg, Dritte
 *  über diesen Server zu belasten). Deshalb wird das Ergebnis kurz zwischengespeichert; ein
 *  Sperrdatei-Mechanismus sorgt dafür, dass gleichzeitige Anfragen nur einen Abruf auslösen.
 * ===================================================================== */

/** Baut die Antwort; Fehler werden zu einer Antwort mit ok=false (ohne interne Details). */
function build_response(array $cfg): array
{
    try {
        return build_payload($cfg);
    } catch (RuntimeException $e) {
        $msg = $e->getMessage();
    } catch (Throwable $e) {
        error_log('[wetter-dashboard] ' . get_class($e) . ': ' . $e->getMessage());
        $msg = 'Interner Fehler';
    }
    // Auch wenn der Außensensor fehlt, die Innenwerte trotzdem mitschicken
    return ['ok' => false, 'error' => $msg, 'indoor' => read_indoor($cfg), 'meta' => ['server_time' => time()]];
}

/**
 * Generischer Zwischenspeicher: liefert die gespeicherte Antwort zu $name (wenn jünger als $ttl
 * Sekunden) oder ruft $build auf und speichert das Ergebnis.
 */
function cache_fetch(string $name, int $ttl, callable $build): array
{
    if ($ttl <= 0) return $build();

    $base = sys_get_temp_dir() . '/wetter-dashboard-' . md5(__FILE__ . '|' . $name);
    $read = static function () use ($base, $ttl): ?array {
        $raw = @file_get_contents($base . '.json');
        $d   = $raw === false ? null : json_decode($raw, true, 32);
        return (is_array($d) && isset($d['t'], $d['p']) && time() - (int)$d['t'] < $ttl) ? $d['p'] : null;
    };

    if (($p = $read()) !== null) return $p;

    $old  = umask(0077);                                     // Dateien nur für den Webserver-Benutzer lesbar
    $lock = @fopen($base . '.lock', 'c');
    umask($old);
    if ($lock && flock($lock, LOCK_EX)) {
        try {
            if (($p = $read()) !== null) return $p;           // jemand anderes war schneller
            $p   = $build();
            $tmp = $base . '.' . bin2hex(random_bytes(4)) . '.tmp';
            $old = umask(0077);
            $ok  = @file_put_contents($tmp, json_encode(['t' => time(), 'p' => $p], JSON_INVALID_UTF8_SUBSTITUTE));
            umask($old);
            if ($ok !== false) @rename($tmp, $base . '.json');   // atomar austauschen
            return $p;
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }
    return $build();                                          // Zwischenspeicher nicht nutzbar: direkt abrufen
}

/** Aktuelle Messwerte (Sensoren) aus dem Zwischenspeicher oder neu. */
function cached_response(array $cfg): array
{
    return cache_fetch('live|' . $cfg['source_url'] . '|' . $cfg['indoor_file'],
                       (int)$cfg['cache_seconds'], static fn() => build_response($cfg));
}

/** Aktualisiert die zeitabhängigen Felder einer (evtl. zwischengespeicherten) Antwort. */
function refresh_ages(array $p): array
{
    $now = time();
    $p['meta']['server_time'] = $now;
    if (!empty($p['meta']['latest_ts'])) $p['meta']['age'] = max(0, $now - (int)$p['meta']['latest_ts']);
    if (!empty($p['indoor']['ts']))      $p['indoor']['age'] = max(0, $now - (int)$p['indoor']['ts']);
    return $p;
}

/* =====================================================================
 *  6. DIAGRAMMDATEN (PostgreSQL)
 *  Die Tabellen werden von wetter_db.sh befüllt. Hier wird nur gelesen:
 *    "day"   (Täglich)      letzte N Stunden (daily_hours) aus outdoor_weather / indoor_weather
 *    "week"  (Wöchentlich)  letzte N Tage (weekly_days)    aus outdoor_weather / indoor_weather
 *    "month" (Monatlich)    letzte N Tage (monthly_days)   aus outdoor_weather_daily / indoor_weather_daily
 *                           (Regen steht nicht in der Tageswerte-Tabelle und wird deshalb je Tag
 *                            als Maximum von outdoor_weather.rain berechnet. wetter_db.sh speichert dort die
 *                            Tagesmenge seit 0 Uhr, das Maximum je Tag ist also die Menge des ganzen Tages.)
 *  "day" und "week" liefern Messreihen (viele Zeitpunkte), "month" liefert einen Platz je Tag.
 *  Die Antwort ist spaltenweise aufgebaut: {"t": [Zeitpunkte], "cols": {"temp": [Werte], …}}.
 *  Zeitpunkte sind lokale Uhrzeiten ohne Zeitzonenangabe, genau so, wie sie gespeichert wurden.
 * ===================================================================== */

/** Setzt Tabellen-/Spaltennamen in Anführungszeichen (Namen sind vorher geprüft, siehe load_config). */
function qident(string $name): string
{
    return implode('.', array_map(static fn($p) => '"' . $p . '"', explode('.', $name)));
}

/** Öffnet die Datenbankverbindung: nur lesend, mit Zeitlimit. Wirft eine Exception ohne Details. */
function db_connect(array $db): PDO
{
    if (!extension_loaded('pdo_pgsql')) throw fail('Datenbank-Treiber fehlt', 'PHP-Erweiterung pdo_pgsql ist nicht installiert');
    $dsn = sprintf('pgsql:host=%s;port=%d;dbname=%s;sslmode=%s;connect_timeout=%d',
                   $db['host'], (int)$db['port'], $db['name'], $db['sslmode'], (int)$db['connect_timeout']);
    try {
        $pdo = new PDO($dsn, (string)$db['user'], (string)$db['password'], [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_EMULATE_PREPARES   => false,               // echte vorbereitete Abfragen
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        ]);
        $pdo->exec('SET statement_timeout = ' . (int)$db['statement_timeout_ms']);
        $pdo->exec('SET default_transaction_read_only = on');    // diese Sitzung kann nichts verändern
    } catch (PDOException $e) {
        throw fail('Datenbank nicht erreichbar', $e->getMessage());
    }
    return $pdo;
}

/** Führt eine Abfrage mit Parametern aus. Fehler werden zu einer Meldung ohne Datenbankdetails. */
function db_query(PDO $pdo, string $sql, array $params = []): array
{
    try {
        $st = $pdo->prepare($sql);
        $st->execute($params);
        return $st->fetchAll();
    } catch (PDOException $e) {
        throw fail('Datenbankabfrage fehlgeschlagen', $e->getMessage());
    }
}

/** Zahl aus der Datenbank (Text) in float umwandeln; NULL bleibt NULL. */
function to_num($v): ?float
{
    return ($v === null || !is_numeric($v)) ? null : round((float)$v, 3);
}

/** Dünnt eine Zeitreihe aus, wenn sie mehr als $max Punkte hat (jeder n-te Punkt, letzter bleibt). */
function thin_series(array $s, int $max): array
{
    $n = count($s['t']);
    if ($n <= $max) return $s;
    $step = (int)ceil($n / $max);
    $keep = [];
    for ($i = 0; $i < $n; $i += $step) $keep[] = $i;
    if (end($keep) !== $n - 1) $keep[] = $n - 1;
    $out = ['t' => [], 'cols' => array_fill_keys(array_keys($s['cols']), [])];
    foreach ($keep as $i) {
        $out['t'][] = $s['t'][$i];
        foreach ($s['cols'] as $k => $vals) $out['cols'][$k][] = $vals[$i];
    }
    return $out;
}

/** Messreihe ("Täglich" und "Wöchentlich"): alle Zeilen seit $since. $cols = Spalten der Tabelle. */
function db_series_day(PDO $pdo, string $table, array $cols, string $since, int $maxPoints): array
{
    $sel  = implode(', ', array_map('qident', $cols));
    // Bei sehr vielen Zeilen bleiben die NEUESTEN erhalten (Unterabfrage absteigend, außen wieder aufsteigend)
    $rows = db_query($pdo,
        'SELECT * FROM (SELECT zeitpunkt, to_char(zeitpunkt, \'YYYY-MM-DD"T"HH24:MI:SS\') AS t, ' . $sel .
        ' FROM ' . qident($table) . ' WHERE zeitpunkt >= :since ORDER BY zeitpunkt DESC LIMIT 50000) AS s ORDER BY zeitpunkt',
        ['since' => $since]);

    $s = ['t' => [], 'cols' => array_fill_keys($cols, [])];
    foreach ($rows as $r) {
        $s['t'][] = $r['t'];
        foreach ($cols as $c) $s['cols'][$c][] = to_num($r[$c] ?? null);
    }
    return thin_series($s, $maxPoints);
}

/**
 * "Monatlich": Tageswerte der letzten Tage. $map = [Name im Ergebnis => Spalte der Tabelle].
 * Das Ergebnis hat für JEDEN Tag in $dates einen Platz (fehlende Tage = NULL), so bleiben
 * Lücken im Diagramm sichtbar.
 */
function db_series_daily(PDO $pdo, string $table, array $map, string $from, array $dates, array $extra = []): array
{
    $sel = [];
    foreach ($map as $alias => $col) $sel[] = qident($col) . ' AS ' . qident($alias);
    $rows = db_query($pdo,
        'SELECT to_char(tag, \'YYYY-MM-DD\') AS t, ' . implode(', ', $sel) . ' FROM ' . qident($table) .
        ' WHERE tag >= :from ORDER BY tag', ['from' => $from]);

    $by = [];
    foreach ($rows as $r) $by[$r['t']] = $r;

    $cols = [];
    foreach (array_keys($map) as $alias) {
        $cols[$alias] = array_map(static fn($d) => to_num($by[$d][$alias] ?? null), $dates);
    }
    foreach ($extra as $alias => $byDate) {                          // zusätzlich berechnete Spalten
        $cols[$alias] = array_map(static fn($d) => to_num($byDate[$d] ?? null), $dates);
    }
    return ['t' => $dates, 'cols' => $cols];
}

/** Führt $fn aus; bei einem Fehler kommt statt der Daten nur eine allgemeine Meldung zurück. */
function guarded(callable $fn): array
{
    try {
        return $fn();
    } catch (RuntimeException $e) {
        return ['error' => $e->getMessage()];
    } catch (Throwable $e) {
        error_log('[wetter-dashboard] ' . get_class($e) . ': ' . $e->getMessage());
        return ['error' => 'Interner Fehler'];
    }
}

/** Baut die Diagrammdaten für "day", "week" (Messreihen) oder "month" (Tageswerte). */
function build_charts_payload(array $cfg, string $range): array
{
    $db  = $cfg['db'];
    $ch  = $cfg['charts'];
    $now = new DateTimeImmutable('now');
    $pdo = db_connect($db);

    $out = ['ok' => true, 'range' => $range, 'generated' => $now->format('Y-m-d\TH:i:s')];

    if ($range === 'day' || $range === 'week') {
        // Messreihen aus den Rohdaten-Tabellen: "day" = letzte Stunden, "week" = letzte Tage
        $hours = $range === 'day' ? (int)$ch['daily_hours'] : (int)$ch['weekly_days'] * 24;
        $since = $now->modify('-' . $hours . ' hours');
        $out['from'] = $since->format('Y-m-d\TH:i:s');
        $out['to']   = $now->format('Y-m-d\TH:i:s');
        $sinceSql    = $since->format('Y-m-d H:i:s');
        $max         = (int)$ch['max_points'];

        $out['outdoor'] = guarded(static fn() => db_series_day($pdo, $db['tbl_outdoor'],
            ['temp', 'humidity', 'pressure', 'rain', 'uvindex', 'windmax', 'wind', 'luminance'], $sinceSql, $max));
        $out['indoor']  = guarded(static fn() => db_series_day($pdo, $db['tbl_indoor'],
            ['temp', 'hum', 'battery'], $sinceSql, $max));
        return $out;
    }

    // Monatlich: Tageswerte der letzten Tage (ältester zuerst, letzter = heute)
    $days  = (int)$ch['monthly_days'];
    $dates = [];
    for ($i = $days - 1; $i >= 0; $i--) $dates[] = $now->modify("-$i days")->format('Y-m-d');
    $from = $dates[0];
    $out['from'] = $from;
    $out['to']   = $dates[$days - 1];

    $out['outdoor'] = guarded(static function () use ($pdo, $db, $dates, $from) {
        // Regen gibt es nicht in der Tageswerte-Tabelle: je Tag das Maximum aus outdoor_weather
        $rain = [];
        try {
            $rows = db_query($pdo, 'SELECT to_char(tag, \'YYYY-MM-DD\') AS t, MAX(rain) AS v FROM ' . qident($db['tbl_outdoor']) .
                                   ' WHERE tag >= :from GROUP BY tag', ['from' => $from]);
            foreach ($rows as $r) $rain[$r['t']] = $r['v'];
        } catch (RuntimeException $e) { /* Regen bleibt leer, der Rest wird trotzdem angezeigt */ }

        return db_series_daily($pdo, $db['tbl_outdoor_daily'], [
            'temp_min' => 'temp_min', 'temp_max' => 'temp_max', 'temp_avg' => 'temp_avg',
            'hum_min'  => 'hum_min',  'hum_max'  => 'hum_max',  'hum_avg'  => 'hum_avg',
            'uv_min'   => 'uv_min',   'uv_max'   => 'uv_max',   'uv_avg'   => 'uv_avg',
            'sun_max'  => 'sun_max',  'sun_avg'  => 'sun_avg',
            'pressure_min' => 'pressure_min', 'pressure_max' => 'pressure_max', 'pressure_avg' => 'pressure_avg',
            'windmax'  => 'windmax',  'wind'     => 'wind',     'wind_avg' => 'wind_avg',
            'battery'  => 'battery',
        ], $from, $dates, ['rain_max' => $rain]);
    });
    $out['indoor'] = guarded(static fn() => db_series_daily($pdo, $db['tbl_indoor_daily'], [
        'temp_min' => 'temp_min', 'temp_max' => 'temp_max', 'temp_avg' => 'temp_avg',
        'hum_min'  => 'hum_min',  'hum_max'  => 'hum_max',  'hum_avg'  => 'hum_avg',
        'battery'  => 'battery',
    ], $from, $dates));
    return $out;
}

/** Wie build_response: Fehler werden zu einer Antwort mit ok=false (ohne interne Details). */
function build_charts_response(array $cfg, string $range): array
{
    try {
        return build_charts_payload($cfg, $range);
    } catch (RuntimeException $e) {
        $msg = $e->getMessage();
    } catch (Throwable $e) {
        error_log('[wetter-dashboard] ' . get_class($e) . ': ' . $e->getMessage());
        $msg = 'Interner Fehler';
    }
    return ['ok' => false, 'range' => $range, 'error' => $msg];
}

/* =====================================================================
 *  7. XHR-ENDPUNKTE  (wetter.php?api=1  und  wetter.php?api=charts&range=day|week|month)
 * ===================================================================== */
require_access($CONFIG);                      // gilt für Seiten und Datenabrufe

$api = $_GET['api'] ?? null;                  // null = keine Datenabfrage
$api = $api === null ? null : (is_string($api) ? $api : '1');
send_security_headers($api !== null);

if (!in_array($_SERVER['REQUEST_METHOD'] ?? 'GET', ['GET', 'HEAD'], true)) {
    deny(405, 'Methode nicht erlaubt.', ['Allow: GET, HEAD']);    // nur lesen, nichts ändern
}

if ($api !== null) {
    header('Content-Type: application/json; charset=utf-8');
    if ($api === 'charts') {
        // Diagrammdaten aus PostgreSQL. range wird auf die erlaubten Werte begrenzt.
        $range = $_GET['range'] ?? 'day';
        $range = (is_string($range) && in_array($range, ['day', 'week', 'month'], true)) ? $range : 'day';
        $out = cache_fetch('charts|' . $range . '|' . $CONFIG['db']['host'] . '|' . $CONFIG['db']['name'],
                           (int)$CONFIG['charts']['cache_seconds'],
                           static fn() => build_charts_response($CONFIG, $range));
    } else {
        $out = refresh_ages(cached_response($CONFIG));       // aktuelle Messwerte
    }
    if (empty($out['ok'])) http_response_code(502);
    echo json_encode($out, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_AMP
                         | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR);
    exit;
}

/* =====================================================================
 *  8. SEITENAUSGABE
 * ===================================================================== */

/**
 * Liefert den Dateinamen mit Versionsangabe, z. B. "wetter.js?v=3fa91c0b2d".
 * Die Version ist ein Hash des Dateiinhalts: Ändert sich die Datei, ändert sich die URL,
 * und der Browser lädt sie neu, statt die alte Kopie aus dem Cache zu verwenden.
 */
function asset(string $file): string
{
    $path = __DIR__ . '/' . $file;
    $ver  = is_file($path) ? substr((string)md5_file($path), 0, 10) : (string)time();
    return $file . '?v=' . $ver;
}

// Symbole der Statusleiste (SVG-Inhalt, Linienstil kommt aus wetter.css)
const ICON_CHARTS = '<path d="M4 4v16h16"/><path d="M7.5 15.5 11 11l3 3 5-7"/>';
const ICON_BACK   = '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/>'
                  . '<rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>';
const ICON_HOME   = '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/><path d="M9.2 14.6a4.1 4.1 0 0 1 5.6 0"/>'
                  . '<path d="M10.7 16.5a1.9 1.9 0 0 1 2.6 0"/><circle cx="12" cy="18.2" r=".6"/>';

/**
 * Gibt einen Symbol-Link für die Statusleiste aus. Externe Links (Smart Home) öffnen in einem neuen Tab;
 * noopener/noreferrer: die geöffnete Seite bekommt weder Zugriff auf dieses Fenster noch die Herkunft.
 */
function render_bar_link(string $href, string $title, string $iconSvg, bool $external = false): void
{
    echo '  <a class="home" href="', h($href), '"', $external ? ' rel="noopener noreferrer"' : '',
         ' title="', h($title), '" aria-label="', h($title), '"><svg viewBox="0 0 24 24" aria-hidden="true">', $iconSvg, "</svg></a>\n";
}

/**
 * Seite mit den Diagrammen (wetter.php?ansicht=charts). Der Inhalt wird von wetter_charts.js
 * aufgebaut; die Daten kommen per XHR von wetter.php?api=charts. Die Bibliothek Chart.js liegt
 * lokal in lib/ – es wird nichts von fremden Servern geladen und nichts an Dritte gesendet.
 */
function render_charts_page(array $cfg, string $theme, string $homeUrl): void
{
    $self = basename(__FILE__);
    $cjs  = [
        'api'        => '?api=charts',
        'refresh'    => (int)$cfg['charts']['refresh_seconds'],
        'dailyHours' => (int)$cfg['charts']['daily_hours'],
        'weeklyDays' => (int)$cfg['charts']['weekly_days'],
        'monthlyDays' => (int)$cfg['charts']['monthly_days'],
    ];
    ?><!DOCTYPE html>
<html lang="de"<?= $theme ? ' data-theme="' . $theme . '"' : '' ?>>
<head>
<meta charset="utf-8">
<title><?= h($cfg['title']) ?> – Verlauf</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<link rel="stylesheet" href="<?= h(asset('wetter.css')) ?>">
<!-- Einstellungen als reine Daten (kein Inline-Skript nötig, strenge Content-Security-Policy) -->
<script type="application/json" id="dash-config"><?= json_encode($cjs, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT) ?></script>
</head>
<body class="charts-page">
<main class="charts-app">

  <header class="charts-head">
    <h1><?= h($cfg['title']) ?> – Verlauf</h1>
    <!-- Umschalter Zeitraum: Täglich (Messreihe), Wöchentlich (Messreihe, mehrere Tage), Monatlich (Tageswerte) -->
    <div class="seg-switch" role="group" aria-label="Zeitraum">
      <button type="button" data-range="day" aria-pressed="true">Täglich</button>
      <button type="button" data-range="week" aria-pressed="false">Wöchentlich</button>
      <button type="button" data-range="month" aria-pressed="false">Monatlich</button>
    </div>
    <span id="charts-info" class="charts-info" role="status">Lade Daten …</span>
  </header>

  <noscript><p class="charts-info">Die Diagramme benötigen JavaScript.</p></noscript>

  <!-- Abschnitte und Diagramme baut wetter_charts.js hier hinein -->
  <div id="charts-root"></div>

</main>

<!-- ============ Statusleiste ============ -->
<footer class="bar" id="bar">
<?php
    render_bar_link($self, 'Zurück zum Dashboard', ICON_BACK);
    if ($homeUrl !== '') render_bar_link($homeUrl, 'Smart Home öffnen', ICON_HOME, true);
?>
  <button type="button" id="theme" class="btn" aria-label="Design wechseln">Hell / Dunkel</button>
</footer>

<script src="<?= h(asset('lib/chart.umd.js')) ?>"></script>
<script src="<?= h(asset('wetter_charts.js')) ?>"></script>
</body>
</html>
<?php
}


// Die HTML-Seite selbst immer neu prüfen lassen, damit sie die aktuelle Version der Dateien nennt
header('Cache-Control: no-cache, must-revalidate');

// Startdesign: leer = "auto" (CSS folgt dem System)
$theme = in_array($CONFIG['default_theme'], ['dark', 'light'], true) ? $CONFIG['default_theme'] : '';

// Link zum Smart Home: nur http(s)-Adressen oder Pfade ab "/" zulassen.
// Nicht erlaubt: javascript:-Links, "//host" (Adresse ohne Protokoll), Backslashes, Steuerzeichen.
$homeUrl = trim((string)$CONFIG['home_url']);
$homeOk  = $homeUrl !== ''
        && !preg_match('~[\x00-\x20\x7f\\\\]~', $homeUrl)
        && (preg_match('~^https?://[^/]~i', $homeUrl) || preg_match('~^/(?!/)~', $homeUrl));
if (!$homeOk) $homeUrl = '';

// Diagramm-Seite (wetter.php?ansicht=charts) statt Dashboard
if (($_GET['ansicht'] ?? '') === 'charts') {
    render_charts_page($CONFIG, $theme, $homeUrl);
    exit;
}

// Einstellungen für wetter.js (als JSON-Block, nicht als ausführbarer Code)
$js = [
    'refresh'    => max(2, (int)$CONFIG['refresh_seconds']),
    'api'        => '?api=1',
    'staleAfter' => (int)$CONFIG['stale_after'],
    'deviceId'   => (int)$CONFIG['device_id'],
    'scene'      => [                                   // Wetterszene (siehe config_wetter.php, Abschnitt 'scene')
        'humidityLimit' => $CONFIG['scene']['humidity_limit'],
        'latitude'      => $CONFIG['scene']['latitude'],
        'longitude'     => $CONFIG['scene']['longitude'],
        'clearIndex'    => $CONFIG['scene']['clear_index'],
        'denseIndex'    => $CONFIG['scene']['dense_index'],
    ],
];
?><!DOCTYPE html>
<html lang="de"<?= $theme ? ' data-theme="' . $theme . '"' : '' ?>>
<head>
<meta charset="utf-8">
<title><?= h($CONFIG['title']) ?></title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<link rel="stylesheet" href="<?= h(asset('wetter.css')) ?>">
<!-- Einstellungen als reine Daten: dadurch ist kein Inline-Skript nötig (strenge Content-Security-Policy) -->
<script type="application/json" id="dash-config"><?= json_encode($js, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT) ?></script>
</head>
<body>
<main class="app">

<!--
  Aufbau der Kacheln
  - .hd    Überschrift (l = links, m = mittig, r = rechts)
  - .num   Zahl in 7-Segment-Optik; Position/Höhe über --l/--r/--t/--b/--h
           data-num   Name des Werts aus dem JSON ("values")
           data-dec   Nachkommastellen          data-small  Nachkommastelle kleiner (1)
           data-unit  Einheit über der Nachkommastelle
           data-ph    Platzhalter, solange kein Wert vorliegt
           data-wind  Wert in m/s, wird bei Bedarf in km/h umgerechnet
           data-num="sun"  Sonnenlicht: W/m² oder lux (Umschalter per Klick)
           data-num="rain" Regen: Tagesmenge seit 0 Uhr (rain_today), sonst Rate/Zähler
           data-dec-in Nachkommastellen in der Innenansicht (falls abweichend)
  - .unit  Einheit als Text neben der Zahl
  - [data-scope]  Text "AUSSEN"; wechselt per Klick auf die Kachel "Verbindung" zu "INNEN"
-->
<div class="stage" id="stage">

  <!-- ============ Zeile 1: Temperatur | Windrichtung | Böen ============ -->
  <div class="row r1">
    <section class="p p-temp">
      <span class="hd l">TEMPERATUR <span data-scope>AUSSEN</span></span>
      <div class="num c-warm" data-num="temp" data-dec="1" data-small="1" data-unit="°C" data-ph="--.-" style="--r:7%;--t:27%;--h:68%"></div>
    </section>

    <!-- Kompass: SVG-Rahmen hier, Pfeil und Randpunkte setzt wetter.js -->
    <section class="p p-wind">
      <span class="hd m">WINDRICHTUNG</span>
      <svg class="compass" viewBox="0 0 670 390" aria-label="Windrichtung">
        <ellipse cx="335" cy="200" rx="305" ry="165" class="ring"/>
        <ellipse cx="335" cy="200" rx="272" ry="136" class="disc"/>
        <g id="ticks"></g>
        <g class="cl">
          <text x="335" y="36" class="cardinal">N</text>
          <text x="335" y="364" class="cardinal">S</text>
          <text x="32" y="200" class="cardinal">W</text>
          <text x="638" y="200" class="cardinal">O</text>
          <text x="82" y="78" class="sub">NW</text>
          <text x="588" y="78" class="sub">NO</text>
          <text x="82" y="338" class="sub">SW</text>
          <text x="588" y="338" class="sub">SO</text>
        </g>
        <g id="arrow" transform="translate(335 40)"><path d="M0 -26 L19 16 L0 5 L-19 16 Z" class="arrow"/></g>
      </svg>
      <div class="num c-teal" data-num="wind_dir" data-dec="0" data-ph="---" data-suffix="°" style="--l:50%;--t:45%;--h:25%;transform:translateX(-50%)"></div>
    </section>

    <!-- Böen: Klick schaltet m/s <-> km/h (gemeinsam mit "Windgeschwindigkeit") -->
    <section class="p p-gust wind-toggle" role="button" tabindex="0" title="Klicken: Anzeige zwischen m/s und km/h wechseln">
      <span class="hd r">BÖEN</span>
      <svg class="ico" viewBox="0 0 120 120"><use href="#i-wind"/></svg>
      <div class="num c-warm" data-num="wind_gust" data-wind="1" data-dec="1" data-small="1" data-ph="-.-" style="--r:7%;--t:27%;--h:68%"></div>
    </section>
  </div>

  <!-- ============ Zeile 2: Luftfeuchte | Taupunkt + Gefühlt | Windgeschwindigkeit ============ -->
  <div class="row r2">
    <section class="p p-hum">
      <span class="hd l">LUFTFEUCHTE <span data-scope>AUSSEN</span></span>
      <div class="num c-white" data-num="humidity" data-dec="0" data-ph="--" style="--r:31%;--t:24%;--h:70%"></div>
      <span class="unit c-white" style="right:14%;top:22%;--s:calc(4.6 * var(--u))">%</span>
    </section>

    <section class="p p-dew split">
      <span class="hd m1">TAUPUNKT</span>
      <span class="hd m2">GEFÜHLT</span>
      <div class="num mid c-white" data-num="dew_point" data-dec="1" data-small="1" data-unit="°C" data-ph="--.-" style="--l:0;--r:50%;--t:30%;--h:52%"></div>
      <div class="num mid c-white" data-num="feels_like" data-dec="1" data-small="1" data-unit="°C" data-ph="--.-" style="--l:50%;--r:0;--t:30%;--h:52%"></div>
    </section>

    <section class="p p-avg wind-toggle" role="button" tabindex="0" title="Klicken: Anzeige zwischen m/s und km/h wechseln">
      <svg class="ico" viewBox="0 0 120 120"><use href="#i-wave"/></svg>
      <span class="hd r">WINDGESCHWINDIGKEIT</span>
      <div class="num c-white" data-num="wind_avg" data-wind="1" data-dec="1" data-small="1" data-ph="-.-" style="--r:7%;--t:24%;--h:70%"></div>
    </section>
  </div>

  <!-- ============ Zeile 3: Regen | Wetterszene | Luftdruck ============ -->
  <div class="row r3">
    <section class="p p-rain">
      <span class="hd l">REGEN HEUTE</span>
      <div class="num c-cyan" id="rain-num" data-num="rain" data-dec="1" data-ph="-.-" style="--r:19%;--t:28%;--h:54%"></div>
      <span class="unit c-cyan" id="rain-unit" style="right:3%;bottom:15.5%;--s:calc(1.9 * var(--u));line-height:.95;text-align:right">mm</span>
    </section>

    <!-- Wetterszene: wird komplett von wetter.js gezeichnet (Tag/Nacht, Regen, Wolken, Schnee) -->
    <section class="p p-scene">
      <svg id="scene" viewBox="0 0 570 270" preserveAspectRatio="xMidYMid slice" aria-label="Wetterszene"></svg>
    </section>

    <section class="p p-press">
      <span class="hd r">LUFTDRUCK</span>
      <div class="num c-cyan" data-num="pressure" data-dec="1" data-ph="----.-" style="--r:15%;--t:28%;--h:54%"></div>
      <span class="unit c-cyan" style="right:2.5%;bottom:15.5%;--s:calc(1.6 * var(--u))">hPa</span>
    </section>
  </div>

  <!-- ============ Zeile 4: Datum + Zeit | UV, Mondphase, Sonnenlicht | Aktualisierung, Batterie, Verbindung ============ -->
  <div class="row r4">
    <div class="col col-dt">
      <section class="p p-date">
        <span class="hd l">DATUM</span>
        <span class="wday c-date" id="wday"></span>
        <div class="num mid c-date" id="date" style="--l:0;--r:0;--t:43%;--h:calc(4.8 * var(--u))"></div>
      </section>
      <section class="p p-time">
        <span class="hd l">ZEIT</span>
        <div class="num mid c-teal" id="time" style="--l:0;--r:0;--t:43%;--h:calc(4.8 * var(--u))"></div>
      </section>
    </div>

    <div class="col col-uv">
      <!-- Mondphase: wird aus dem Kalenderdatum berechnet (wetter.js) -->
      <section class="p p-uv split">
        <span class="hd m1">UV-INDEX</span>
        <span class="hd m2">MONDPHASE</span>
        <div class="num mid c-white" data-num="uv" data-dec="0" data-ph="-" style="--l:0;--r:50%;--t:26%;--h:62%"></div>
        <svg class="moon" id="moon" viewBox="-60 -60 120 120" style="left:63%;top:27%;width:24%"></svg>
      </section>
      <!-- Sonnenlicht: Klick schaltet zwischen W/m² (Sonnenlicht) und lux (Helligkeit) -->
      <section class="p p-sun sun-toggle" role="button" tabindex="0" title="Klicken: zwischen W/m² und lux wechseln">
        <span class="hd m">SONNENLICHT</span>
        <div class="num mid c-white" data-num="sun" data-dec="2" data-ph="-.--" style="--l:0;--r:0;--t:34%;--h:56%"></div>
        <!-- Einheit rechts auf Höhe der Überschrift: kollidiert so nie mit langen Zahlen (z. B. 45200 lux) -->
        <span class="unit c-white" data-sun-unit style="right:calc(1.3 * var(--u));top:calc(1.1 * var(--u));--s:calc(2 * var(--u))">W/m²</span>
      </section>
    </div>

    <div class="col col-in">
      <!-- Statusfelder: Zeitstempel des Geräts, Batterie (% und V), Verbindungszustand -->
      <section class="p p-in">
        <span class="hd r">LETZTE AKTUALISIERUNG</span>
        <div class="num c-mint" id="upd-time" style="--r:calc(1.3 * var(--u));--t:33%;--h:calc(3.4 * var(--u))"></div>
        <span class="note" id="upd-note" style="left:calc(1.3 * var(--u));right:calc(1.3 * var(--u));top:75%;--s:calc(1.7 * var(--u));text-align:right"></span>
      </section>
      <section class="p p-indew">
        <span class="hd r">BATTERIE <span data-scope>AUSSEN</span></span>
        <div class="vrow" style="left:calc(1.3 * var(--u));top:44%;height:calc(3.4 * var(--u))">
          <div class="num c-mint" data-num="battery" data-dec="0" data-ph="--"></div>
          <span class="unit c-mint" style="--s:calc(2.4 * var(--u))">%</span>
        </div>
        <div class="num c-mint" data-num="battery_v" data-dec="3" data-dec-in="2" data-ph="-.---" style="--r:calc(5 * var(--u));--t:44%;--h:calc(3.4 * var(--u))"></div>
        <span class="unit c-mint" style="right:calc(1.3 * var(--u));bottom:10%;--s:calc(2.4 * var(--u))">V</span>
      </section>
      <!-- Diese Kachel ist der Umschalter Außen <-> Innen: Klick (oder Enter/Leertaste) wechselt die
           Anzeige von Temperatur, Luftfeuchte, Batterie und Verbindung. Das Symbol links signalisiert das. -->
      <section class="p p-conn view-toggle" id="view-toggle" role="button" tabindex="0"
               title="Klicken: zwischen Außen- und Innenwerten wechseln">
        <span class="swap" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M4 8h15M15 4l4 4-4 4"/><path d="M20 16H5M9 12l-4 4 4 4"/></svg>
        </span>
        <span class="hd r">VERBINDUNG <span data-scope>AUSSEN</span></span>
        <span class="state c-teal" id="conn-state" style="right:calc(1.3 * var(--u));top:44%;--s:calc(2.2 * var(--u))">VERBINDE …</span>
        <span class="note" id="conn-msg" style="left:calc(1.3 * var(--u));right:calc(1.3 * var(--u));top:76%;--s:calc(1.3 * var(--u));text-align:right;-webkit-line-clamp:1"></span>
      </section>
    </div>
  </div>
</div>

<!-- ============ Statusleiste ============ -->
<footer class="bar" id="bar">
  <span class="dot" id="dot"></span>
  <span id="status">Verbinde …</span>
<?php
    // Links in der Statusleiste: Diagramme (Symbol: Liniendiagramm), dann Smart Home (Symbol: Haus).
    // Die Adresse des Smart-Home-Links steht in config_wetter.php unter 'home_url'.
    render_bar_link(basename(__FILE__) . '?ansicht=charts', 'Diagramme öffnen', ICON_CHARTS);
    if ($homeUrl !== '') render_bar_link($homeUrl, 'Smart Home öffnen', ICON_HOME, true);
?>
  <button type="button" id="theme" class="btn" aria-label="Design wechseln">Hell / Dunkel</button>
</footer>

</main>

<!-- Wiederverwendete SVG-Symbole (Wind-Wolken für Böen und Windgeschwindigkeit) -->
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <defs>
    <symbol id="i-wind" viewBox="0 0 120 120">
      <path class="fillw" d="M30 66a18 18 0 0 1 8-33 24 24 0 0 1 46 2 16 16 0 0 1 4 31z"/>
      <path class="strokew" d="M18 84h46a9 9 0 1 0-9-9M10 101h58a9 9 0 1 1-9 9" fill="none"/>
    </symbol>
    <symbol id="i-wave" viewBox="0 0 120 120">
      <path class="fillw" d="M30 58a18 18 0 0 1 8-33 24 24 0 0 1 46 2 16 16 0 0 1 4 31z"/>
      <path class="strokew" d="M18 82q8-12 16 0t16 0 16 0 16 0 16 0M18 100q8-12 16 0t16 0 16 0 16 0 16 0" fill="none"/>
    </symbol>
  </defs>
</svg>

<script src="<?= h(asset('wetter.js')) ?>"></script>
</body>
</html>
