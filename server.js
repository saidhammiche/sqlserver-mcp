// =====================================================================
//  MRS Produktion – SERVEUR (un seul fichier)
//  Démarrage :  npm run build   (une fois, crée le dossier dist)
//               npm start       → http://localhost:3000
//  Service Windows (PowerShell en administrateur) :
//               node server.js dienst installieren | status | log | neustart | stoppen | starten | entfernen
//  Données créées par l'application : dossier « daten » (comptes, actions, commentaires, sauvegardes, journal)
//
//  Contenu :
//   1. Configuration (.env)
//   2. Connexion SQL Server
//   3. Lecture (SELECT uniquement, transaction toujours annulée)
//   4. Données Produktion + Energie
//   5. Modification de lignes (optionnel, avec mot de passe)
//   6. Assistant IA (Claude)
//   7. Routes API + démarrage
// =====================================================================

import express from "express";
import sql from "mssql";
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import { spawnSync } from "node:child_process";

// ---------------------------------------------------------------------
// 1. Configuration (.env à côté de ce fichier)
// ---------------------------------------------------------------------
const DOSSIER = path.dirname(fileURLToPath(import.meta.url));
// MRS_ENV : autre fichier de configuration (ex. un 2e site : MRS_ENV=.env.werk2) ; les variables déjà définies (Docker) restent prioritaires
const ENV = process.env.MRS_ENV ? path.resolve(DOSSIER, process.env.MRS_ENV) : path.join(DOSSIER, ".env");
if (fs.existsSync(ENV)) process.loadEnvFile(ENV);

// --- Dossier « daten » : tout ce que l'application crée elle-même ---
// (les fichiers d'une version précédente, posés à côté de server.js, y sont déplacés automatiquement)
// DATEN_DIR : dossier de données propre à chaque site (utilisateurs, mesures, compteurs, ISO 50001 …)
const DATEN = process.env.DATEN_DIR ? path.resolve(DOSSIER, process.env.DATEN_DIR) : path.join(DOSSIER, "daten");
try {
  fs.mkdirSync(DATEN, { recursive: true });
  for (const d of ["benutzer.json", "massnahmen.json", "kommentare.json", "einstellungen.json", "benachrichtigungen.json", "aenderungen.log", "logs", "sicherungen"]) {
    const alt = path.join(DOSSIER, d), neu = path.join(DATEN, d);
    if (fs.existsSync(alt) && !fs.existsSync(neu)) fs.renameSync(alt, neu);
  }
} catch (err) { console.error("[Daten] Ordner daten konnte nicht vorbereitet werden:", err.message); }

// --- Journal : tout ce qui s'affiche dans la console va aussi dans daten/logs/server-AAAA-MM.log ---
const LOG_ORDNER = path.join(DATEN, "logs");
try { fs.mkdirSync(LOG_ORDNER, { recursive: true }); } catch { /* lecture seule */ }
const logDatei = () => path.join(LOG_ORDNER, `server-${new Date().toISOString().slice(0, 7)}.log`);
for (const art of ["log", "warn", "error"]) {
  const original = console[art].bind(console);
  console[art] = (...teile) => {
    original(...teile);
    try { fs.appendFileSync(logDatei(), `${new Date().toISOString()} ${art.toUpperCase().padEnd(5)} ${teile.map(x => (typeof x === "string" ? x : x instanceof Error ? x.stack : JSON.stringify(x))).join(" ")}\n`); }
    catch { /* le journal ne doit jamais arrêter le serveur */ }
  };
}
// journaux de plus de 12 mois supprimés au démarrage
try {
  const grenze = new Date(); grenze.setMonth(grenze.getMonth() - 12);
  for (const d of fs.readdirSync(LOG_ORDNER)) {
    const m = d.match(/^server-(\d{4}-\d{2})\.log$/);
    if (m && new Date(`${m[1]}-01`) < grenze) fs.unlinkSync(path.join(LOG_ORDNER, d));
  }
} catch { /* rien à nettoyer */ }
process.on("unhandledRejection", (e) => console.error("[Unbehandelter Fehler]", e?.stack || e?.message || e));
process.on("uncaughtException", (e) => console.error("[Absturz abgefangen]", e?.stack || e?.message || e));
const GESTARTET = new Date();
// erreurs récentes du serveur (pour la page « Systemzustand ») : les 300 dernières, en mémoire
const FEHLERPUFFER = [];
{
  const original = console.error.bind(console);
  console.error = (...teile) => {
    try {
      FEHLERPUFFER.unshift({ zeit: new Date().toISOString(), text: teile.map(x => (x instanceof Error ? x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" ").slice(0, 600) });
      if (FEHLERPUFFER.length > 300) FEHLERPUFFER.length = 300;
    } catch { /* ne jamais bloquer la journalisation */ }
    original(...teile);
  };
}
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(DOSSIER, "package.json"), "utf8")).version; } catch { return "?"; } })();

// --- Calculs (EnPI, prévision, alertes) : lus dans la section « BEGIN RECHNEN … END RECHNEN » de App.jsx ---
const RECHNEN_NAMEN = ["berechne", "energieKennzahlen", "prognoseBerechnen", "warnungenBerechnen", "abschaumWarnungen", "istUeberfaellig",
  "zahl", "dez", "prozent", "MONATE", "ANLAGE_NAME", "datumDE"];
async function rechnenLaden() {
  try {
    const quelle = fs.readFileSync(path.join(DOSSIER, "App.jsx"), "utf8");
    const a = quelle.indexOf("// ===== BEGIN RECHNEN ====="), b = quelle.indexOf("// ===== END RECHNEN =====");
    if (a < 0 || b < a) throw new Error("Abschnitt BEGIN RECHNEN … END RECHNEN in App.jsx nicht gefunden");
    const code = `${quelle.slice(a, b)}\nexport { ${RECHNEN_NAMEN.join(", ")} };`;
    return await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  } catch (err) {
    console.error("[Rechnen] Berechnungen aus App.jsx nicht geladen, E-Mail-Berichte sind ausgeschaltet:", err.message);
    const fehlt = () => { throw new Error("Berechnungen nicht verfügbar (siehe Protokoll beim Start)."); };
    return Object.fromEntries(RECHNEN_NAMEN.map(n => [n, fehlt]));
  }
}
const R = await rechnenLaden();
const { berechne, energieKennzahlen, prognoseBerechnen, warnungenBerechnen, abschaumWarnungen, istUeberfaellig,
        zahl: zahlDE, dez, prozent, MONATE, ANLAGE_NAME, datumDE } = R;

const env = (k, d) => process.env[k] ?? d;
const oui = (v) => ["1", "true", "yes", "ja", "oui"].includes(String(v).toLowerCase());

// ---------------------------------------------------------------------
// Service Windows :  node server.js dienst installieren | status | log | neustart | stoppen | starten | entfernen
// (une tâche planifiée Windows : démarre avec le PC, surveillée toutes les 5 minutes, relancée si arrêtée)
// ---------------------------------------------------------------------
const DIENST_SKRIPT = `$ErrorActionPreference = "Stop"
$Name = "MRS Produktion"

function Admin-Pruefen {
  $ich = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not $ich.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "Bitte PowerShell als Administrator starten (Rechtsklick > Als Administrator ausführen)." -ForegroundColor Red
    exit 1
  }
}
function Port-Lesen {
  $port = 3000
  $envDatei = Join-Path $Ordner ".env"
  if (Test-Path $envDatei) {
    $z = Select-String -Path $envDatei -Pattern '^\\s*WEB_PORT\\s*=\\s*(\\d+)' | Select-Object -First 1
    if ($z) { $port = [int]$z.Matches[0].Groups[1].Value }
  }
  return $port
}
function Status-Zeigen {
  $t = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host "Der Dienst '$Name' ist nicht eingerichtet." -ForegroundColor Yellow; return }
  $info = Get-ScheduledTaskInfo -TaskName $Name
  $port = Port-Lesen
  $antwortet = $false
  try { $antwortet = (Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/auth/status" -TimeoutSec 5).StatusCode -eq 200 } catch { }
  Write-Host ""
  Write-Host "  Dienst        : $Name"
  Write-Host "  Zustand       : $($t.State)" -ForegroundColor $(if ($t.State -eq "Running") { "Green" } else { "Yellow" })
  Write-Host "  Letzter Start : $($info.LastRunTime)"
  Write-Host "  Erreichbar    : $(if ($antwortet) { "ja, http://localhost:$port" } else { "nein (Port $port)" })" -ForegroundColor $(if ($antwortet) { "Green" } else { "Red" })
  Write-Host "  Protokoll     : $(Join-Path $Ordner 'daten\\logs')"
  Write-Host ""
}

switch ($Befehl) {
  "installieren" {
    Admin-Pruefen
    $node = $NodePfad
    if (-not (Test-Path (Join-Path $Ordner "dist\\index.html"))) { throw "Der Ordner dist fehlt: zuerst 'npm run build' ausführen." }
    if (-not (Test-Path (Join-Path $Ordner ".env"))) { Write-Host "Hinweis: keine .env gefunden (Datenbankzugang fehlt)." -ForegroundColor Yellow }

    $aktion = New-ScheduledTaskAction -Execute $node -Argument "server.js" -WorkingDirectory $Ordner
    $beimStart = New-ScheduledTaskTrigger -AtStartup
    # Überwachung: alle 5 Minuten starten, falls nicht mehr aktiv (läuft er schon, passiert nichts)
    $waechter = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
    $einst = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable \`
             -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    $konto = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $Name -Action $aktion -Trigger @($beimStart, $waechter) -Settings $einst -Principal $konto \`
      -Description "MRS Produktion (node server.js in $Ordner). Startet mit Windows, Neustart bei Absturz." -Force | Out-Null
    Start-ScheduledTask -TaskName $Name
    Write-Host "Dienst '$Name' eingerichtet und gestartet." -ForegroundColor Green
    Start-Sleep -Seconds 4
    Status-Zeigen
  }
  "entfernen" {
    Admin-Pruefen
    Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Dienst '$Name' entfernt. Die Daten im Ordner bleiben erhalten." -ForegroundColor Green
  }
  "stoppen"  { Admin-Pruefen; Stop-ScheduledTask -TaskName $Name; Write-Host "Gestoppt (der Wächter startet ihn nach spätestens 5 Minuten wieder; dauerhaft: 'entfernen')." }
  "starten"  { Admin-Pruefen; Start-ScheduledTask -TaskName $Name; Start-Sleep -Seconds 4; Status-Zeigen }
  "neustart" { Admin-Pruefen; Stop-ScheduledTask -TaskName $Name; Start-Sleep -Seconds 2; Start-ScheduledTask -TaskName $Name; Start-Sleep -Seconds 4; Status-Zeigen }
  "log" {
    $datei = Get-ChildItem (Join-Path $Ordner "daten\\logs") -Filter "server-*.log" -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
    if ($datei) { Get-Content $datei.FullName -Tail 40 -Encoding UTF8 } else { Write-Host "Noch kein Protokoll vorhanden." }
  }
  "status" { Status-Zeigen }
}
`;
if (process.argv[2] === "dienst") {
  const befehl = process.argv[3] || "status";
  const erlaubt = ["installieren", "entfernen", "status", "neustart", "stoppen", "starten", "log"];
  if (process.platform !== "win32") { console.log("Der Dienst kann nur unter Windows eingerichtet werden."); process.exit(1); }
  if (!erlaubt.includes(befehl)) { console.log(`Unbekannter Befehl. Möglich: ${erlaubt.join(", ")}`); process.exit(1); }
  const q = (t) => `'${String(t).replace(/'/g, "''")}'`;
  const skript = `$Befehl = ${q(befehl)}\n$Ordner = ${q(DOSSIER)}\n$NodePfad = ${q(process.execPath)}\n${DIENST_SKRIPT}`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(skript, "utf16le").toString("base64")], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}

// ---------------------------------------------------------------------
// Mot de passe oublié : codes à usage unique (daten/passwort-codes.json, seulement l'empreinte SHA-256)
//   Sur le serveur :  node server.js passwort-code <benutzername>   (Docker : docker compose exec app node server.js passwort-code admin)
// ---------------------------------------------------------------------
const CODE_DATEI = path.join(DATEN, "passwort-codes.json");
const CODE_ZEICHEN = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const codeErzeugen = () => { const b = crypto.randomBytes(8); const c = [...b].map(x => CODE_ZEICHEN[x % CODE_ZEICHEN.length]).join(""); return `${c.slice(0, 4)}-${c.slice(4)}`; };
const codeHash = (c) => crypto.createHash("sha256").update(String(c).toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex");
const codesLesen = () => { try { return JSON.parse(fs.readFileSync(CODE_DATEI, "utf8")).filter(c => c.ablauf > Date.now()); } catch { return []; } };
const codesSchreiben = (l) => { const tmp = CODE_DATEI + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(l), "utf8"); fs.renameSync(tmp, CODE_DATEI); };
function codeAnlegen(login, minuten, quelle) {
  const code = codeErzeugen();
  codesSchreiben([...codesLesen().filter(c => c.login !== login), { login, hash: codeHash(code), ablauf: Date.now() + minuten * 60000, versuche: 0, quelle }]);
  return code;
}
if (process.argv[2] === "passwort-code") {
  const login = String(process.argv[3] || "").trim().toLowerCase();
  let liste = [];
  try { liste = JSON.parse(fs.readFileSync(path.join(DATEN, "benutzer.json"), "utf8")); } catch { /* aucun compte */ }
  const b = liste.find(x => x.login === login);
  if (!b) {
    console.log(login ? `Benutzer „${login}“ nicht gefunden.` : "Bitte den Benutzernamen angeben: node server.js passwort-code BENUTZERNAME");
    if (liste.length) console.log(`Vorhandene Benutzer: ${liste.map(x => `${x.login}${x.rolle === "admin" ? " (Admin)" : ""}`).join(", ")}`);
    process.exit(1);
  }
  const code = codeAnlegen(login, 30, "server");
  fs.appendFileSync(path.join(DATEN, "aenderungen.log"), JSON.stringify({ zeit: new Date().toISOString(), aktion: "PASSWORT-CODE (SERVER)", wer: "server", tabelle: "benutzer.json", schluessel: { login } }) + "\n");
  console.log(`\nEinmal-Code für „${b.name}“ (${login}):\n\n    ${code}\n\nGültig 30 Minuten. Auf der Anmeldeseite „Passwort vergessen?“ wählen, „Ich habe bereits einen Code“ und den Code mit einem neuen Passwort eingeben.\n`);
  process.exit(0);
}

const PORT = parseInt(env("WEB_PORT", "3000"), 10);
// Produktname und Firma (für Oberfläche, Berichte und E-Mails), z. B. APP_NAME="Energie Cockpit" FIRMA="Muster GmbH"
const APP_NAME = env("APP_NAME", "MRS Produktion");
const APP_UNTERTITEL = env("APP_UNTERTITEL", "Aluminium-Recycling");
const FIRMA = env("FIRMA", "MRS");
// Plusieurs sites : chaque site tourne comme une installation à part (sa base, son dossier DATEN_DIR, son port).
// STANDORT = nom de ce site ; STANDORTE = liste pour le sélecteur dans l'en-tête, par ex.
// STANDORTE=[{"name":"Werk Nord","url":"http://server:3000"},{"name":"Werk Süd","url":"http://server:3001"}]
const STANDORT = env("STANDORT", "");
const STANDORTE = (() => {
  try {
    const l = JSON.parse(env("STANDORTE", "[]"));
    return Array.isArray(l) ? l.filter(x => x && typeof x.name === "string" && /^https?:\/\//.test(x.url || "")).slice(0, 50).map(x => ({ name: x.name.slice(0, 60), url: x.url.replace(/\/$/, "") })) : [];
  } catch { console.error("[Standorte] STANDORTE in .env ist kein gültiges JSON und wird ignoriert."); return []; }
})();
const HOST = env("WEB_HOST", "127.0.0.1");            // uniquement ce PC (pas de connexion)
const MAX_ZEILEN = parseInt(env("MAX_ROWS_READ", "200"), 10);
const MODELL = env("ANTHROPIC_MODEL", "claude-sonnet-5-5");
const KI_NAME = env("KI_NAME", "Emil").trim().slice(0, 30) || "Emil";      // nom affiché du KI-Assistent
// Passerelle KI (optionnelle) : routeur compatible avec l'API Anthropic, p. ex. OmniRoute (http://localhost:20128, sans /v1).
//   KI_GATEWAY_URL (ou ANTHROPIC_BASE_URL) + KI_GATEWAY_TOKEN (ou ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY)
//   Avec une passerelle, d'autres modèles que Claude peuvent répondre : le modèle utilisé est affiché et contrôlé.
const KI_GATEWAY = (env("KI_GATEWAY_URL") || env("ANTHROPIC_BASE_URL") || "").replace(/\/+$/, "").replace(/\/v1$/, "") || null;
const KI_TOKEN = env("KI_GATEWAY_TOKEN") || env("ANTHROPIC_AUTH_TOKEN") || null;
const KI_CACHE = KI_GATEWAY ? oui(env("KI_CACHE", "nein")) : true;          // mise en cache Anthropic : désactivée derrière une passerelle (pas toujours compris)
const claude = (env("ANTHROPIC_API_KEY") || KI_TOKEN)
  ? new Anthropic({ maxRetries: 0, timeout: 180000,                         // les nouveaux essais sont gérés par kiAufruf
      ...(KI_GATEWAY ? { baseURL: KI_GATEWAY } : {}),
      ...(KI_TOKEN ? { authToken: KI_TOKEN, apiKey: env("ANTHROPIC_API_KEY") || null } : { apiKey: env("ANTHROPIC_API_KEY") }) })
  : null;

const DB = {
  server: env("DB_SERVER", "localhost"),
  port: parseInt(env("DB_PORT", "1433"), 10),
  database: env("DB_DATABASE"),
  user: env("DB_USER"),
  password: env("DB_PASSWORD"),
  options: { encrypt: oui(env("DB_ENCRYPT", "true")), trustServerCertificate: oui(env("DB_TRUST_CERT", "true")) },
  pool: { max: 5, min: 0, idleTimeoutMillis: 30000 },
  requestTimeout: 30000
};
const DB_INFO = `${DB.server}:${DB.port}/${DB.database}`;
const MONATSNAMEN = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];

// Modification (désactivée par défaut)
const BEARBEITEN_AKTIV = oui(env("ALLOW_WRITE"));   // qui peut modifier : rôle « bearbeiter » ou « admin »
const EDIT_TABELLEN = env("EDIT_TABELLEN", "").split(",").map(t => t.trim().toLowerCase()).filter(Boolean);

// ---------------------------------------------------------------------
// 2. Connexion SQL Server
// ---------------------------------------------------------------------
let poolPromise = null;
function pool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(DB).connect().catch(err => {
      poolPromise = null;
      console.error(`[DB] Keine Verbindung (${DB_INFO}): ${err.message}`);
      throw new Error("Keine Verbindung zur Datenbank. Bitte den Administrator informieren.");
    });
  }
  return poolPromise;
}

const qi = (s) => `[${String(s).replace(/]/g, "]]")}]`;   // nom SQL entre crochets
function teileName(name) {
  const p = String(name).replace(/[[\]]/g, "").split(".");
  return p.length === 2 ? p : ["dbo", p[0]];
}

// ---------------------------------------------------------------------
// 3. Lecture : SELECT uniquement, dans une transaction toujours annulée
// ---------------------------------------------------------------------
const VERBOTEN = /\b(DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|DENY|EXEC|EXECUTE|BACKUP|RESTORE|SHUTDOWN|DBCC|OPENROWSET|OPENDATASOURCE|OPENQUERY|BULK|RECONFIGURE|USE|xp_\w+|sp_\w+)\b/i;
const SCHREIBEN = /\b(INSERT|UPDATE|DELETE|MERGE|INTO)\b/i;

function pruefeSelect(abfrage) {
  const t = String(abfrage)
    .replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:''|[^'])*'/g, "''")
    .trim().replace(/;\s*$/, "");
  if (t.includes(";")) throw new Error("Nur eine Abfrage auf einmal erlaubt.");
  if (!/^(SELECT|WITH)\b/i.test(t)) throw new Error("Nur SELECT-Abfragen sind erlaubt.");
  if (VERBOTEN.test(t)) throw new Error(`Unzulässiges Schlüsselwort: ${t.match(VERBOTEN)[0]}`);
  if (SCHREIBEN.test(t)) throw new Error(`Änderungen sind nicht erlaubt: ${t.match(SCHREIBEN)[0]}`);
}

async function nurLesen(fn) {
  const tx = new sql.Transaction(await pool());
  await tx.begin();
  try { return await fn(tx); }
  finally { await tx.rollback().catch(() => {}); }
}

async function sqlLesen(abfrage) {
  pruefeSelect(abfrage);
  return nurLesen(async (tx) => {
    const rows = (await new sql.Request(tx).query(abfrage)).recordset ?? [];
    return { zeilen_gesamt: rows.length, gekuerzt: rows.length > MAX_ZEILEN, ergebnis: rows.slice(0, MAX_ZEILEN) };
  });
}

async function tabellenListe() {
  const r = await (await pool()).request().query(`
    SELECT t.TABLE_SCHEMA AS [schema], t.TABLE_NAME AS [tabelle], t.TABLE_TYPE AS [typ], SUM(p.rows) AS zeilen_ca
    FROM INFORMATION_SCHEMA.TABLES t
    LEFT JOIN sys.objects o ON o.name = t.TABLE_NAME AND SCHEMA_NAME(o.schema_id) = t.TABLE_SCHEMA
    LEFT JOIN sys.partitions p ON p.object_id = o.object_id AND p.index_id IN (0, 1)
    GROUP BY t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE
    ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME`);
  return r.recordset;
}

async function tabelleBeschreiben(name) {
  const p = String(name).replace(/[[\]]/g, "").split(".");
  if (p.length > 2 || !p.every(x => /^[A-Za-z_][A-Za-z0-9_ ]*$/.test(x))) throw new Error(`Ungültiger Tabellenname: ${name}`);
  const [schema, table] = teileName(name);
  const r = await (await pool()).request()
    .input("schema", sql.NVarChar, schema).input("table", sql.NVarChar, table)
    .query(`SELECT COLUMN_NAME AS spalte, DATA_TYPE AS typ, CHARACTER_MAXIMUM_LENGTH AS laenge, IS_NULLABLE AS nullable
            FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table ORDER BY ORDINAL_POSITION`);
  if (!r.recordset.length) throw new Error(`Tabelle nicht gefunden: ${schema}.${table}`);
  return { tabelle: `${schema}.${table}`, spalten: r.recordset };
}

// --- Filtre par année / mois (détecté automatiquement dans chaque table) ---
// 1) colonnes « Jahr » (+ « Monat ») ou « Year » (+ « Month »)
// 2) sinon la première colonne date → YEAR(...) et MONTH(...)
const ZAHL_TYPEN = ["int", "bigint", "smallint", "tinyint", "decimal", "numeric", "money", "float", "real"];
const DATUM_TYPEN = ["date", "datetime", "datetime2", "smalldatetime"];
// Colonnes de consommation / coûts (Übersicht : un onglet par table). Modifiable avec VERBRAUCH_MUSTER dans .env
// « energie » seul ne suffit plus : il faut une vraie grandeur de consommation (kWh, m³, Strom, Gas …) ou des coûts.
const VERBRAUCH_MUSTER = new RegExp(env("VERBRAUCH_MUSTER",
  "verbrauch|kwh|mwh|m3|m³|strom|gas|wasser|diesel|heizöl|heizoel|druckluft|kosten|betrag"), "i");
// tables et colonnes qui ne sont PAS de la consommation réelle (potentiels, objectifs, plans, KPI, compteurs …). Modifiable avec VERBRAUCH_AUSSCHLUSS
const VERBRAUCH_AUSSCHLUSS = new RegExp(env("VERBRAUCH_AUSSCHLUSS",
  "potenzial|potential|einspar|ziel|plan|budget|prognose|forecast|kpi|keyperformance|faktor|co2|emission|anteil|prozent|quote|z(ae|ä)hlerstand|stand$"), "i");
const istVerbrauchSpalte = (c) => VERBRAUCH_MUSTER.test(c) && !VERBRAUCH_AUSSCHLUSS.test(c);

const TEXT_TYPEN = ["varchar", "nvarchar", "char", "nchar"];
function zeitSpalten(spalten) {
  // Jahr/Monat en nombre ou en texte (« 2026 », « 10 ») ; le texte est converti avec TRY_CAST
  const finde = (re) => spalten.find(s => re.test(s.spalte) && (ZAHL_TYPEN.includes(s.typ) || TEXT_TYPEN.includes(s.typ)));
  const jahr = finde(/^(jahr|year)$/i);
  if (jahr) { const monat = finde(/^(monat|month)$/i);
    return { art: "spalten", jahr: jahr.spalte, monat: monat?.spalte || null, text: { jahr: TEXT_TYPEN.includes(jahr.typ), monat: !!monat && TEXT_TYPEN.includes(monat.typ) } }; }
  const datum = spalten.find(s => DATUM_TYPEN.includes(s.typ));
  return datum ? { art: "datum", datum: datum.spalte } : null;
}
function zeitAusdruck(z) {
  if (!z) return null;
  if (z.art === "spalten") return { jahr: z.text?.jahr ? `TRY_CAST(${qi(z.jahr)} AS int)` : qi(z.jahr), monat: z.monat ? (z.text?.monat ? `TRY_CAST(${qi(z.monat)} AS int)` : qi(z.monat)) : null };
  return { jahr: `YEAR(${qi(z.datum)})`, monat: `MONTH(${qi(z.datum)})` };
}
function zeitWhere(z, req, jahr, monat) {
  const a = zeitAusdruck(z);
  const teile = [];
  if (a && jahr) { req.input("fj", sql.Int, jahr); teile.push(`${a.jahr} = @fj`); }
  if (a?.monat && monat) { req.input("fm", sql.Int, monat); teile.push(`${a.monat} = @fm`); }
  return teile.length ? `WHERE ${teile.join(" AND ")}` : "";
}
const zahlParam = (v, min, max) => { const n = parseInt(v, 10); return Number.isInteger(n) && n >= min && n <= max ? n : null; };

// Aperçu d'une table : le nom est vérifié dans INFORMATION_SCHEMA (pas d'injection possible)
async function tabellenVorschau(name, limit = 200, jahr = null, monat = null, suche = "") {
  const struktur = await tabelleBeschreiben(name);
  const NICHT_TEXT = ["varbinary", "binary", "image", "xml", "geography", "geometry", "hierarchyid", "sql_variant", "timestamp", "rowversion"];
  const textSpalten = struktur.spalten.filter(s => !NICHT_TEXT.includes(s.typ)).slice(0, 40).map(s => s.spalte);
  const such = String(suche || "").trim().slice(0, 100);
  const [schema, table] = teileName(name);
  const ziel = `${qi(schema)}.${qi(table)}`;
  const n = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);
  const meta = await tabellenMeta(`${schema}.${table}`).catch(() => null);   // vues : non modifiables
  const zeit = zeitSpalten(struktur.spalten);
  return nurLesen(async (tx) => {
    // filtre : année/mois + recherche dans toutes les colonnes (toute la table, pas seulement les lignes chargées)
    const filterWhere = (req) => {
      const t = [zeitWhere(zeit, req, jahr, monat).replace(/^WHERE /, "")].filter(Boolean);
      if (such && textSpalten.length) { req.input("such", sql.NVarChar(200), `%${such.replace(/[\[%_]/g, x => `[${x}]`)}%`); t.push(`(${textSpalten.map(c => `CAST(${qi(c)} AS nvarchar(4000)) LIKE @such`).join(" OR ")})`); }
      return t.length ? `WHERE ${t.join(" AND ")}` : "";
    };
    const r1 = new sql.Request(tx);
    // les plus récentes d'abord : par date (ou année, mois), puis par la première colonne
    // (SQL Server refuse la même colonne deux fois dans ORDER BY : la 1re colonne n'est ajoutée que si elle n'y est pas déjà)
    const erste = struktur.spalten?.[0]?.spalte;
    const za0 = zeitAusdruck(zeit);
    const teile = !zeit ? [] : zeit.art === "datum" ? [`${qi(zeit.datum)} DESC`] : [`${za0.jahr} DESC`, ...(za0.monat ? [`${za0.monat} DESC`] : [])];
    if (!erste || ![zeit?.jahr, zeit?.monat, zeit?.datum].includes(erste)) teile.push("1 DESC");
    const ordnung = teile.join(", ");
    let r;
    // tables mensuelles : les n lignes les plus récentes, puis affichées de janvier à décembre (année la plus récente en haut)
    const anzeige = zeit && zeit.art !== "datum" && za0.monat ? [`${za0.jahr} DESC`, `${za0.monat} ASC`, ...(teile.includes("1 DESC") ? ["1 ASC"] : [])].join(", ") : null;
    try { r = await r1.query(anzeige ? `SELECT * FROM (SELECT TOP (${n}) * FROM ${ziel} ${filterWhere(r1)} ORDER BY ${ordnung}) AS x ORDER BY ${anzeige}` : `SELECT TOP (${n}) * FROM ${ziel} ${filterWhere(r1)} ORDER BY ${ordnung}`); }
    catch (err) {                                                            // filet de sécurité : ancien tri, qui fonctionne toujours
      console.warn(`[Tabelle] ${name}: Sortierung nach Zeit nicht möglich (${err.message}), Sortierung nach erster Spalte.`);
      const r1b = new sql.Request(tx);
      r = await r1b.query(`SELECT TOP (${n}) * FROM ${ziel} ${filterWhere(r1b)} ORDER BY 1 DESC`);
    }
    const r2 = new sql.Request(tx);
    const c = await r2.query(`SELECT COUNT_BIG(*) AS n FROM ${ziel} ${filterWhere(r2)}`);
    let jahre = [];
    if (zeit) {
      const a = zeitAusdruck(zeit);
      jahre = (await new sql.Request(tx).query(`SELECT DISTINCT ${a.jahr} AS j FROM ${ziel} WHERE ${a.jahr} IS NOT NULL ORDER BY j DESC`))
        .recordset.map(x => Number(x.j)).filter(Number.isFinite);
    }
    return { ...struktur, zeilen_gesamt: Number(c.recordset[0].n), zeilen: r.recordset, meta, zeit, jahre };
  });
}

// Übersicht d'une table : totaux, moyennes, min, max des colonnes numériques,
// regroupés par mois (si une année est choisie) ou par année (toutes les années)
// nurVerbrauch = true : seulement les colonnes de consommation / coûts (VERBRAUCH_MUSTER)
const istKennung = (n) => /^id$/i.test(n) || /^id_/i.test(n) || /(_id|ID|Id)$/.test(n) || /(nr|nummer)$/i.test(n);

async function tabellenUebersicht(name, jahr = null, monat = null, nurVerbrauch = false) {
  const struktur = await tabelleBeschreiben(name);
  const [schema, table] = teileName(name);
  const ziel = `${qi(schema)}.${qi(table)}`;
  const zeit = zeitSpalten(struktur.spalten);
  const a = zeitAusdruck(zeit);
  const zeitNamen = new Set([zeit?.jahr, zeit?.monat].filter(Boolean));
  const alleZahlen = struktur.spalten.filter(s => ZAHL_TYPEN.includes(s.typ) && !zeitNamen.has(s.spalte) && !istKennung(s.spalte)
    && (!nurVerbrauch || istVerbrauchSpalte(s.spalte)));
  const zahlen = alleZahlen.slice(0, 30);

  const f = (s) => `CAST(${qi(s.spalte)} AS float)`;
  const agg = zahlen.map((s, i) => `, SUM(${f(s)}) AS s${i}, AVG(${f(s)}) AS a${i}, MIN(${f(s)}) AS mi${i}, MAX(${f(s)}) AS ma${i}`).join("");
  const gruppierung = !a ? null : (jahr && a.monat) ? "monat" : "jahr";
  const gruppe = gruppierung === "monat" ? a.monat : gruppierung === "jahr" ? a.jahr : null;
  const zahl = (v) => (v === null || v === undefined ? null : Number(v));

  return nurLesen(async (tx) => {
    const r1 = new sql.Request(tx);
    const g = (await r1.query(`SELECT COUNT_BIG(*) AS n${agg} FROM ${ziel} ${zeitWhere(zeit, r1, jahr, monat)}`)).recordset[0];
    // valeurs par mois (ou par année) pour une année donnée (ou toutes)
    async function gruppenLesen(j) {
      const r2 = new sql.Request(tx);
      const w = zeitWhere(zeit, r2, j, monat);
      const rows = (await r2.query(`SELECT ${gruppe} AS gruppe, COUNT_BIG(*) AS n${agg} FROM ${ziel}
        ${w ? `${w} AND` : "WHERE"} ${gruppe} IS NOT NULL GROUP BY ${gruppe} ORDER BY ${gruppe}`)).recordset;
      return rows.map(r => ({
        gruppe: Number(r.gruppe), n: Number(r.n),
        summe: Object.fromEntries(zahlen.map((s, i) => [s.spalte, zahl(r[`s${i}`])])),
        schnitt: Object.fromEntries(zahlen.map((s, i) => [s.spalte, zahl(r[`a${i}`])]))
      }));
    }
    const gruppen = gruppe ? await gruppenLesen(jahr) : [];
    const vorjahr = gruppe && jahr ? await gruppenLesen(jahr - 1) : [];   // pour la comparaison avec l'année précédente
    return {
      tabelle: `${schema}.${table}`, zeit, gruppierung, jahr, monat, zeilen: Number(g.n), vorjahr,
      spalten: zahlen.map((s, i) => ({ spalte: s.spalte, summe: zahl(g[`s${i}`]), schnitt: zahl(g[`a${i}`]), min: zahl(g[`mi${i}`]), max: zahl(g[`ma${i}`]) })),
      weitere: alleZahlen.length - zahlen.length,
      gruppen
    };
  });
}

// Toutes les tables avec des colonnes de consommation / coûts (gardé 5 minutes en mémoire)
let verbrauchCache = null;
// tables ajoutées à l'Übersicht en plus des tables de consommation (toutes leurs colonnes de nombres) :
// reconnues par leur nom (UEBERSICHT_ZUSATZ, par défaut Umwelt… et Sicherheit…) ou choisies dans l'interface
const UEBERSICHT_ZUSATZ = new RegExp(env("UEBERSICHT_ZUSATZ", "umwelt|sicherheit"), "i");
const zusatzListe = () => (einstellungenLesen().uebersicht?.zusatz || []).map(x => String(x).toLowerCase());

async function verbrauchsTabellen() {
  if (verbrauchCache && Date.now() - verbrauchCache.t < 5 * 60000) return verbrauchCache.liste;
  const r = await (await pool()).request().query(`
    SELECT c.TABLE_SCHEMA AS [schema], c.TABLE_NAME AS tabelle, c.COLUMN_NAME AS spalte, c.DATA_TYPE AS typ, t.TABLE_TYPE AS art
    FROM INFORMATION_SCHEMA.COLUMNS c
    JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
    ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`);
  const proTabelle = new Map();
  for (const z of r.recordset) {
    const key = `${z.schema}.${z.tabelle}`;
    if (!proTabelle.has(key)) proTabelle.set(key, { schema: z.schema, table: z.tabelle, tabelle: key, view: z.art === "VIEW", spalten: [] });
    proTabelle.get(key).spalten.push({ spalte: z.spalte, typ: z.typ });
  }
  const liste = [];
  const zusatz = zusatzListe();
  for (const t of proTabelle.values()) {
    const extra = UEBERSICHT_ZUSATZ.test(t.table) || zusatz.includes(t.tabelle.toLowerCase());
    if (extra) {                                                           // z. B. Umweltdaten, Sicherheitsdaten
      const zeit = zeitSpalten(t.spalten), zeitNamen = new Set([zeit?.jahr, zeit?.monat, zeit?.datum].filter(Boolean));
      const zahlen = t.spalten.filter(s => ZAHL_TYPEN.includes(s.typ) && !zeitNamen.has(s.spalte) && !istKennung(s.spalte)).slice(0, 30);
      let jahre = [];
      const a = zeit && zeitAusdruck(zeit);
      if (a?.jahr) {
        try { jahre = await nurLesen(async (tx) => (await new sql.Request(tx).query(`SELECT DISTINCT ${a.jahr} AS j FROM ${qi(t.schema)}.${qi(t.table)} WHERE ${a.jahr} IS NOT NULL ORDER BY j DESC`)).recordset.map(x => Number(x.j)).filter(Number.isFinite)); }
        catch (err) { console.warn(`[Übersicht] ${t.tabelle}:`, err.message); }
      }
      liste.push({ tabelle: t.tabelle, view: t.view, zeit: a?.jahr ? zeit : null, spalten: zahlen.map(s => s.spalte), jahre, alle: true });
      continue;
    }
    if (VERBRAUCH_AUSSCHLUSS.test(t.table)) continue;                     // z. B. Energiepotential, Ziele, KPI-Tabellen
    const zeit = zeitSpalten(t.spalten);
    if (!zeitAusdruck(zeit)?.monat) continue;                            // nur Tabellen mit Monatswerten (Jahr + Monat oder Datum)
    const zeitNamen = new Set([zeit?.jahr, zeit?.monat, zeit?.datum].filter(Boolean));
    const treffer = t.spalten.filter(s => ZAHL_TYPEN.includes(s.typ) && !zeitNamen.has(s.spalte) && !istKennung(s.spalte) && istVerbrauchSpalte(s.spalte));
    if (!treffer.length) continue;
    let jahre = [];
    if (zeit) {
      try {
        const a = zeitAusdruck(zeit);
        jahre = await nurLesen(async (tx) => (await new sql.Request(tx).query(
          `SELECT DISTINCT ${a.jahr} AS j FROM ${qi(t.schema)}.${qi(t.table)} WHERE ${a.jahr} IS NOT NULL ORDER BY j DESC`))
          .recordset.map(x => Number(x.j)).filter(Number.isFinite));
      } catch (err) { console.warn(`[Verbrauch] ${t.tabelle}:`, err.message); }
    }
    liste.push({ tabelle: t.tabelle, view: t.view, zeit, spalten: treffer.map(s => s.spalte), jahre });
  }
  verbrauchCache = { t: Date.now(), liste };
  return liste;
}

// ---------------------------------------------------------------------
// 4. Données du tableau de bord
// ---------------------------------------------------------------------
async function jahre() {
  const r = await (await pool()).request()
    .query(`SELECT DISTINCT Jahr FROM dbo.ProduktionMonat WHERE Jahr IS NOT NULL ORDER BY Jahr DESC`);
  return r.recordset.map(x => x.Jahr);
}

async function produktion(jahr) {
  const r = await (await pool()).request().input("jahr", sql.Int, jahr).query(`
    SELECT Jahr, Monat, Monatname, Arbeitstage,
           [Durchsatz Presse I] AS presse1, [Durchsatz Presse II] AS presse2,
           [Input UBC-Aufbereitung] AS ubc, [Material verarbeitet gesamt] AS gesamt,
           [Menge Bewegungen Abschaum] AS abschaum
    FROM dbo.ProduktionMonat WHERE Jahr IN (@jahr, @jahr - 1) ORDER BY Jahr, Monat`);
  return { jahr, aktuell: r.recordset.filter(x => x.Jahr === jahr), vorjahr: r.recordset.filter(x => x.Jahr === jahr - 1) };
}

async function energieJahre() {
  const r = await (await pool()).request()
    .query(`SELECT DISTINCT Jahr FROM dbo.SEUWerte WHERE Jahr IS NOT NULL ORDER BY Jahr DESC`);
  return r.recordset.map(x => x.Jahr);
}

async function energie(jahr) {
  const r = await (await pool()).request().input("jahr", sql.Int, jahr).query(`
    SELECT Jahr, Monat, Manatname AS Monatname,
           P1_Verbrauch, P2_Verbrauch, UB_Verbrauch, ME_Verbrauch,
           P1_Verarbeitung, P2_Verarbeitung, UB_Verarbeitung, Gesamtmenge,
           ME_Stunden, P1_Wert, P2_Wert, UB_Wert,
           ME_ProTonne, ME_ProStunde, ME_ProTonneGesamtmenge, ME_Wert
    FROM dbo.SEUWerte WHERE Jahr IN (@jahr, @jahr - 1) ORDER BY Jahr, Monat`);
  // decimal → nombre
  const rows = r.recordset.map(z => Object.fromEntries(Object.entries(z).map(([k, v]) =>
    [k, typeof v === "string" && k !== "Monatname" && v !== "" && !isNaN(v) ? Number(v) : v])));
  return { jahr, aktuell: rows.filter(x => x.Jahr === jahr), vorjahr: rows.filter(x => x.Jahr === jahr - 1) };
}

// ---------------------------------------------------------------------
// 4b. KPI des SEU (tables KeyPerformanceIndicators / ...Month + KPIType)
// ---------------------------------------------------------------------
const KPI_TABELLEN = { monat: "KeyPerformanceIndicatorsMonth", gesamt: "KeyPerformanceIndicators" };

// Noms des SEU : table dbo.SignificantEnergyUsers si elle existe (colonne de nom détectée automatiquement)
async function seuNamen() {
  const p = await pool();
  const spalten = (await p.request().query(`
    SELECT COLUMN_NAME AS spalte, DATA_TYPE AS typ FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = 'SignificantEnergyUsers' ORDER BY ORDINAL_POSITION`)).recordset;
  if (!spalten.length) return { quelle: null, namen: {} };
  const id = spalten.find(s => /^SignificantEnergyUsersID$/i.test(s.spalte)) || spalten.find(s => /id$/i.test(s.spalte));
  const texte = spalten.filter(s => /char/i.test(s.typ));
  const name = texte.find(s => /^(bezeichnung|name|seu|anlage|beschreibung)$/i.test(s.spalte)) || texte[0];
  if (!id || !name) return { quelle: null, namen: {} };
  const r = await p.request().query(`SELECT ${qi(id.spalte)} AS id, ${qi(name.spalte)} AS name FROM dbo.SignificantEnergyUsers`);
  return { quelle: `dbo.SignificantEnergyUsers.${name.spalte}`, namen: Object.fromEntries(r.recordset.map(x => [x.id, x.name])) };
}

async function kpiDaten(jahr, quelle = "monat") {
  const tabelle = KPI_TABELLEN[quelle] || KPI_TABELLEN.monat;
  const p = await pool();
  const zahl = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
  const [rows, typen, jahre, seu] = await Promise.all([
    p.request().input("jahr", sql.Int, jahr).query(`
      SELECT SignificantEnergyUsersID AS seu, Jahr, Monat, Manatname AS Monatname, Zaehler, Nenner, KPITyp AS typ, KPI, Prozent
      FROM dbo.${qi(tabelle)} WHERE Jahr IN (@jahr, @jahr - 1) ORDER BY Jahr, Monat`),
    p.request().query(`SELECT KPITypeID AS id, Bezeichnung AS name FROM dbo.KPIType ORDER BY KPITypeID`),
    p.request().query(`SELECT DISTINCT Jahr FROM dbo.${qi(tabelle)} WHERE Jahr IS NOT NULL ORDER BY Jahr DESC`),
    seuNamen().catch(() => ({ quelle: null, namen: {} }))
  ]);
  const zeilen = rows.recordset.map(r => ({
    seu: r.seu, jahr: r.Jahr, monat: r.Monat, monatName: r.Monatname, typ: r.typ,
    zaehler: zahl(r.Zaehler), nenner: zahl(r.Nenner), kpi: zahl(r.KPI), prozent: zahl(r.Prozent)
  }));
  const seuIds = [...new Set(zeilen.map(z => z.seu).filter(x => x != null))].sort((a, b) => a - b);
  return {
    jahr, quelle, tabelle: `dbo.${tabelle}`, namenQuelle: seu.quelle,
    jahre: jahre.recordset.map(x => x.Jahr),
    typen: typen.recordset.map(t => ({ id: t.id, name: t.name || `KPI-Typ ${t.id}` })),
    seus: seuIds.map(id => ({ id, name: seu.namen[id] || `SEU ${id}` })),
    zeilen
  };
}

// --- KPI calculés directement depuis dbo.SEUWerte (même format que les tables KPI) ---
//  Typ 1  Spezifischer Energieverbrauch (EnPI) = Verbrauch ÷ Bezugsgröße
//         (Presse/UBC: Verarbeitung, ME: Betriebsstunden, Standort: Gesamtmenge), mis à l'échelle comme *_Wert
//  Typ 2  Anteil am Gesamtverbrauch            = Verbrauch ÷ Verbrauch aller Anlagen × 100
//  Typ 3  Verbrauch je Gesamtmenge             = Verbrauch ÷ Gesamtmenge
//  Typ 4  Durchsatz je ME-Stunde               = Gesamtmenge ÷ ME_Stunden
//  Prozent = Veränderung des KPI ggü. dem gleichen Monat des Vorjahres
const BERECHNET_SEU = [
  { id: 1, name: "Presse I", v: "P1_Verbrauch", m: "P1_Verarbeitung", w: "P1_Wert" },
  { id: 2, name: "Presse II", v: "P2_Verbrauch", m: "P2_Verarbeitung", w: "P2_Wert" },
  { id: 3, name: "UBC-Aufbereitung", v: "UB_Verbrauch", m: "UB_Verarbeitung", w: "UB_Wert" },
  { id: 4, name: "ME", v: "ME_Verbrauch", m: "ME_Stunden", w: "ME_Wert" },
  { id: 5, name: "Standort gesamt", v: null, m: "Gesamtmenge", w: null }
];
const BERECHNET_TYPEN = [
  { id: 1, name: "Spezifischer Energieverbrauch (EnPI)" },
  { id: 2, name: "Anteil am Gesamtverbrauch (%)" },
  { id: 3, name: "Verbrauch je Gesamtmenge" },
  { id: 4, name: "Durchsatz je ME-Stunde" }
];

function skalierung(rows, a) {
  if (!a.w) return 1;
  const f = rows.filter(r => Number(r[a.m]) && Number(r[a.v]) && Number(r[a.w])).map(r => Number(r[a.w]) / (Number(r[a.v]) / Number(r[a.m])));
  if (!f.length) return 1;
  const mi = f.reduce((s, x) => s + x, 0) / f.length;
  if (!f.every(x => Math.abs(x / mi - 1) < 0.01)) return 1;
  const p = 10 ** Math.round(Math.log10(mi));
  return Math.abs(mi / p - 1) < 0.01 ? p : mi;
}

async function kpiBerechnet(jahr) {
  const [jetzt, davor, jahreListe] = await Promise.all([energie(jahr), energie(jahr - 1), energieJahre()]);
  const alle = [...davor.vorjahr, ...jetzt.vorjahr, ...jetzt.aktuell];
  const n = (x) => Number(x) || 0;
  const faktor = Object.fromEntries(BERECHNET_SEU.map(a => [a.id, skalierung(alle, a)]));
  const fs = [1, 2, 3].map(id => faktor[id]);
  faktor[5] = fs.every(x => Math.abs(x / fs[0] - 1) < 0.01) ? fs[0] : 1;
  const verbrauch = (r, a) => (a.v ? n(r[a.v]) : BERECHNET_SEU.filter(x => x.v).reduce((s, x) => s + n(r[x.v]), 0));

  const zeilenVon = (r) => {
    const gesamtV = verbrauch(r, BERECHNET_SEU[4]);
    const out = [];
    const neu = (seu, typ, zaehler, nenner, f = 1) => {
      if (!nenner) return;
      out.push({ seu, jahr: r.Jahr, monat: r.Monat, monatName: r.Monatname, typ, zaehler, nenner, kpi: (zaehler / nenner) * f, prozent: null });
    };
    for (const a of BERECHNET_SEU) {
      const v = verbrauch(r, a);
      neu(a.id, 1, v, n(r[a.m]), faktor[a.id]);
      if (a.v) { neu(a.id, 2, v, gesamtV, 100); neu(a.id, 3, v, n(r.Gesamtmenge), faktor[5]); }
      if (a.id === 4) neu(a.id, 4, n(r.Gesamtmenge), n(r.ME_Stunden));
    }
    return out;
  };
  const vorvorjahr = davor.vorjahr.flatMap(zeilenVon);
  const vorjahr = jetzt.vorjahr.flatMap(zeilenVon);
  const aktuell = jetzt.aktuell.flatMap(zeilenVon);
  // Prozent = Veränderung ggü. dem gleichen Monat des Vorjahres
  const prozent = (rows, basis) => rows.forEach(z => {
    const b = basis.find(x => x.seu === z.seu && x.typ === z.typ && x.monat === z.monat);
    if (b?.kpi) z.prozent = Math.round(((z.kpi - b.kpi) / Math.abs(b.kpi)) * 10000) / 100;
  });
  prozent(aktuell, vorjahr); prozent(vorjahr, vorvorjahr);

  return {
    jahr, quelle: "berechnet", tabelle: "dbo.SEUWerte (berechnet)", namenQuelle: "intern",
    prozentText: "Δ Vorjahresmonat", jahre: jahreListe,
    typen: BERECHNET_TYPEN, seus: BERECHNET_SEU.map(({ id, name }) => ({ id, name, gesamt: id === 5 })),
    faktoren: faktor, zeilen: [...vorjahr, ...aktuell]
  };
}

// ---------------------------------------------------------------------
// 5. Modification de lignes
//    - seulement tables existantes avec clé primaire, colonnes vérifiées
//    - valeurs en paramètres (pas d'injection SQL)
//    - exactement UNE ligne par opération, sinon tout est annulé
//    - chaque changement est noté dans aenderungen.log
// ---------------------------------------------------------------------
async function tabellenMeta(name) {
  const [schema, table] = teileName(name);
  const r = await (await pool()).request()
    .input("schema", sql.NVarChar, schema).input("table", sql.NVarChar, table)
    .query(`
      SELECT c.name AS spalte, t.name AS typ, c.max_length, c.precision, c.scale,
             c.is_nullable, c.is_identity, c.is_computed,
             CASE WHEN ic.column_id IS NOT NULL THEN 1 ELSE 0 END AS ist_schluessel,
             CASE WHEN dc.object_id IS NOT NULL THEN 1 ELSE 0 END AS hat_standard
      FROM sys.columns c
      JOIN sys.types t ON t.user_type_id = c.user_type_id
      JOIN sys.objects o ON o.object_id = c.object_id AND o.type = 'U'
      LEFT JOIN sys.indexes i ON i.object_id = c.object_id AND i.is_primary_key = 1
      LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.column_id = c.column_id
      LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
      WHERE o.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@table))
      ORDER BY c.column_id`);
  if (!r.recordset.length) throw new Error(`Tabelle nicht gefunden oder nicht bearbeitbar: ${schema}.${table}`);
  const spalten = r.recordset.map(c => ({
    spalte: c.spalte, typ: c.typ,
    laenge: ["nvarchar", "nchar"].includes(c.typ) && c.max_length > 0 ? c.max_length / 2 : c.max_length,
    precision: c.precision, scale: c.scale,
    nullable: !!c.is_nullable, identity: !!c.is_identity, berechnet: !!c.is_computed,
    schluessel: !!c.ist_schluessel, standard: !!c.hat_standard
  }));
  const k = await schluesselWaehlen(schema, table, spalten);
  for (const sp of spalten) sp.schluessel = k.spalten.includes(sp.spalte);
  return { schema, table, voll: `${schema}.${table}`, spalten, schluessel: k.spalten, schluesselArt: k.art };
}

function sqlTyp(s) {
  const n = s.laenge === -1 ? sql.MAX : s.laenge;
  return {
    int: sql.Int, bigint: sql.BigInt, smallint: sql.SmallInt, tinyint: sql.TinyInt, bit: sql.Bit,
    decimal: sql.Decimal(s.precision, s.scale), numeric: sql.Decimal(s.precision, s.scale),
    money: sql.Money, float: sql.Float, real: sql.Real,
    date: sql.Date, datetime: sql.DateTime, datetime2: sql.DateTime2, smalldatetime: sql.SmallDateTime, time: sql.Time,
    uniqueidentifier: sql.UniqueIdentifier, varchar: sql.VarChar(n), char: sql.Char(n), nchar: sql.NChar(n)
  }[s.typ] ?? sql.NVarChar(n || sql.MAX);
}

function wandle(s, v) {
  if (v === null || v === undefined || v === "") {
    if (!s.nullable) throw new Error(`„${s.spalte}“ darf nicht leer sein.`);
    return null;
  }
  const alsZahl = (x) => typeof x === "number" ? x : Number(String(x).replace(/\./g, "").replace(",", "."));
  if (["int", "bigint", "smallint", "tinyint"].includes(s.typ)) {
    const z = alsZahl(v);
    if (!Number.isInteger(z)) throw new Error(`„${s.spalte}“ muss eine ganze Zahl sein.`);
    return z;
  }
  if (["decimal", "numeric", "money", "float", "real"].includes(s.typ)) {
    const z = alsZahl(v);
    if (!Number.isFinite(z)) throw new Error(`„${s.spalte}“ muss eine Zahl sein.`);
    return z;
  }
  if (s.typ === "bit") return v === true || v === 1 || v === "1" || v === "true";
  if (["date", "datetime", "datetime2", "smalldatetime"].includes(s.typ)) {
    const d = new Date(v);
    if (isNaN(d)) throw new Error(`„${s.spalte}“ ist kein gültiges Datum.`);
    return d;
  }
  const t = String(v);
  if (s.laenge > 0 && t.length > s.laenge) throw new Error(`„${s.spalte}“ ist zu lang (max. ${s.laenge} Zeichen).`);
  return t;
}

function protokoll(eintrag) {
  try { fs.appendFileSync(path.join(DATEN, "aenderungen.log"), JSON.stringify({ zeit: new Date().toISOString(), ...eintrag }) + "\n"); }
  catch (err) { console.error("Protokoll konnte nicht geschrieben werden:", err.message); }
}

// Comment une ligne est retrouvée pour la modifier ou la supprimer :
//   1. clé primaire   2. index unique (colonnes non vides)   3. colonne d'identité
//   4. sinon (« zeile ») : par la valeur de TOUTES ses colonnes comparables ; si plusieurs lignes sont identiques, une seule est touchée (TOP 1)
const NICHT_VERGLEICHBAR = ["text", "ntext", "image", "xml", "geography", "geometry", "hierarchyid", "sql_variant", "timestamp", "rowversion", "varbinary", "binary"];

async function schluesselWaehlen(schema, table, spalten) {
  const pk = spalten.filter(s => s.schluessel).map(s => s.spalte);
  if (pk.length) return { art: "primaer", spalten: pk };
  const r = await (await pool()).request()
    .input("schema", sql.NVarChar, schema).input("table", sql.NVarChar, table)
    .query(`SELECT i.index_id AS idx, c.name AS spalte, c.is_nullable AS leer
            FROM sys.indexes i
            JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
            JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
            WHERE i.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@table)) AND i.is_unique = 1 AND i.has_filter = 0
            ORDER BY i.index_id, ic.key_ordinal`);
  const proIndex = new Map();
  for (const z of r.recordset) (proIndex.get(z.idx) || proIndex.set(z.idx, []).get(z.idx)).push(z);
  const eindeutig = [...proIndex.values()].find(cols => cols.every(c => !c.leer));
  if (eindeutig) return { art: "eindeutig", spalten: eindeutig.map(c => c.spalte) };
  const id = spalten.find(s => s.identity);
  if (id) return { art: "identity", spalten: [id.spalte] };
  return { art: "zeile", spalten: [] };
}

function schluesselBedingung(meta, req, schluessel) {
  return meta.schluessel.map((k, i) => {
    const s = meta.spalten.find(x => x.spalte === k);
    if (schluessel?.[k] === undefined || schluessel[k] === null) throw new Error(`Schlüssel „${k}“ fehlt.`);
    req.input(`k${i}`, sqlTyp(s), wandle(s, schluessel[k]));
    return `${qi(k)} = @k${i}`;
  }).join(" AND ");
}

// ligne sans clé : comparaison de toutes les colonnes (nombres à virgule et dates avec une petite tolérance)
function zeilenBedingung(meta, req, zeile) {
  if (!zeile || typeof zeile !== "object") throw new Error("Die ursprüngliche Zeile fehlt: bitte die Seite neu laden.");
  const teile = [];
  meta.spalten.forEach((s, i) => {
    if (NICHT_VERGLEICHBAR.includes(s.typ) || s.laenge === -1 || s.berechnet || !(s.spalte in zeile)) return;
    const v = zeile[s.spalte], n = `z${i}`, c = qi(s.spalte);
    if (v === null || v === undefined) { teile.push(`${c} IS NULL`); return; }
    req.input(n, sqlTyp(s), v === "" ? "" : wandle({ ...s, nullable: true }, v));
    if (["float", "real"].includes(s.typ)) teile.push(`ABS(${c} - @${n}) <= 1e-9 * (1 + ABS(@${n}))`);
    else if (s.typ === "smalldatetime") teile.push(`${c} BETWEEN DATEADD(second, -30, @${n}) AND DATEADD(second, 30, @${n})`);
    else if (["datetime", "datetime2"].includes(s.typ)) teile.push(`${c} BETWEEN DATEADD(millisecond, -5, @${n}) AND DATEADD(millisecond, 5, @${n})`);
    else teile.push(`${c} = @${n}`);
  });
  if (!teile.length) throw new Error("Diese Zeile kann nicht eindeutig erkannt werden (keine vergleichbaren Spalten).");
  return teile.join(" AND ");
}
const bedingung = (meta, req, b) => (meta.schluessel.length ? schluesselBedingung(meta, req, b?.schluessel) : zeilenBedingung(meta, req, b?.zeile));

const anzahl = (r) => Number(r.recordsets?.at(-1)?.[0]?.n ?? -1);   // résultat de SELECT @@ROWCOUNT

async function inTransaktion(fn) {
  const tx = new sql.Transaction(await pool());
  await tx.begin();
  try { const e = await fn(tx); await tx.commit(); return e; }
  catch (err) { await tx.rollback().catch(() => {}); throw err; }
}

async function alteZeile(tx, meta, b) {
  const req = new sql.Request(tx);
  const alt = (await req.query(`SELECT TOP (2) * FROM ${qi(meta.schema)}.${qi(meta.table)} WITH (UPDLOCK) WHERE ${bedingung(meta, req, b)}`)).recordset;
  if (!alt.length) throw new Error("Die Zeile wurde nicht gefunden (vielleicht inzwischen geändert oder gelöscht). Bitte neu laden.");
  if (alt.length > 1 && meta.schluessel.length) throw new Error("Der Schlüssel trifft mehrere Zeilen: abgebrochen.");
  return { alt: alt[0], mehrere: alt.length > 1 };
}

// insertion d'une ligne dans une transaction déjà ouverte
async function einfuegenIn(tx, meta, werte) {
  const req = new sql.Request(tx);
  const spalten = meta.spalten.filter(s => !s.identity && !s.berechnet && werte?.[s.spalte] !== undefined && !(werte[s.spalte] === "" && s.standard));
  spalten.forEach((s, i) => req.input(`w${i}`, sqlTyp(s), wandle(s, werte[s.spalte])));
  const fehlend = meta.spalten.find(s => !s.nullable && !s.identity && !s.berechnet && !s.standard && !spalten.includes(s));
  if (fehlend) throw new Error(`„${fehlend.spalte}“ muss ausgefüllt werden.`);
  const ziel = `${qi(meta.schema)}.${qi(meta.table)}`;
  const r = await req.query(spalten.length
    ? `INSERT INTO ${ziel} (${spalten.map(s => qi(s.spalte)).join(", ")}) VALUES (${spalten.map((_, i) => `@w${i}`).join(", ")}); SELECT SCOPE_IDENTITY() AS neue_id;`
    : `INSERT INTO ${ziel} DEFAULT VALUES; SELECT SCOPE_IDENTITY() AS neue_id;`);
  if (r.rowsAffected[0] !== 1) throw new Error("Einfügen fehlgeschlagen.");
  const identity = meta.spalten.find(s => s.identity);
  return Object.fromEntries(meta.schluessel.map(k => [k,
    identity?.spalte === k ? Number(r.recordset?.[0]?.neue_id) : wandle(meta.spalten.find(s => s.spalte === k), werte[k])]));
}

async function zeileEinfuegen(name, werte, wer) {
  const meta = await tabellenMeta(name);
  return inTransaktion(async (tx) => {
    const schluessel = await einfuegenIn(tx, meta, werte);
    // relire la ligne telle que la base l'a enregistrée (par la clé, sinon par les valeurs saisies)
    let gespeichert = null;
    try {
      const q = new sql.Request(tx);
      let wo;
      if (meta.schluessel.length && meta.schluessel.every(k => schluessel[k] != null && !Number.isNaN(schluessel[k]))) wo = schluesselBedingung(meta, q, schluessel);
      else {
        const f = meta.spalten.filter(s => werte[s.spalte] !== undefined && werte[s.spalte] !== "" && werte[s.spalte] !== null && !["varbinary", "image", "xml", "text", "ntext"].includes(s.typ));
        f.forEach((s, i) => q.input(`g${i}`, sqlTyp(s), wandle(s, werte[s.spalte])));
        wo = f.length ? f.map((s, i) => `${qi(s.spalte)} = @g${i}`).join(" AND ") : null;
      }
      if (wo) gespeichert = (await q.query(`SELECT TOP (1) * FROM ${qi(meta.schema)}.${qi(meta.table)} WHERE ${wo}`)).recordset[0] || null;
    } catch (err) { console.warn(`[Einfügen] ${meta.voll}: Kontrolle nicht möglich: ${err.message}`); }
    // valeurs saisies mais absentes ou différentes dans la base
    const norm = (v) => (v == null ? "" : v instanceof Date ? v.toISOString().slice(0, 19) : String(v).trim());
    const nichtUebernommen = !gespeichert ? [] : Object.entries(werte).filter(([k, v]) => {
      if (v === "" || v == null || !(k in gespeichert)) return false;
      const a = norm(gespeichert[k]), b = norm(v);
      return !(a === b || (a !== "" && Number(a) === Number(String(b).replace(",", "."))) || (b.length >= 10 && a.startsWith(b.slice(0, 10))));
    }).map(([k, v]) => ({ spalte: k, eingegeben: String(v), gespeichert: norm(gespeichert[k]) || "(leer)" }));
    protokoll({ aktion: "EINFÜGEN", wer, tabelle: meta.voll, schluessel, neu: werte, ...(nichtUebernommen.length ? { abweichung: nichtUebernommen } : {}) });
    return { schluessel, gespeichert, nichtUebernommen };
  });
}

// plusieurs lignes d'un coup (copier-coller depuis Excel) : tout ou rien
async function zeilenEinfuegen(name, liste, wer) {
  if (!Array.isArray(liste) || !liste.length) throw new Error("Keine Zeilen übergeben.");
  if (liste.length > 1000) throw new Error("Höchstens 1.000 Zeilen auf einmal.");
  const meta = await tabellenMeta(name);
  return inTransaktion(async (tx) => {
    for (let i = 0; i < liste.length; i++) {
      try { await einfuegenIn(tx, meta, liste[i]); }
      catch (err) { throw new Error(`Zeile ${i + 1}: ${err.message} Es wurde nichts gespeichert.`); }
    }
    protokoll({ aktion: `EINFÜGEN (${liste.length} Zeilen)`, wer, tabelle: meta.voll, neu: { zeilen: liste.slice(0, 200) } });
    return { eingefuegt: liste.length };
  });
}

async function zeileAendern(name, b, wer) {
  const meta = await tabellenMeta(name);
  const werte = b?.werte;
  return inTransaktion(async (tx) => {
    const { alt, mehrere } = await alteZeile(tx, meta, b);
    const req = new sql.Request(tx);
    const bed = bedingung(meta, req, b);
    const spalten = meta.spalten.filter(s => !s.identity && !s.berechnet && !s.schluessel && werte?.[s.spalte] !== undefined);
    if (!spalten.length) throw new Error("Keine Änderungen übergeben.");
    spalten.forEach((s, i) => req.input(`w${i}`, sqlTyp(s), wandle(s, werte[s.spalte])));
    const r = await req.query(`SET NOCOUNT ON; UPDATE TOP (1) ${qi(meta.schema)}.${qi(meta.table)} SET ${spalten.map((s, i) => `${qi(s.spalte)} = @w${i}`).join(", ")} WHERE ${bed}; SELECT @@ROWCOUNT AS n;`);
    const n = anzahl(r);
    if (n !== 1) throw new Error(`Abgebrochen: ${n} Zeilen wären geändert worden.`);
    protokoll({ aktion: "ÄNDERN", wer, tabelle: meta.voll, schluessel: meta.schluessel.length ? b.schluessel : { erkannt: "über alle Spalten", identischeZeilen: mehrere },
      alt: Object.fromEntries(spalten.map(s => [s.spalte, alt[s.spalte]])), neu: werte });
    return { geaendert: 1, identische: mehrere };
  });
}

async function zeileLoeschen(name, b, wer) {
  const meta = await tabellenMeta(name);
  return inTransaktion(async (tx) => {
    const { alt, mehrere } = await alteZeile(tx, meta, b);
    const req = new sql.Request(tx);
    const n = anzahl(await req.query(`SET NOCOUNT ON; DELETE TOP (1) FROM ${qi(meta.schema)}.${qi(meta.table)} WHERE ${bedingung(meta, req, b)}; SELECT @@ROWCOUNT AS n;`));
    if (n !== 1) throw new Error(`Abgebrochen: ${n} Zeilen wären gelöscht worden.`);
    protokoll({ aktion: "LÖSCHEN", wer, tabelle: meta.voll, schluessel: meta.schluessel.length ? b.schluessel : { erkannt: "über alle Spalten", identischeZeilen: mehrere }, alt });
    return { geloescht: 1, identische: mehrere };
  });
}

// ---------------------------------------------------------------------
// 5b. Plan d'actions (Maßnahmenplan, ISO 50001 §6.2)
//     Enregistré dans le fichier massnahmen.json à côté de ce fichier (aucune modification de la base).
//     Créer / modifier / supprimer : rôle « bearbeiter » ou « admin ».
// ---------------------------------------------------------------------
const MASSNAHMEN_DATEI = path.join(DATEN, "massnahmen.json");
const M_ANLAGEN = ["P1", "P2", "UB", "ME", "ST", "SO"];
const M_STATUS = ["geplant", "umsetzung", "umgesetzt", "abgebrochen"];
const M_PRIO = ["hoch", "mittel", "niedrig"];
const darfSchreiben = (req) => ["bearbeiter", "admin"].includes(req.benutzer?.rolle);

function massnahmenLesen() {
  try { return JSON.parse(fs.readFileSync(MASSNAHMEN_DATEI, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return []; throw new Error(`massnahmen.json ist beschädigt: ${err.message}`); }
}
function massnahmenSchreiben(liste) {
  const tmp = MASSNAHMEN_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(liste, null, 2), "utf8");
  fs.renameSync(tmp, MASSNAHMEN_DATEI);              // écriture atomique
}
function massnahmePruefen(e) {
  const fehler = (t) => { const x = new Error(t); x.status = 400; throw x; };
  const text = (v, max) => (v == null || v === "" ? null : String(v).trim().slice(0, max));
  const datum = (v, feld) => {
    if (v == null || v === "") return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || isNaN(new Date(v))) fehler(`„${feld}“ ist kein gültiges Datum.`);
    return String(v);
  };
  const zahl = (v, feld) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) fehler(`„${feld}“ muss eine positive Zahl sein.`);
    return n;
  };
  const titel = text(e?.titel, 200);
  if (!titel) fehler("Bitte einen Titel eingeben.");
  if (!M_ANLAGEN.includes(e.anlage)) fehler("Bitte eine gültige Anlage wählen.");
  const status = M_STATUS.includes(e.status) ? e.status : "geplant";
  return {
    titel, anlage: e.anlage, status,
    prioritaet: M_PRIO.includes(e.prioritaet) ? e.prioritaet : "mittel",
    beschreibung: text(e.beschreibung, 2000), verantwortlich: text(e.verantwortlich, 120),
    start: datum(e.start, "Start"), frist: datum(e.frist, "Frist"),
    umgesetztAm: status === "umgesetzt" ? (datum(e.umgesetztAm, "Umgesetzt am") || new Date().toISOString().slice(0, 10)) : datum(e.umgesetztAm, "Umgesetzt am"),
    einsparung: zahl(e.einsparung, "Erwartete Einsparung"), kosten: zahl(e.kosten, "Kosten"),
    notiz: text(e.notiz, 2000)
  };
}
function darfPlanen(req, res) {
  if (!darfSchreiben(req)) {
    res.status(403).json({ fehler: "Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen." });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------
// 6. Assistant IA (Claude) – lecture seule
// ---------------------------------------------------------------------
async function produktionJahr(jahr) {
  const { aktuell } = await produktion(jahr);
  if (!aktuell.length) return { jahr, hinweis: `Keine Daten für ${jahr}.` };
  const summe = (k) => aktuell.reduce((s, r) => s + (r[k] || 0), 0);
  const gesamt = summe("gesamt");
  const sortiert = [...aktuell].sort((a, b) => b.gesamt - a.gesamt);
  const pct = (v) => Math.round((v / gesamt) * 1000) / 10;
  return {
    jahr,
    monate_mit_daten: aktuell.length,
    summe: { presse_1: summe("presse1"), presse_2: summe("presse2"), ubc: summe("ubc"), gesamt },
    anteil_prozent: { presse_1: pct(summe("presse1")), presse_2: pct(summe("presse2")), ubc: pct(summe("ubc")) },
    durchschnitt_pro_monat: Math.round(gesamt / aktuell.length),
    staerkster_monat: { monat: sortiert[0].Monatname, gesamt: sortiert[0].gesamt },
    schwaechster_monat: { monat: sortiert.at(-1).Monatname, gesamt: sortiert.at(-1).gesamt },
    monate: aktuell.map(r => ({ monat: r.Monatname, presse_1: r.presse1, presse_2: r.presse2, ubc: r.ubc, gesamt: r.gesamt, abschaum_bewegungen: r.abschaum }))
  };
}

const jahrParam = { type: "object", properties: { jahr: { type: "integer", description: "z. B. 2026" } }, required: ["jahr"] };
const WERKZEUGE = [
  { name: "verfuegbare_jahre", description: "Gibt die Jahre zurück, für die Produktionsdaten vorhanden sind.",
    input_schema: { type: "object", properties: {} }, run: () => jahre() },
  { name: "produktion_jahr", description: "Monatswerte und fertig berechnete Kennzahlen (Summen, Anteile, Durchschnitt, stärkster/schwächster Monat) " +
      "der Produktion für ein Jahr. Für fast alle Fragen zur Produktion zuerst dieses Werkzeug benutzen.",
    input_schema: jahrParam, run: (a) => produktionJahr(parseInt(a.jahr, 10)) },
  { name: "energie_jahr", description: "Monatswerte der Tabelle SEUWerte (Energieverbrauch, verarbeitete Menge und spezifischer Verbrauch " +
      "je Anlage: Presse I, Presse II, UBC-Aufbereitung, ME) für ein Jahr.",
    input_schema: jahrParam, run: async (a) => (await energie(parseInt(a.jahr, 10))).aktuell },
  { name: "seu_kpi_jahr", description: "KPI der wesentlichen Energieeinsätze (Tabelle KeyPerformanceIndicatorsMonth, Typen aus KPIType, " +
      "Namen aus SignificantEnergyUsers) für ein Jahr und das Vorjahr: je Zeile SEU, Monat, KPI-Typ, Zähler, Nenner, KPI, Prozent.",
    input_schema: jahrParam, run: async (a) => {
      const d = await kpiDaten(parseInt(a.jahr, 10), "monat");
      const typ = Object.fromEntries(d.typen.map(t => [t.id, t.name])), seu = Object.fromEntries(d.seus.map(s => [s.id, s.name]));
      return d.zeilen.map(z => ({ ...z, typ: typ[z.typ] ?? z.typ, seu: seu[z.seu] ?? z.seu }));
    } },
  { name: "massnahmen", description: "Liste der Energieeinsparmaßnahmen (Maßnahmenplan): Titel, Anlage (P1, P2, UB, ME, ST = Standort, SO = sonstige), " +
      "Status (geplant, umsetzung, umgesetzt, abgebrochen), Priorität, Verantwortlich, Frist, umgesetzt am, erwartete Einsparung je Jahr.",
    input_schema: { type: "object", properties: {} }, run: () => massnahmenLesen() },
  { name: "sql_lesen", description: "Führt eine SELECT-Abfrage (T-SQL, SQL Server) aus. Nur Lesen. Nur verwenden, wenn produktion_jahr nicht reicht.",
    input_schema: { type: "object", properties: { abfrage: { type: "string" } }, required: ["abfrage"] },
    run: (a, abfragen) => { abfragen.push(a.abfrage); return sqlLesen(a.abfrage); } },
  { name: "tabellen_auflisten", description: "Listet alle Tabellen der Datenbank MRS_BI.",
    input_schema: { type: "object", properties: {} }, run: () => tabellenListe() },
  { name: "tabelle_beschreiben", description: "Zeigt die Spalten einer Tabelle.",
    input_schema: { type: "object", properties: { tabelle: { type: "string" } }, required: ["tabelle"] }, run: (a) => tabelleBeschreiben(a.tabelle) },
  { name: "tabelle_auswerten", description: "Fertige Kennzahlen einer BELIEBIGEN Tabelle: Zeilenzahl sowie Summe, Durchschnitt, Minimum und Maximum je Zahlenspalte, " +
      "dazu die Werte je Monat (wenn ein Jahr angegeben ist) bzw. je Jahr (ohne Jahr) und dieselben Monate des Vorjahres. Die Jahr-/Monats- oder Datumsspalte wird " +
      "automatisch erkannt. Für Summen, Entwicklung, stärksten/schwächsten Monat, Anteile oder Vorjahresvergleich einer Tabelle zuerst dieses Werkzeug benutzen.",
    input_schema: { type: "object", properties: {
      tabelle: { type: "string", description: "z. B. dbo.SEUWerte" }, jahr: { type: "integer" }, monat: { type: "integer", description: "1 bis 12, optional" },
      nur_verbrauch: { type: "boolean", description: "true = nur Verbrauchs- und Kostenspalten" } }, required: ["tabelle"] },
    run: (a) => tabellenUebersicht(a.tabelle, zahlParam(a.jahr, 1900, 2100), zahlParam(a.monat, 1, 12), !!a.nur_verbrauch) },
  { name: "tabelle_zeilen", description: "Die neuesten Zeilen einer Tabelle (höchstens 50), optional gefiltert nach Jahr und Monat, mit Gesamtzahl und vorhandenen Jahren.",
    input_schema: { type: "object", properties: { tabelle: { type: "string" }, anzahl: { type: "integer", description: "Standard 10, höchstens 50" },
      jahr: { type: "integer" }, monat: { type: "integer" } }, required: ["tabelle"] },
    run: async (a) => {
      const d = await tabellenVorschau(a.tabelle, Math.min(50, Math.max(1, parseInt(a.anzahl, 10) || 10)), zahlParam(a.jahr, 1900, 2100), zahlParam(a.monat, 1, 12));
      return { tabelle: d.tabelle, zeilen_gesamt: d.zeilen_gesamt, zeitspalten: d.zeit, jahre: d.jahre, zeilen: d.zeilen };
    } },
  { name: "verbrauchs_tabellen", description: "Listet alle Tabellen mit Verbrauchs- oder Kostenspalten (Strom, Gas, Erdgas, Wasser, Energie, Kosten …), " +
      "jeweils mit diesen Spalten und den vorhandenen Jahren.",
    input_schema: { type: "object", properties: {} }, run: () => verbrauchsTabellen() },
  { name: "wartung_stoerungen", description: "Wartungspläne (Anlage, Aufgabe, Intervall, zuletzt, nächste Fälligkeit, Verantwortlich, Historie) und Störungen " +
      "(Anlage, Stillstand oder eingeschränkt, Beginn, Ende, offen, Dauer in Stunden, Ursache, Behebung) aus der Anwendung.",
    input_schema: { type: "object", properties: {} }, run: () => {
      const w = wartungKompat(), namen = Object.fromEntries(anlagenLesen().map(x => [x.id, x.name]));
      return {
        heute: heuteISO(),
        plaene: w.plaene.map(p => ({ ...p, anlage: namen[p.anlage] ?? p.anlage, naechste: wNaechste(p), historie: (p.historie || []).slice(0, 10) })),
        stoerungen: w.stoerungen.slice(0, 200).map(x => ({ ...x, anlage: namen[x.anlage] ?? x.anlage, offen: !x.ende,
          dauer_stunden: Math.round(((x.ende ? new Date(x.ende) : new Date()) - new Date(x.beginn)) / 36000) / 100 }))
      };
    } },
  { name: "werksplan", description: "Hallen und Anlagen des Standorts (Werksplan 3D): Name, Typ, Halle, verknüpfte Energiedaten (SEU P1/P2/UB/ME), " +
      "Beschreibung, technische Daten, Notizen, Namen der hinterlegten Dokumente, Links und Live-Datenquelle.",
    input_schema: { type: "object", properties: {} }, run: () => anlagenLesen().map(a => ({
      id: a.id, name: a.name, typ: a.typ, halle: a.halle, seu: a.seu, beschreibung: a.beschreibung, daten: a.daten, notizen: a.notizen,
      dokumente: (a.dokumente || []).map(d => d.name), links: (a.links || []).map(l => l.titel || l.url), live_tabelle: a.live?.tabelle ?? null })) },
  { name: "monatskommentare", description: "Gespeicherte Monatskommentare für die Geschäftsführung (Schlüssel JJJJ-MM, Text, Verfasser, Datum).",
    input_schema: { type: "object", properties: {} }, run: () => kommentareLesen() },
  { name: "energie_einstellungen", description: "Energie-Einstellungen der Anwendung: Basisjahr, Ziel (EnPI-Verbesserung in %), CO₂-Faktor (kg je Einheit), Energiepreis (€ je Einheit).",
    input_schema: { type: "object", properties: {} }, run: () => einstellungenLesen().energie || {} },
  { name: "energiekosten", description: "Energiekosten je Energieträger (Strom, Gas, Erdgas …) und Monat, automatisch aus allen Verbrauchs- und Kostentabellen der Datenbank, " +
      "für ein Jahr und das Vorjahr: Verbrauch, Kosten in €, Quelle (Tabelle und Spalten), dazu die verarbeitete Menge je Monat (ProduktionMonat, Einheit mengeEinheit) für Kosten je Tonne.",
    input_schema: jahrParam, run: (a) => kostenDaten(parseInt(a.jahr, 10)) }
];

const systemPrompt = (jahr) => `Du bist der Datenassistent der Produktion der Firma ${FIRMA} (${APP_UNTERTITEL}).
Heute ist der ${new Date().toLocaleDateString("de-DE")}. In der Oberfläche ist das Jahr ${jahr} gewählt:
Wenn die Frage kein Jahr nennt, beziehe dich auf ${jahr}.

Wichtigste Tabelle: dbo.ProduktionMonat, eine Zeile pro Monat.
- Presse I, Presse II: Durchsatz der zwei Pressen
- UBC: Input der Dosen-Aufbereitung (Used Beverage Cans)
- Gesamt = Presse I + Presse II + UBC
- Arbeitstage werden nicht gepflegt (0 oder leer): keine Werte pro Arbeitstag berechnen.
- Die Einheit ist nicht hinterlegt (vermutlich kg).
Spaltennamen für SQL: [Jahr], [Monat], [Monatname], [Durchsatz Presse I], [Durchsatz Presse II],
[Input UBC-Aufbereitung], [Material verarbeitet gesamt], [Menge Bewegungen Abschaum].

Energie: Tabelle dbo.SEUWerte (SEU = wesentliche Energieeinsätze nach ISO 50001), eine Zeile pro Monat.
- Präfixe: P1 = Presse I, P2 = Presse II, UB = UBC-Aufbereitung, ME = weitere Anlage mit Betriebsstunden.
- *_Verbrauch = Energieverbrauch, *_Verarbeitung = verarbeitete Menge, *_Wert = spezifischer Verbrauch (Verbrauch je Menge).
- ME_Stunden, ME_ProTonne, ME_ProStunde, ME_ProTonneGesamtmenge, ME_Wert: Kennzahlen der Anlage ME.
- Der Monatsname heißt in dieser Tabelle [Manatname] (Schreibfehler in der Datenbank).
- Einheiten sind nicht hinterlegt (vermutlich kWh und Tonnen).
Energiekennzahlen (ISO 50001 / ISO 50006):
- EnPI über mehrere Monate IMMER gewichtet: Summe Verbrauch ÷ Summe Verarbeitung (ME: ÷ Summe ME_Stunden, Standort: ÷ Summe Gesamtmenge),
  nie den Mittelwert der Monatswerte *_Wert bilden.
- SEU-Bewertung: Anlagen nach Verbrauch sortieren; die Anlagen bis ca. 80 % kumuliertem Anteil sind wesentliche Energieeinsätze.
- Vergleich mit einem Basisjahr immer über die gleichen Monate. Ein sinkender EnPI ist eine Verbesserung.
- Baseline-Modell: lineare Regression Verbrauch = a + b × Verarbeitung über die Monate des Basisjahres (a = Grundlast);
  Einsparung = erwarteter − tatsächlicher Verbrauch, CUSUM = kumulierte Einsparung. R² unter 0,75 als eingeschränkt belastbar nennen.
SEU-KPI: Tabellen dbo.KeyPerformanceIndicatorsMonth (Monatswerte) und dbo.KeyPerformanceIndicators, Spalten
SignificantEnergyUsersID, Jahr, Monat, Manatname, Zaehler, Nenner, KPITyp, KPI, Prozent; Namen der KPI-Typen in dbo.KPIType (KPITypeID, Bezeichnung).
Für Fragen dazu zuerst seu_kpi_jahr benutzen. KPI über mehrere Monate gewichtet: Summe Zaehler ÷ Summe Nenner.
Die Datenbank enthält weitere Tabellen: bei Fragen dazu zuerst tabellen_auflisten und tabelle_beschreiben benutzen.

Regeln:
- Benutze IMMER zuerst ein Werkzeug, bevor du Zahlen nennst. Erfinde niemals Zahlen.
- Übernimm fertig berechnete Kennzahlen aus produktion_jahr, statt selbst zu rechnen.
- Antworte auf Deutsch, kurz und klar. Zahlen im deutschen Format (1.234.567).
- Gliedere längere Antworten mit Zwischenüberschriften („### Titel“), kurzen Absätzen und Aufzählungen mit "- ". Die Antwort darf so ausführlich sein, wie die Frage es verlangt.
- Für Verläufe, Vergleiche, Anteile, Ranglisten und mehrere Zahlen nutze das Werkzeug „darstellen“ (Liniendiagramm, Balken, gestapelte Balken, Kreis, Tabelle, Kennzahlen). Es wird unter der Antwort angezeigt; im Text erklärst du dann, was man sieht und was daraus folgt. Bis zu sechs Darstellungen je Antwort.
- Für Ursachen ("warum") vergleiche die Quellen mit ihrem Durchschnitt und sag klar, was die Daten zeigen und was nicht.
- Wenn die Daten eine Frage nicht beantworten können, sag das ehrlich.
- Nenne in der Antwort KEINE Datenbank-, Tabellen-, Spalten- oder Werkzeugnamen (also nicht MRS_BI, SEUWerte, ProduktionMonat, P1_Verbrauch …).
  Sprich von Produktionsdaten, Energiedaten, Verbrauchsdaten, Kosten, Wartungsdaten usw. und nenne Anlagen mit ihrem Namen (Presse I, UBC-Aufbereitung …).
  Nur wenn ausdrücklich nach einer Tabelle gefragt wird, darfst du ihren Namen nennen.
- Du heißt „${KI_NAME}“ und bist der persönliche KI-Guide von ${FIRMA}. Sag nie, welches KI-Modell oder welcher Anbieter du bist.

Fragen zu ALLEN Tabellen und zur Anwendung:
- Tabellenname unklar: zuerst tabellen_auflisten (oder verbrauchs_tabellen für Verbrauch und Kosten), dann tabelle_beschreiben.
- Zahlen einer Tabelle (Summen, Monate, Vorjahr, Maximum, Anteile): zuerst tabelle_auswerten; einzelne Zeilen: tabelle_zeilen; sql_lesen nur, wenn das nicht reicht.
- Hat eine Tabelle für das gewählte Jahr keine Daten, sag das und nimm das neueste vorhandene Jahr.
- Strom, Gas, Erdgas, Wasser, Kosten: zuerst verbrauchs_tabellen, dann tabelle_auswerten mit nur_verbrauch = true.
- Wartung, Störungen, Stillstand, Reparaturzeit: wartung_stoerungen. Hallen, Anlagen, Dokumente: werksplan.
- Monatskommentar: monatskommentare. Basisjahr, Ziel, Preis, CO₂-Faktor: energie_einstellungen.
- Energiekosten, Preis je kWh, Kosten je Tonne, Kostenanteile je Energieträger: energiekosten. Kosten je Tonne = Kosten ÷ (Menge in kg ÷ 1000), wenn mengeEinheit "kg" ist.
  Vergleiche mit dem Vorjahr immer über die gleichen Monate.
- Mittlere Reparaturzeit (MTTR) = Durchschnitt der Dauer behobener Störungen. Stillstandsstunden nur aus Störungen mit Auswirkung „stillstand“.`;


// ---------------------------------------------------------------------
// KI-Assistent : outils supplémentaires (compteurs, CO₂, centres de coûts, courbes de charge, ISO 50001, situation,
// journal, état du système), Firmenwissen et avis des utilisateurs
// ---------------------------------------------------------------------
const KI_WISSEN_DATEI = path.join(DATEN, "ki-wissen.json"), KI_FEEDBACK_DATEI = path.join(DATEN, "ki-feedback.json");
const jsonLesen = (datei, leer) => { try { return JSON.parse(fs.readFileSync(datei, "utf8")); } catch (err) { if (err.code === "ENOENT") return leer; throw new Error(`${path.basename(datei)} ist beschädigt: ${err.message}`); } };
const jsonSchreiben = (datei, d) => { const tmp = datei + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(d, null, 2), "utf8"); fs.renameSync(tmp, datei); };
const kiWissen = () => jsonLesen(KI_WISSEN_DATEI, []);

function aenderungenLesen(q = {}) {
  const datei = path.join(DATEN, "aenderungen.log");
  if (!fs.existsSync(datei)) return { eintraege: [], benutzer: [], aktionen: [], gesamt: 0, gekuerzt: false };
  const groesse = fs.statSync(datei).size, max = 20 * 1024 * 1024, fd = fs.openSync(datei, "r");
  const puffer = Buffer.alloc(Math.min(groesse, max));
  fs.readSync(fd, puffer, 0, puffer.length, groesse - puffer.length); fs.closeSync(fd);
  const alle = [];
  for (const z of puffer.toString("utf8").split("\n")) { if (!z.trim()) continue; try { alle.push(JSON.parse(z)); } catch { /* ligne coupée */ } }
  const von = String(q.von || ""), bis = String(q.bis || ""), such = String(q.q || "").toLowerCase();
  const gefiltert = alle.filter(e => (!von || e.zeit >= von) && (!bis || e.zeit.slice(0, 10) <= bis) && (!q.wer || e.wer === q.wer) && (!q.aktion || e.aktion === q.aktion)
    && (!such || JSON.stringify(e).toLowerCase().includes(such))).reverse();
  const limit = Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 1000));
  return { eintraege: gefiltert.slice(0, limit), gesamt: gefiltert.length, gekuerzt: groesse > max,
           benutzer: [...new Set(alle.map(e => e.wer).filter(Boolean))].sort(), aktionen: [...new Set(alle.map(e => e.aktion).filter(Boolean))].sort() };
}

async function kiZaehler(jahr) {
  const { zaehler, ablesungen } = zaehlerLesen(), werte = await zaehlerWerte(jahr);
  const summe = (m) => (m?.some(v => v != null) ? m.reduce((s, v) => s + (v ?? 0), 0) : null);
  return zaehler.map(z => {
    const kinder = zaehler.filter(k => k.eltern === z.id), j = summe(werte[z.id]?.monate);
    const sk = kinder.length ? kinder.reduce((s, k) => s + (summe(werte[k.id]?.monate) || 0), 0) : null;
    const letzte = ablesungen.filter(a => a.zaehler === z.id).sort((a, b) => b.zeit.localeCompare(a.zeit))[0];
    return { name: z.name, kurz: z.kurz, einheit: z.einheit, traeger: z.traeger, quelle: z.quelle, formel: z.formel || undefined,
      uebergeordnet: zaehler.find(x => x.id === z.eltern)?.name || null, jahresverbrauch: j, monate: werte[z.id]?.monate, fehler: werte[z.id]?.fehler,
      bilanz: kinder.length ? { unterzaehler: kinder.map(k => k.name), summeUnterzaehler: sk, differenz: j != null ? j - sk : null, anteil: j ? (j - sk) / j : null } : undefined,
      letzteAblesung: letzte ? { zeit: letzte.zeit, stand: letzte.stand, von: letzte.wer } : undefined };
  });
}

async function kiCo2(jahr) {
  const kd = await kostenDaten(jahr), eigene = einstellungenLesen().co2?.faktoren || {};
  const letzter = Math.max(0, ...Array.from({ length: 12 }, (_, i) => i + 1).filter(m => kd.traeger.some(t => t.aktuell[m - 1]?.verbrauch != null)));
  const scope = (n) => (/strom|fernw/i.test(n) ? 2 : /gas|heiz|diesel|propan|öl/i.test(n) ? 1 : null);
  // Scope 2 (Strom, Fernwärme) n'est plus compté dans la CO₂-Bilanz (demande MRS)
  const traeger = kd.traeger.filter(t => scope(t.name) !== 2).map(t => {
    const f = co2Faktor(t.name, t.einheit, eigene);
    const t_ = (arr) => arr.slice(0, letzter).reduce((s, x) => s + (f != null && x?.verbrauch != null ? (x.verbrauch * f) / 1000 : 0), 0);
    return { name: t.name, einheit: t.einheit, scope: scope(t.name), faktor_kg_je_einheit: f, faktorQuelle: eigene[t.name] != null ? "eingetragen" : f != null ? "Richtwert" : "kein Faktor",
      tonnen: f != null ? t_(t.aktuell) : null, tonnenVorjahrGleicheMonate: f != null ? t_(t.vorjahr) : null };
  });
  const tonnenProd = kd.produktion.aktuell.slice(0, letzter).reduce((s, v) => s + (v || 0), 0) / (kd.mengeEinheit === "t" ? 1 : 1000);
  const gesamt = traeger.reduce((s, t) => s + (t.tonnen || 0), 0);
  return { jahr, bisMonat: letzter, gesamtTonnen: gesamt, vorjahrGleicheMonateTonnen: traeger.reduce((s, t) => s + (t.tonnenVorjahrGleicheMonate || 0), 0),
    scope1: traeger.filter(t => t.scope === 1).reduce((s, t) => s + (t.tonnen || 0), 0), hinweis: "Nur Scope 1 (eigene Verbrennung). Strom und Fernwärme (Scope 2) sind in der CO₂-Bilanz nicht enthalten.",
    nichtEnthalten: kd.traeger.filter(t => scope(t.name) === 2).map(t => t.name),
    kgJeTonneProduktion: tonnenProd ? (gesamt * 1000) / tonnenProd : null, traeger };
}

async function kiKostenstellen(jahr) {
  const kd = await kostenDaten(jahr), en = await energie(jahr), anlagen = anlagenLesen();
  const strom = kd.traeger.find(t => /strom/i.test(t.name)), k = strom?.einheit === "MWh" ? 1000 : 1;
  const basis = (() => { let ko = 0, v = 0; for (const x of strom?.aktuell || []) if (x?.kosten != null && x?.verbrauch) { ko += x.kosten; v += x.verbrauch * k; } return v ? ko / v : einstellungenLesen().energie?.preis ?? null; })();
  const preis = (m) => { const x = strom?.aktuell?.[m - 1]; return x?.kosten != null && x?.verbrauch ? x.kosten / (x.verbrauch * k) : basis; };
  const ks = new Map();
  for (const seu of SEU_DEF_SERVER) {
    const a = anlagen.find(x => x.seu === seu), h = a?.halle ? anlagen.find(x => x.id === a.halle) : null;
    const name = a?.kostenstelle || h?.kostenstelle || h?.name || a?.name || seu;
    const e = ks.get(name) || { kostenstelle: name, anlagen: [], kwh: 0, kosten: 0 };
    e.anlagen.push(a?.name || seu);
    for (const r of en.aktuell) { const v = Number(r[SEU_SPALTE[seu]]) || 0, p = preis(r.Monat); e.kwh += v; if (p != null) e.kosten += v * p; }
    ks.set(name, e);
  }
  const monate = new Set(en.aktuell.map(r => r.Monat));
  const gesamt = kd.traeger.reduce((s, t) => s + t.aktuell.reduce((x, v, i) => x + (monate.has(i + 1) && v?.kosten != null ? v.kosten : 0), 0), 0);
  const direkt = [...ks.values()].reduce((s, e) => s + e.kosten, 0);
  return { jahr, strompreisJeKwh: basis, kostenstellen: [...ks.values()], energiekostenGesamt: gesamt, gemeinkosten: Math.max(0, gesamt - direkt),
    hinweis: "Direkte Kosten = gemessener Verbrauch der Anlagen × Strompreis des Monats; Gemeinkosten = übrige Energiekosten." };
}

async function kiLastgang(a) {
  const { reihen } = await lastQuellen();
  const liste = reihen.map(r => ({ id: r.id, name: r.wert, art: r.art, einheit: r.einheit, daten: `${r.von.slice(0, 10)} bis ${r.bis.slice(0, 10)}`, gruppen: r.gruppenWerte?.slice(0, 20) }));
  if (!a.messreihe) return { messreihen: liste, hinweis: "Für eine Auswertung messreihe (id oder Name), von und bis angeben." };
  const r = reihen.find(x => x.id === a.messreihe) || reihen.find(x => x.wert.toLowerCase().includes(String(a.messreihe).toLowerCase()));
  if (!r) return { fehler: "Messreihe nicht gefunden.", messreihen: liste };
  const bis = a.bis || r.bis.slice(0, 10), von = a.von || new Date(new Date(bis) - 29 * 86400000).toISOString().slice(0, 10);
  const d = await lastDaten(r.id, a.gruppe ?? r.gruppenWerte?.[0] ?? null, von, bis);
  const p = d.punkte.filter(x => x.p != null), s = p.map(x => x.p).sort((x, y) => y - x);
  if (!p.length) return { messreihe: r.wert, von, bis, hinweis: "Keine Werte im Zeitraum." };
  const max = p.reduce((m, x) => (x.p > m.p ? x : m)), energie = d.punkte.reduce((x, y) => x + (y.e || 0), 0);
  const nacht = d.punkte.filter(x => x.e && (Number(x.t.slice(11, 13)) >= 22 || Number(x.t.slice(11, 13)) < 6)).reduce((x, y) => x + y.e, 0);
  const we = d.punkte.filter(x => x.e && [0, 6].includes(new Date(`${x.t.slice(0, 10)}T12:00:00`).getDay())).reduce((x, y) => x + y.e, 0);
  const tage = new Map(); for (const x of p) { const k = x.t.slice(0, 10); if (!tage.has(k) || x.p > tage.get(k).p) tage.set(k, x); }
  return { messreihe: r.wert, art: r.art, einheit: r.einheit, von, bis, rasterMinuten: d.raster, energie, spitze: { wert: max.p, zeit: max.t },
    grundlast5Prozent: s[Math.floor(s.length * 0.95)], mittel: s.reduce((x, y) => x + y, 0) / s.length,
    anteilNacht: energie ? nacht / energie : null, anteilWochenende: energie ? we / energie : null,
    groessteTagesspitzen: [...tage.values()].sort((x, y) => y.p - x.p).slice(0, 5).map(x => ({ zeit: x.t, wert: x.p })) };
}

const KI_ZUSATZ_WERKZEUGE = [
  { name: "aktuelle_lage", label: "Warnungen und Lage", description: "Aktuelle Lage wie im Cockpit: berechnete Warnungen (kritisch, Warnung, Hinweis), offene und überfällige Maßnahmen, Kennzahlen, letzter Monatskommentar.",
    input_schema: { type: "object", properties: {} }, run: async () => { const l = await lageBerechnen(); return { jahr: l.jahr, warnungen: l.warnungen, massnahmen: l.massnahmen, kommentar: l.kommentar }; } },
  { name: "zaehler_bilanz", label: "Zähler & Bilanz", description: "Zählerstruktur (Haupt- und Unterzähler), Jahres- und Monatsverbrauch je Zähler, Bilanz (Differenz Hauptzähler minus Unterzähler), virtuelle Zähler mit Formel, letzte manuelle Ablesung.",
    input_schema: jahrParam, run: (a) => kiZaehler(parseInt(a.jahr, 10)) },
  { name: "co2_bilanz", label: "CO₂-Bilanz", description: "CO₂-Emissionen (nur Scope 1: Brennstoffe; Strom und Fernwärme nicht enthalten) je Energieträger, Vergleich mit den gleichen Monaten des Vorjahres, kg CO₂ je verarbeiteter Tonne, verwendete Faktoren.",
    input_schema: jahrParam, run: (a) => kiCo2(parseInt(a.jahr, 10)) },
  { name: "kostenstellen", label: "Kostenstellen", description: "Energiekosten je Kostenstelle (aus dem gemessenen Verbrauch der Anlagen und dem Strompreis), Gemeinkosten, Strompreis je kWh.",
    input_schema: jahrParam, run: (a) => kiKostenstellen(parseInt(a.jahr, 10)) },
  { name: "lastgang", label: "Lastgang & Spitzen", description: "Viertelstunden- bzw. Stundenwerte von Zählern. Ohne messreihe: Liste der Messreihen. Mit messreihe (id oder Teil des Namens), von, bis (JJJJ-MM-TT, höchstens 366 Tage) und optional gruppe: Energie, Spitzenleistung mit Zeitpunkt, Grundlast, Mittel, Anteil Nacht und Wochenende, größte Tagesspitzen.",
    input_schema: { type: "object", properties: { messreihe: { type: "string" }, von: { type: "string" }, bis: { type: "string" }, gruppe: { type: "string" } } }, run: (a) => kiLastgang(a) },
  { name: "spitzenlast_ueberwachung", label: "Lastspitzen live", description: "Eingestellte Grenzwerte, Leistungspreise und der aktuelle Stand der Spitzenlast-Überwachung (über Grenzwert, über 90 %, im Rahmen).",
    input_schema: { type: "object", properties: {} }, run: () => ({ einstellungen: einstellungenLesen().spitzen || {}, status: [...spitzenStatus.values()] }) },
  { name: "handbuch", label: "Handbuch", description: "Durchsucht das Handbuch der Software: Bedienung jeder Seite Schritt für Schritt mit Menüweg, Tipps, häufigen Fragen und Begriffen. Für alle Fragen zur Bedienung („wie geht …“, „wo finde ich …“, „was bedeutet …“).",
    input_schema: { type: "object", properties: { frage: { type: "string", description: "Die Frage oder die Suchbegriffe" } }, required: ["frage"] }, run: (a) => handbuchSuchen(a.frage) },
  { name: "anlagen_verfuegbarkeit", label: "Verfügbarkeit & Ausfall", description: "Verknüpfung Produktion × Energie × Instandhaltung je Produktionsanlage (Presse I, Presse II, UBC-Aufbereitung, ME) und Monat: Stillstandsstunden, Verfügbarkeit (gegen geplante Betriebszeit), geschätzter Produktionsausfall in Tonnen (und Euro, falls ein Wert je Tonne hinterlegt ist), Energieverbrauch, verarbeitete Menge, EnPI, Instandhaltungskosten und Kosten je Tonne. Für Fragen zu Ausfallzeiten, Verfügbarkeit, Produktionsverlust oder dem Einfluss von Stillständen auf den EnPI.",
    input_schema: jahrParam, run: (a) => ihProduktion(parseInt(a.jahr, 10) || new Date().getFullYear()) },
  { name: "instandhaltung", label: "Instandhaltung", description: "Instandhaltung: Anlagen, Wartungspläne, Wartungsaufträge (Status, überfällig, Ergebnis, Kosten), Störungen (Auswirkung, Stillstandsstunden, Ursache, Wiederholstörungen), Ersatzteile (Bestand, Mindestbestand), Jahresauswertung (Termintreue, MTTR, Stillstand, Kosten je Anlage) und offene Datenqualitäts-Punkte. Testdaten sind ausgeschlossen.",
    input_schema: { type: "object", properties: {} }, run: () => { const d = ihLesen(), heute = tagISO(), name = (id) => d.anlagen.find(a => a.id === id)?.name || "?", person = (l) => benutzerLesen().find(b => b.login === l)?.name || l || null;
      return { heute, kennzahlen: ihKennzahlen(d),
        anlagen: d.anlagen.map(a => ({ name: a.name, assetId: a.assetId || null, gruppe: a.gruppe, bereich: a.bereich, kritikalitaet: a.kritikalitaet, status: a.status, verantwortlich: person(a.verantwortlich), zaehlerstand: a.zaehlerstand })),
        plaene: d.plaene.map(p => ({ titel: p.titel, anlage: name(p.anlage), ausloeser: p.ausloeser, intervall: p.intervall, einheit: p.einheit, terminlogik: p.terminlogik, naechsteFaelligkeit: p.naechsteFaelligkeit, naechsterZaehlerstand: p.naechsterZaehlerstand, aktiv: p.aktiv, letzteDurchfuehrung: p.letzteDurchfuehrung })),
        stoerungen: ohneSt(d.stoerungen).slice(-200).map(x => ({ nummer: x.nummer, titel: x.titel, anlage: name(x.anlage), gemeldet: x.gemeldetAm, auswirkung: x.produktionsauswirkung, art: x.stoerungsart, status: x.status,
          wiederholstoerung: !!x.wiederholstoerung, ursache: x.ursache || null, ursachenkategorie: x.ursachenkategorie || null, stillstandStunden: x.stillstand ? Math.round((stunden(x.ausfallBeginn || x.gemeldetAm, x.wiederinbetriebnahme || new Date().toISOString()) || 0) * 10) / 10 : 0 })),
        ersatzteile: (d.teile || []).filter(t => t.aktiv !== false).map(t => ({ artikel: t.artikelnummer, bezeichnung: t.bezeichnung, bestand: t.bestand || 0, mindestbestand: t.mindestbestand || 0, unterMindest: (t.bestand || 0) <= (t.mindestbestand || 0), lieferant: t.lieferant || null, preis: t.preis })),
        auswertungJahr: (({ monate, proAnlage, ...rest }) => ({ ...rest, proAnlage: proAnlage.slice(0, 15).map(x => ({ ...x, anlage: name(x.anlage) })) }))(ihAuswertung(d, new Date().getFullYear())),
        datenqualitaet: ihDatenqualitaet(d).slice(0, 40).map(x => `${x.schwere}: ${x.text}`),
        auftraege: ohneTest(d.auftraege).slice(-300).map(a => ({ nummer: a.nummer, titel: a.titel, anlage: name(a.anlage), art: a.art, prioritaet: a.prioritaet, status: a.status, faelligAm: a.faelligAm, ueberfaelligTage: IH_OFFEN.includes(a.status) && ihFrist(a) < heute ? tageZwischen(ihFrist(a), heute) : 0,
          verantwortlich: person(a.verantwortlich), bearbeiter: person(a.bearbeiter), ende: a.ende || null, ergebnis: a.ergebnis || null, betriebsbereit: a.betriebsbereit || null, kosten: (a.materialkosten || 0) + (a.fremdkosten || 0) || null, arbeitszeit: a.arbeitszeit || null })) }; } },
  { name: "iso50001", label: "ISO 50001", description: "Stand des Energiemanagementsystems: Bewertung der Anforderungen (erfüllt, teilweise, offen) mit Feststellungen, Energiepolitik, Energieziele, Dokumente mit Prüfterminen, letzte Managementbewertung.",
    input_schema: { type: "object", properties: {} }, run: () => { const d = isoLesen(); const st = Object.values(d.anforderungen);
      return { ...d, zusammenfassung: { erfuellt: st.filter(x => x.status === "erfuellt").length, teilweise: st.filter(x => x.status === "teilweise").length, offenOderNichtBewertet: 26 - st.filter(x => ["erfuellt", "teilweise", "nicht_relevant"].includes(x.status)).length } }; } },
  { name: "aenderungsprotokoll", label: "Änderungsprotokoll", nur: "schreiben", description: "Wer hat wann was geändert (Daten, Einstellungen, Maßnahmen, Zähler, Benutzer). Filter: von, bis (JJJJ-MM-TT), wer (Anmeldename), suche (Text). Höchstens 100 Einträge, neueste zuerst.",
    input_schema: { type: "object", properties: { von: { type: "string" }, bis: { type: "string" }, wer: { type: "string" }, suche: { type: "string" } } },
    run: (a) => { const d = aenderungenLesen({ von: a.von, bis: a.bis, wer: a.wer, q: a.suche, limit: 100 }); return { gesamt: d.gesamt, eintraege: d.eintraege }; } },
  { name: "systemzustand", label: "Systemzustand", nur: "admin", description: "Technischer Zustand der Software: Datenbank, Sicherung, Speicher, E-Mail, Aktualität der Daten, Fehlermeldungen, Administratoren, Server.",
    input_schema: { type: "object", properties: {} }, run: async () => { const z = await systemPruefen(); return { gesamt: z.gesamt, pruefungen: z.pruefungen, letzteFehler: z.fehler.slice(0, 10) }; } }
];

// mode d'emploi du logiciel (pour les questions « Comment … ? »)
const SOFTWARE_HILFE = `Instandhaltung (Menü Betrieb › Instandhaltung): Reiter Übersicht (Leitstand), Aufträge, Wartungspläne, Störungen, Anlagen, Ersatzteile, Auswertung, Kontrolle (Datenqualität, Monatsbericht), Import und Einstellungen (Admins).
Auftrag abschließen nur mit Bearbeiter, Beginn, Ende, Ergebnis, Befund und Betriebsbereitschaft; Abnahme durch eine zweite Person; Störung melden über die Kopfzeile oder den QR-Code der Anlage.
Aufbau der Software (Menü links, Gruppen):
- Start: „Mein Cockpit“ (persönliche Widgets, „Cockpit anpassen“), „Übersicht Produktion“, „KI-Assistent“.
- Energie analysieren: „Energie & EnPI“ (SEU, EnPI, Baseline, CUSUM, Prognose, Einstellungen für Basisjahr/Ziel/Preis), „Energiefluss“ (Sankey, kWh oder €), „Lastgang & Spitzen“ (Lastgang, Teppich, Dauerlinie, Tagesprofil, Spitzen, Grenzwert mit E-Mail-Warnung), „Zähler & Bilanz“ (Zählerbaum, virtuelle Zähler mit Formel wie HZ - P1, QR-Etiketten, Ablesungen).
- Kosten & CO₂: „Energiekosten“ (je Energieträger, Kosten je Tonne, Prognose, Witterungsbereinigung), „Kostenstellen“ (Kostenstelle im Werksplan je Anlage oder Halle eintragen), „CO₂-Bilanz“ (Emissionsfaktoren eintragen).
- Betrieb: „Warnungen“, „Wartung & Störungen“, „Werksplan 3D“ (Standort 3D und „Werksplan bearbeiten“ mit Dokumenten, QR, Papierkorb), „Mobile Erfassung“ (Handy: Zählerstand, Störung melden, auch offline), „Hallenmonitor“.
- Verbessern & ISO 50001: „ISO 50001“ (Einführung, Anforderungen bewerten, Politik, Ziele, Dokumente, Managementbewertung), „Maßnahmen“, „Energiebericht“ (Drucken/PDF), „Monatskommentar“.
- Daten: „Daten pflegen“ (Zeilen ändern, kopieren, löschen, viele Zeilen aus Excel einfügen), „Datenqualität“, „KPI-Abgleich“.
- Verwaltung: „Benutzer“ (Rollen Leser/Bearbeiter/Admin, Arbeitsbereich, Sicherung), „Systemzustand“, „Änderungsprotokoll“. Hilfe: „Handbuch“; „?“ oben rechts erklärt jede Seite; Strg+K sucht jede Seite.
- Benutzermenü (oben rechts): Passwort, E-Mail-Benachrichtigungen (Wochen-/Monatsbericht, kritische Auffälligkeiten, Fristen), Arbeitsbereich, Symbolfarben, App installieren.
Bei „Wie mache ich …?“-Fragen: kurz die Schritte nennen und den Menüweg angeben (z. B. „Energie analysieren › Zähler & Bilanz › Neuer Zähler“).`;

// niveaux de consommation de l'IA (réglage administrateur) : adapté aux comptes API à faible quota
const KI_MODI = {
  sparsam: { name: "Sparsam", maxTokens: 2500, runden: 8, verlauf: 10, textMax: 6000, ergebnisMax: 15000, fortsetzungen: 1, testPause: 25 },
  normal: { name: "Normal", maxTokens: 4000, runden: 15, verlauf: 20, textMax: 12000, ergebnisMax: 30000, fortsetzungen: 2, testPause: 8 },
  umfassend: { name: "Umfassend", maxTokens: 8000, runden: 25, verlauf: 40, textMax: 20000, ergebnisMax: 60000, fortsetzungen: 3, testPause: 2 }
};
const kiModus = () => KI_MODI[einstellungenLesen().ki?.modus] || KI_MODI.sparsam;
const warten = (ms) => new Promise(r => setTimeout(r, ms));
// appel à l'IA : en cas de limite de débit (429) ou de surcharge (529), attente puis nouvel essai (3 fois au plus)
async function kiAufruf(params, wiederholen = true) {
  for (let versuch = 0; ; versuch++) {
    try { return await claude.messages.create(params); }
    catch (err) {
      const status = err.status, wiederholbar = status === 429 || status === 529 || status === 503;
      if (!wiederholbar || versuch >= (wiederholen ? 3 : 0)) {
        if (status === 429) { const e = new Error("Das Kontingent des KI-Kontos ist für den Moment ausgeschöpft. Bitte in einer Minute erneut fragen."); e.status = 429; e.eigen429 = true; throw e; }
        throw err;
      }
      const ra = Number(err.headers?.["retry-after"] ?? err.headers?.get?.("retry-after"));
      const ms = Math.min(60000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : [5000, 15000, 30000][versuch]);
      console.error(`[Claude] ${status}: neuer Versuch in ${Math.round(ms / 1000)} s`);
      await warten(ms);
    }
  }
}

function kiFehlerText(err) {
  const m = String(err?.message || err || ""), st = err?.status;
  if (/credit balance/i.test(m)) return "Das Guthaben des Claude-Kontos ist aufgebraucht. Lösung: in console.anthropic.com unter Billing Guthaben aufladen.";
  if (st === 401 || /authentication|invalid x-api-key|invalid api key/i.test(m)) return "Der Claude-Schlüssel (ANTHROPIC_API_KEY) wird abgelehnt: ungültig, gelöscht oder kein API-Schlüssel. Lösung: in console.anthropic.com › API Keys einen neuen Schlüssel erstellen (beginnt mit sk-ant-api…), in die .env eintragen und den Dienst neu starten.";
  if (st === 403 || /permission/i.test(m)) return "Der Claude-Schlüssel hat keine Berechtigung für dieses Modell oder Konto. Lösung: Schlüssel und Modell (ANTHROPIC_MODEL) in der Konsole prüfen.";
  if (st === 404 || /not_found|model/i.test(m) && /not.*found|unknown/i.test(m)) return `Das Modell „${MODELL}“ ist unbekannt. Lösung: ANTHROPIC_MODEL in der .env korrigieren (z. B. claude-sonnet-5-5).`;
  if (st === 429 || err?.eigen429) return "Das Kontingent pro Minute des Claude-Kontos ist erreicht. Lösung: kurz warten; dauerhaft die Stufe „Sparsam“ wählen oder das Konto aufstufen.";
  if (/lokale KI|ollama|11434|ECONNREFUSED|fetch failed/i.test(m)) return `Die lokale KI (Ollama, ${OLLAMA_URL || "nicht eingerichtet"}) ist nicht erreichbar: ${m}. Lösung: Ollama starten, OLLAMA_HOST=0.0.0.0 setzen und extra_hosts im docker-compose.yml prüfen.`;
  if (/timeout|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(m)) return `Der KI-Dienst ist vom Server aus nicht erreichbar (${m}). Lösung: Internetverbindung und Firewall des Servers prüfen.`;
  return m || "Unbekannter Fehler.";
}

// présentation graphique jointe à la réponse (affichée sous le texte), commune à tous les fournisseurs
function darstellenWerkzeug(diagramme) {
  return { name: "darstellen", description: "Zeigt unter der Antwort ein Diagramm, eine Tabelle oder Kennzahlen an. art: linie | balken | gestapelt | kreis | tabelle | kennzahlen. " +
      "Für linie/balken/gestapelt: kategorien (x-Achse, z. B. Monate) und reihen [{name, werte}] mit gleich vielen Werten (null für fehlend). Für kreis: eine Reihe, kategorien = Namen der Anteile. " +
      "Für tabelle: spalten (Überschriften) und zeilen (Liste von Zeilen). Für kennzahlen: kennzahlen [{titel, wert, unter}]. Immer titel; einheit für Zahlen.",
    input_schema: { type: "object", required: ["art", "titel"], properties: {
      art: { type: "string", enum: ["linie", "balken", "gestapelt", "kreis", "tabelle", "kennzahlen"] }, titel: { type: "string" }, einheit: { type: "string" },
      kategorien: { type: "array", items: { type: "string" } }, reihen: { type: "array", items: { type: "object", properties: { name: { type: "string" }, werte: { type: "array", items: { type: ["number", "null"] } } } } },
      spalten: { type: "array", items: { type: "string" } }, zeilen: { type: "array", items: { type: "array", items: { type: ["string", "number", "null"] } } },
      kennzahlen: { type: "array", items: { type: "object", properties: { titel: { type: "string" }, wert: { type: "string" }, unter: { type: "string" } } } } } },
    run: (x) => {
      if (diagramme.length >= 6) throw new Error("Höchstens sechs Darstellungen je Antwort.");
      const t = (v, n) => String(v ?? "").slice(0, n);
      const d = { art: x.art, titel: t(x.titel, 160), einheit: t(x.einheit, 30) };
      if (["linie", "balken", "gestapelt", "kreis"].includes(x.art)) {
        d.kategorien = (x.kategorien || []).slice(0, 400).map(k => t(k, 60));
        d.reihen = (x.reihen || []).slice(0, 12).map(rh => ({ name: t(rh.name, 60), werte: (rh.werte || []).slice(0, 400).map(v => (Number.isFinite(Number(v)) && v !== null ? Number(v) : null)) }));
        if (!d.kategorien.length || !d.reihen.length) throw new Error("kategorien und reihen fehlen.");
      } else if (x.art === "tabelle") {
        d.spalten = (x.spalten || []).slice(0, 15).map(k => t(k, 60)); d.zeilen = (x.zeilen || []).slice(0, 300).map(z => (z || []).slice(0, 15).map(v => (typeof v === "number" ? v : t(v, 200))));
        if (!d.spalten.length) throw new Error("spalten fehlen.");
      } else if (x.art === "kennzahlen") {
        d.kennzahlen = (x.kennzahlen || []).slice(0, 8).map(k => ({ titel: t(k.titel, 60), wert: t(k.wert, 40), unter: t(k.unter, 120) }));
      } else throw new Error("Unbekannte Darstellungsart.");
      diagramme.push(d);
      return { ok: true, hinweis: "Die Darstellung wird unter der Antwort angezeigt." };
    } };
}

// recherche web via Perplexity (API compatible OpenAI) : informations externes actuelles, avec sources
//   PERPLEXITY_API_KEY, PERPLEXITY_MODEL (par défaut « sonar »). Seule la question de recherche part chez Perplexity.
const PERPLEXITY_KEY = env("PERPLEXITY_API_KEY") || null, PERPLEXITY_MODEL = env("PERPLEXITY_MODEL", "sonar");
function webRechercheWerkzeug(webQuellen) {
  return { name: "web_recherche", label: "Web-Recherche (Perplexity)",
    description: "Sucht aktuelle Informationen im Internet und liefert eine Zusammenfassung mit Quellen: Energiepreise und Marktentwicklung, Gesetze und Pflichten (EnEfG, EDL-G …), " +
      "Normen (ISO 50001), Förderprogramme (BAFA, KfW …), CO₂-Emissionsfaktoren, Kennwerte der Branche, Technik von Anlagen. " +
      "WICHTIG: In die Suchanfrage nur allgemeine Begriffe schreiben, niemals interne Zahlen, Namen von Personen oder vertrauliche Unternehmensdaten.",
    input_schema: { type: "object", required: ["anfrage"], properties: { anfrage: { type: "string", description: "allgemeine Suchfrage auf Deutsch, z. B. „Förderprogramme Abwärmenutzung Industrie Deutschland 2026“" } } },
    run: async ({ anfrage }) => {
      const r = await fetch(env("PERPLEXITY_BASE_URL", "https://api.perplexity.ai").replace(/\/+$/, "") + "/chat/completions", { method: "POST", signal: AbortSignal.timeout(60000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${PERPLEXITY_KEY}` },
        body: JSON.stringify({ model: PERPLEXITY_MODEL, messages: [{ role: "system", content: "Antworte sachlich und knapp auf Deutsch, mit konkreten Zahlen und Datum der Information." }, { role: "user", content: String(anfrage || "").slice(0, 500) }] }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Perplexity: ${d.error?.message || `HTTP ${r.status}`}`);
      const liste = (d.search_results?.length ? d.search_results.map(x => ({ titel: x.title || x.url, url: x.url, datum: x.date || null })) : (d.citations || []).map(u => ({ titel: u, url: u })))
        .filter(x => /^https?:\/\//.test(x.url || "")).slice(0, 8);
      for (const q of liste) if (!webQuellen.some(x => x.url === q.url)) webQuellen.push(q);
      return { zusammenfassung: d.choices?.[0]?.message?.content || "", quellen: liste.map(q => q.url) };
    } };
}

async function frageClaude(verlauf, jahr, benutzer = null, optionen = {}) {
  const modus = kiModus();
  const messages = verlauf
    .filter(m => (m.rolle === "nutzer" || m.rolle === "assistent") && typeof m.text === "string" && m.text.trim())
    .slice(-modus.verlauf)
    .map(m => ({ role: m.rolle === "nutzer" ? "user" : "assistant", content: m.text.slice(0, modus.textMax) }));
  if (!messages.length || messages.at(-1).role !== "user") { const e = new Error("Keine Frage erhalten."); e.eigen = true; throw e; }

  const abfragen = [];
  const rolle = benutzer?.rolle || "leser";
  const erlaubt = [...WERKZEUGE, ...KI_ZUSATZ_WERKZEUGE].filter(w => !w.nur || (w.nur === "admin" ? rolle === "admin" : rolle !== "leser"));
  const tools = erlaubt.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  const genutzt = new Set(), diagramme = [];
  // présentation graphique jointe à la réponse (affichée sous le texte)
  const darstellen = darstellenWerkzeug(diagramme);
  erlaubt.push(darstellen); tools.push({ name: darstellen.name, description: darstellen.description, input_schema: darstellen.input_schema });
  const webQuellen = [];
  if (PERPLEXITY_KEY) { const w = webRechercheWerkzeug(webQuellen); erlaubt.push(w); tools.push({ name: w.name, description: w.description, input_schema: w.input_schema }); }
  const webHinweis = PERPLEXITY_KEY ? `

Web-Recherche: Für aktuelle Informationen von außerhalb des Unternehmens (Energiepreise, Gesetze, Förderprogramme, Normen, Emissionsfaktoren, Branchenwerte, Technik)
nutze das Werkzeug „web_recherche“. Verbinde die Ergebnisse mit den Unternehmensdaten aus den anderen Werkzeugen. Kennzeichne Angaben aus dem Internet als solche
(z. B. „laut aktueller Recherche“) und nenne Stand bzw. Datum. Schreibe niemals interne Zahlen oder vertrauliche Angaben in die Suchanfrage.` : "";
  const system = [{ type: "text", text: systemPromptKomplett(jahr, benutzer) + webHinweis, ...(KI_CACHE ? { cache_control: { type: "ephemeral" } } : {}) }];
  if (tools.length && KI_CACHE) tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: "ephemeral" } };
  const modelle = new Set();
  let text = "";
  for (let runde = 0, fortsetzungen = 0; runde < modus.runden; runde++) {
    const a = await kiAufruf({ model: MODELL, max_tokens: modus.maxTokens, system, tools, messages }, optionen.wiederholen !== false);
    if (a.model) modelle.add(a.model);
    const teil = a.content.filter(b => b.type === "text").map(b => b.text).join("\n");
    if (a.stop_reason === "max_tokens" && fortsetzungen < modus.fortsetzungen) {               // réponse très longue : on demande la suite
      text += teil; fortsetzungen++;
      messages.push({ role: "assistant", content: a.content.filter(b => b.type === "text").length ? a.content.filter(b => b.type === "text") : [{ type: "text", text: "…" }] });
      messages.push({ role: "user", content: "Bitte setze die Antwort genau an dieser Stelle fort, ohne Wiederholung." });
      continue;
    }
    if (a.stop_reason !== "tool_use") {
      text += teil;
      return { antwort: text.trim() || (diagramme.length ? "" : "(keine Antwort)"), abfragen, quellen: [...genutzt].filter(Boolean), diagramme, webQuellen, modelle: [...modelle], gateway: !!KI_GATEWAY,
        ohneDaten: KI_GATEWAY && !genutzt.size && !diagramme.length };
    }
    messages.push({ role: "assistant", content: a.content });
    const ergebnisse = [];
    for (const b of a.content.filter(b => b.type === "tool_use")) {
      const w = erlaubt.find(x => x.name === b.name);
      let inhalt, fehler = false;
      try {
        if (!w) throw new Error(`Unbekanntes Werkzeug: ${b.name}`);
        inhalt = JSON.stringify(await w.run(b.input || {}, abfragen));
        if (w.name !== "darstellen") genutzt.add(w.label || KI_LABEL[w.name] || w.name);
      } catch (err) { inhalt = `Fehler: ${err.message}`; fehler = true; }
      ergebnisse.push({ type: "tool_result", tool_use_id: b.id, content: inhalt.slice(0, modus.ergebnisMax), is_error: fehler });
    }
    messages.push({ role: "user", content: ergebnisse });
  }
  return { antwort: (text.trim() ? `${text.trim()}\n\n` : "") + "Die Frage brauchte sehr viele Rechenschritte. Bitte bei Bedarf genauer oder in Teilfragen stellen.", abfragen, quellen: [...genutzt], diagramme };
}
// noms lisibles des sources (affichés sous la réponse)
const KI_LABEL = { verfuegbare_jahre: "Datenbestand", produktion_jahr: "Produktionsdaten", energie_jahr: "Energiedaten", seu_kpi_jahr: "Energie-Kennzahlen", massnahmen: "Maßnahmen",
  sql_lesen: "Datenbankabfrage", tabellen_auflisten: "Datenbank", tabelle_beschreiben: "Datenbank", tabelle_auswerten: "Datenbank", tabelle_zeilen: "Datenbank", verbrauchs_tabellen: "Verbrauchsdaten",
  wartung_stoerungen: "Wartung & Störungen", werksplan: "Werksplan", monatskommentare: "Monatskommentare", energie_einstellungen: "Energie-Einstellungen", energiekosten: "Energiekosten" };
// méthode d'analyse : questions libres, réponses vérifiées et structurées
const ANALYSE_METHODE = `Arbeitsweise bei JEDER Frage (auch frei formulierte, ungewöhnliche oder unvollständige Fragen; die vorgeschlagenen Beispielfragen sind nur Anregungen):
1. Verstehen: Was genau will der Benutzer wissen (Wert, Vergleich, Entwicklung, Ursache, Empfehlung, Bedienung)? Welcher Zeitraum, welche Anlage, welche Kennzahl?
   Ist die Frage unklar, triff eine vernünftige Annahme, nenne sie in einem Satz und beantworte die Frage trotzdem. Frage nur nach, wenn ohne Klärung jede Antwort falsch wäre.
2. Daten holen: Wähle die passenden Werkzeuge. Gibt es kein spezielles Werkzeug, suche selbst: tabellen_auflisten → tabelle_beschreiben → tabelle_auswerten oder tabelle_zeilen, sql_lesen nur zuletzt.
   Lehne eine Frage nie ab, nur weil sie nicht in den Vorschlägen steht.
3. Rechnen und prüfen: Rechne Summen, Anteile, Veränderungen und gewichtete Kennzahlen nach. Prüfe die Plausibilität (Einheit, Größenordnung, fehlende Monate, Ausreißer, Nullwerte).
   Vergleiche immer gleiche Zeiträume (gleiche Monate im Vorjahr/Basisjahr). Unvollständige Monate oder Lücken ausdrücklich nennen.
4. Einordnen: Vergleiche mit Vorjahr, Ausgangsbasis, Zielen oder Durchschnitt; zeige Trends, Auffälligkeiten und wahrscheinliche Treiber (Produktionsmenge, Betriebsstunden, Witterung, Störungen, Maßnahmen).
   Unterscheide klar zwischen dem, was die Daten belegen, und Vermutungen („wahrscheinlich“, „möglicherweise“).
5. Antworten in dieser Form:
   - Erster Satz: die direkte Antwort mit Zahl, Einheit und Zeitraum.
   - Bei mehreren Zahlen: Kennzahlen-Karten oder eine Tabelle/ein Diagramm mit „darstellen“.
   - „### Einordnung“: Vergleich, Trend, Auffälligkeiten (nur wenn sinnvoll).
   - „### Empfehlung“: konkrete nächste Schritte mit geschätzter Wirkung (z. B. kWh oder € pro Jahr), nur wenn nach Bewertung, Ursachen oder Verbesserung gefragt wird.
   - Letzte Zeile bei Unsicherheit: „Hinweis:“ mit Datenlücken, Annahmen oder eingeschränkter Belastbarkeit.
6. Folgefragen: Beziehe dich auf das bisherige Gespräch („und im Vorjahr?“, „warum?“, „zeig das als Diagramm“) und nutze die dort genannten Anlagen und Zeiträume.
7. Zuverlässigkeit: Lieber „Das lässt sich aus den vorhandenen Daten nicht sicher sagen, weil …“ als eine geschätzte Zahl ohne Grundlage. Jede genannte Zahl muss aus einem Werkzeugergebnis stammen oder daraus nachvollziehbar berechnet sein.`;

// ---------------------------------------------------------------------
// Handbuch (source unique : page « Handbuch » et outil « handbuch » du KI-Assistent)
//   rollen : produktion, werkstatt, leitung, energie, gf, admin, alle
// ---------------------------------------------------------------------
const HANDBUCH = [
  { id: "start", gruppe: "Erste Schritte", titel: "Anmelden und zurechtfinden", seite: null, menue: "–", rollen: ["alle"],
    wozu: "Dieses Kapitel erklärt in fünf Minuten alles, was Sie für den ersten Tag brauchen: anmelden, das Menü bedienen, eine Seite finden und Hilfe bekommen.",
    schritte: [
      ["Favoriten und Navigation am Handy", "Stern neben dem Seitentitel oben: Seite in die Favoriten oben im Menü aufnehmen. Am Handy gibt es unten eine Leiste: Cockpit, Melden (Störung), Aufträge, Warnungen, Menü."],
      ["Anmelden", "Adresse der Anwendung im Browser öffnen (Chrome, Edge oder Firefox). Benutzernamen und Passwort eingeben, „Anmelden“. Beim Tippen des Passworts hält sich der Roboter die Augen zu – das ist Absicht."],
      ["Arbeitsbereich wählen", "Beim ersten Anmelden fragt die Software, wie Sie arbeiten (z. B. Instandhaltung, Energiemanagement, Mitarbeiter vor Ort). Menü und Cockpit passen sich daran an. Ändern jederzeit im Benutzermenü oben rechts."],
      ["Menü benutzen", "Das Menü links ist schmal und zeigt nur Symbole. Fahren Sie mit der Maus darüber: es öffnet sich mit allen Namen. Mit der Stecknadel unten bleibt es dauerhaft offen."],
      ["Seite schnell finden", "Strg + K (oder das Suchfeld oben) öffnet die Suche: einfach „Störung“, „Kosten“ oder einen Anlagennamen tippen und Enter drücken."],
      ["Jahr wählen", "Oben rechts das Jahr einstellen. Fast alle Auswertungen richten sich danach. Vergleiche mit dem Vorjahr nutzen immer dieselben Monate."],
      ["Hilfe holen", "Das Fragezeichen oben rechts erklärt die aktuelle Seite. Der KI-Assistent (Roboter unten rechts) beantwortet Fragen in eigenen Worten. Dieses Handbuch erklärt jede Seite ausführlich."]
    ],
    tipps: ["Dunkler Modus: Mond-Schalter oben rechts.", "Ist die Datenbank nicht erreichbar, erscheint ein roter Hinweis mit „Neu laden“; die Instandhaltung funktioniert trotzdem.", "Auf dem Handy sieht alles kompakter aus; das Menü öffnet sich über die drei Striche oben links."],
    fragen: [["Ich habe mein Passwort vergessen.", "Auf der Anmeldeseite „Passwort vergessen?“ wählen und den Benutzernamen eingeben. Sie erhalten einen Einmal-Code per E-Mail (15 Minuten gültig). Ohne E-Mail-Adresse hilft der Administrator."],
      ["Warum sehe ich manche Seiten nicht?", "Das Menü zeigt die Seiten Ihres Arbeitsbereichs. Über die Suche (Strg + K) erreichen Sie trotzdem jede Seite, für die Sie berechtigt sind. „Alles anzeigen“ im Benutzermenü blendet alle ein."]] },
  { id: "rollen", gruppe: "Erste Schritte", titel: "Rollen und Rechte", seite: "benutzer", menue: "Verwaltung › Benutzer", rollen: ["alle", "admin"],
    wozu: "Jede Person hat eine allgemeine Rolle und in der Instandhaltung zusätzlich eine Fachrolle. Daraus ergibt sich, was sie sehen und ändern darf.",
    schritte: [
      ["Allgemeine Rollen", "Leser: darf alles ansehen. Bearbeiter: darf Daten pflegen und Einträge anlegen. Administrator: zusätzlich Benutzer, Sicherungen, Einstellungen und Löschen."],
      ["Rollen der Instandhaltung", "Instandhaltungsleitung (Pläne freigeben, Abnahme, Stornieren), Werkstatt (Aufträge bearbeiten, Störungen bewerten, Material buchen), Produktion (Störungen melden, Betriebsstunden erfassen), Einkauf (Ersatzteile, Bestände), Audit (alles lesen inkl. vertraulicher Dokumente), Geschäftsführung (lesen, Abnahme)."],
      ["Rolle zuweisen", "Administrator: Instandhaltung › Einstellungen › „Rollen in der Instandhaltung“ › Rolle wählen. Ohne Wahl gilt: Bearbeiter = Instandhaltungsleitung, Leser = Produktion."]
    ],
    tipps: ["Mindestens zwei Administratoren mit E-Mail-Adresse anlegen.", "Wer das Unternehmen verlässt, wird deaktiviert, nicht gelöscht: seine Einträge bleiben nachvollziehbar."],
    fragen: [["Warum kann ich eine Störung nicht stornieren?", "Stornieren dürfen nur Instandhaltungsleitung und Administratoren – so werden echte Meldungen nicht versehentlich verworfen."]] },
  { id: "cockpit", gruppe: "Erste Schritte", titel: "Mein Cockpit", seite: "cockpit", menue: "Start › Mein Cockpit", rollen: ["alle"],
    wozu: "Ihr persönlicher Startbildschirm mit genau den Kennzahlen, Diagrammen und Listen, die Sie täglich brauchen.",
    schritte: [
      ["Anpassen", "„Cockpit anpassen“: um jedes Widget erscheint ein gestrichelter Rahmen."],
      ["Widget hinzufügen", "„Widget hinzufügen“ und im Katalog (Kennzahlen, Diagramme, Listen) wählen – z. B. „Fällige Wartungsaufträge“ oder „Offene Störungen“."],
      ["Anordnen", "Mit ◀ ▶ die Reihenfolge ändern, mit S / M / L die Größe, mit ✕ entfernen. „Fertig“ speichert dauerhaft für Ihr Konto."],
      ["Details öffnen", "„Öffnen“ in einem Widget führt zur Seite mit allen Einzelheiten."]
    ],
    tipps: ["„Standard“ stellt die ursprüngliche Zusammenstellung wieder her."], fragen: [] },
  { id: "energie", gruppe: "Energie analysieren", titel: "Energie & EnPI", seite: "energie", menue: "Energie analysieren › Energie & EnPI", rollen: ["energie", "leitung", "gf"],
    wozu: "Das Herz des Energiemanagements nach ISO 50001: welche Anlagen am meisten Energie brauchen (SEU) und wie effizient sie arbeiten. Der EnPI ist der Verbrauch je verarbeiteter Tonne (kWh/t).",
    schritte: [
      ["Daten vorhanden / fehlende Monate", "Die Zeile „Daten vorhanden“ oben zeigt je Quelle, welche Monate des Jahres in der Datenbank stehen. Grün: vollständig. Orange: Es fehlen Monate – sie sind fett genannt („fehlt: Feb, Jun“) und zählen in Summen und Vergleichen nicht mit. Der laufende Monat gilt nicht als Lücke."],
      ["Strom je Material oder Lieferant", "Karte „Strom je Material“: Der Strom der Pressenzähler (Presse I, Presse II) wird je Monat nach der Presszeit der Paletten (Beginn bis Ende, sonst nach Gewicht) auf Material (SORTE) oder Lieferant verteilt. Angezeigt werden Paletten, Tonnen, Presszeit, Strom, Anteil, kWh/t und €/t (mit dem durchschnittlichen Strompreis des Jahres); oben wählbar: Material oder Lieferant, ganzes Jahr oder ein Monat. Paletten der Dosenpresse zählen bei den Tonnen, aber ohne Strom (kein eigener Zähler)."],
      ["kWh je Tonne laut Palettenprotokoll", "Karte unten auf der Seite: Strom der Pressenzähler (Presse I, Presse II) geteilt durch die Tonnen aus dem Palettenprotokoll – je Monat und fürs Jahr. Gestrichelt dieselbe Kennzahl mit der Verarbeitungsmenge aus den Energiedaten. „Abgleich“ vergleicht die Paletten-Tonnen mit der Verarbeitung laut Energiedaten (SEU) und dem Durchsatz laut Monatsproduktion (PM); über 10 % Abweichung ist orange markiert (Daten prüfen). Die UBC-Aufbereitung erscheint mit Strom laut Energiedaten ÷ Input laut Monatsproduktion. Die Dosenpresse hat keinen eigenen Zähler: nur Tonnen und Paletten. Fehlen in einem Monat Werte, steht der Grund in der Zelle (keine Paletten, keine Energiedaten, kein Input); oben zeigt „Daten vorhanden“ je Quelle die verfügbaren Monate und den Beginn des Palettenprotokolls, und die Jahreswerte nennen, aus wie vielen Monaten sie berechnet sind."],
      ["Einstellungen festlegen", "Unter „Einstellungen“ das Basisjahr (Vergleichsjahr), das Ziel in % und den Energiepreis eintragen. Ohne Preis gibt es keine Euro-Werte."],
      ["Verbrauch und EnPI lesen", "Kennzahlen oben: Gesamtverbrauch, EnPI des Standorts, Veränderung zur Basis. Darunter je Anlage und Monat."],
      ["Baseline und CUSUM", "Das Baseline-Modell berücksichtigt die Produktionsmenge. Der CUSUM steigt, solange weniger verbraucht wird als erwartet – eine steigende Linie ist gut."],
      ["Stillstände & EnPI", "Reiter „Stillstände & EnPI“: Monate mit Stillständen sind markiert. Ein schlechterer EnPI in diesen Monaten kommt oft von Anfahr- und Leerlaufverlusten, nicht von schlechter Effizienz."],
      ["Prognose prüfen", "Monatlich „Prognose“ ansehen: „Ziel verfehlt“ heißt, dass Maßnahmen nötig sind."]
    ],
    tipps: ["Mehr Produktion bedeutet nicht automatisch schlechtere Effizienz – genau dafür gibt es den EnPI.", "Steigt der EnPI einer Anlage um mehr als 10 %, schlägt die Instandhaltung eine Inspektion vor."],
    fragen: [["Warum ist ein Monat ohne Wert?", "Für diesen Monat fehlen Produktions- oder Verbrauchsdaten. Die Seite „Datenqualität“ zeigt die Lücken."]] },
  { id: "fluss", gruppe: "Energie analysieren", titel: "Energiefluss", seite: "fluss", menue: "Energie analysieren › Energiefluss", rollen: ["energie", "gf"],
    wozu: "Zeigt, woher die Energie kommt (Strom, Erdgas …) und wohin sie fließt: Strom über die Hallen zu den Anlagen mit eigenem Zähler; Quellen ohne Unterzähler bleiben ein Block.",
    schritte: [["Zeitraum wählen", "Monat oder „Jahr bis heute“."], ["Weg verfolgen", "Mit der Maus über eine Quelle oder Anlage fahren: ihr Weg wird hervorgehoben."], ["Euro statt kWh", "„Kosten (€)“ zeigt dieselbe Darstellung in Euro."], ["Tabelle lesen", "„Energiequellen im Überblick“: Menge, Umrechnung in kWh, Anteil."]],
    tipps: ["„Übriger Strom“ ist Strom ohne eigenen Anlagenzähler (Beleuchtung, Büros, Hallentechnik).", "Umrechnungen (z. B. Erdgas m³ in kWh) sind Richtwerte."], fragen: [] },
  { id: "last", gruppe: "Energie analysieren", titel: "Lastgang, Lastspitzen und Spitzenwarnung", seite: "last", menue: "Energie analysieren › Lastgang & Spitzen", rollen: ["energie", "leitung"],
    wozu: "Mit Viertelstunden- oder Stundenwerten: wann wie viel Leistung bezogen wird. Hilft, Grundlast, Leerlauf und teure Lastspitzen zu finden.",
    schritte: [["Schichten im Lastgang", "Schalter „Schichten“ über der Kurve: färbt den Hintergrund nach Früh (06–14, amber), Spät (14–22, blau) und Nacht (22–06 Uhr, indigo); in der Tagesansicht mit Namen. Für Zeiträume bis 10 Tage. Darunter die Karte „Auswertung je Schicht“: Produktion je Schicht laut Palettenprotokoll (Tonnen, Paletten, Anteil) und – bei einer gemessenen Leistungskurve – Strom, mittlere Leistung und kWh je Tonne, dazu eine Deutung in Sätzen (z. B. viel Strom bei wenig Produktion in der Nacht → Grundlast prüfen). kWh/t wird nur für Schichten mit mindestens 5 % der Produktion angegeben; die Auswahl „Produktion“ oben begrenzt die Auswertung auf eine Maschine."], ["Messreihen verwalten", "Nur Administratoren: „Messreihen verwalten“ blendet Tabellen oder einzelne Messreihen aus der Auswahl aus – für alle Benutzer, die Daten bleiben in der Datenbank. Tabellen wie „…kann gelöscht werden“, Test oder Kopie werden als Vorschlag markiert („Vorschläge übernehmen“)."], ["Stromverlauf der Pressen (geschätzt)", "Karte „Stromverlauf der Pressen – geschätzt aus Produktion“: Die Monatsenergie der Pressenzähler wird nach dem Palettenprotokoll auf die Stunden verteilt – mit festem Anteil und kWh je Tonne aus einer Regression über die Monate, sonst proportional zur Produktion. Die Monatssumme entspricht genau dem Zähler. Es ist keine Messung: echte Spitzen und der Verbrauch nachts fehlen."], ["Produktion einblenden", "Auswahl „Produktion“ neben „Vergleich“: Presse I, Presse II, Dosenpresse oder alle Maschinen. Die Produktion laut Palettenprotokoll erscheint als grüne Fläche (Tonnen je Stunde, Achse rechts) unter der Leistungskurve; darüber stehen Tonnen, Paletten und Betriebszeiten der Maschine im gewählten Zeitraum. Der Tooltip zeigt zu jedem Zeitpunkt Leistung und Produktion. „Produktion: keine“ blendet sie wieder aus."], ["Zeitraum: Tag, Woche, Monat", "Oben „Tag“ (0–24 Uhr), „Woche“ (Montag–Sonntag) oder „Monat“ (1. bis Monatsende) wählen; mit ‹ › zum vorigen oder nächsten Zeitraum, im Feld daneben direkt ein Datum, eine Kalenderwoche oder einen Monat. Die Zeitachse zeigt je nach Zeitraum Stunden, Wochentage oder Tage mit Wochentag; Wochenenden sind orange hinterlegt. Ein Klick in die Kurve öffnet diesen Tag; unten einen Bereich ziehen zoomt bis auf einzelne Stunden, „Ganzen Zeitraum zeigen“ hebt den Zoom auf."], ["Teppichdiagramm", "Vorschlag „Teppich“: jede Zeile ein Tag, jede Spalte eine Uhrzeit. Maus über eine Zelle zeigt Zeit, Wert und Tagesspitze; die Balken rechts zeigen die Spitze jedes Tages. „Wochenmuster (Ø)“ zeigt den Durchschnitt je Wochentag."], ["Grundlast ohne Produktion", "Karte unter dem Diagramm: Die Software liest die tatsächlichen Betriebszeiten aus dem Palettenprotokoll, z. B. „Mo–Fr 06:00–23:00 · Sa 06:00–14:00“. Grundlast = Leistung in Stunden ohne Produktion (die Stunde davor und danach wird nicht mitgezählt), verglichen mit der Leistung während der Produktion. Steigt die Grundlast der letzten 7 Tage um mehr als 15 %, erscheint ein Hinweis. Ist das Protokoll nicht lesbar, gelten feste Zeitfenster (0–5 Uhr / werktags 8–16 Uhr) – die Karte sagt das dann ausdrücklich. Je Maschine (1000 Dosenpresse, 1001 Presse I, 1002 Presse II) werden Betriebszeiten, Paletten und Tonnen gezeigt; bei einem Leistungszähler (kW) außerdem der Strom während der Produktion je Tonne und je Palette."], ["Blindleistung und cos φ", "Unten auf der Seite: Findet die Software in der Datenbank Blindarbeit (kvarh), Blindleistung (kvar) oder den cos φ, zeigt sie cos φ je Monat, die Blindarbeit über der üblichen Freimenge von 50 % der Wirkarbeit, die Kosten (Preis laut Netzbetreiber eintragen) und eine empfohlene Kompensationsleistung. Ohne solche Messwerte wird nichts geschätzt."], ["Messreihe wählen", "Messreihe, Zähler und Zeitraum (z. B. 30 Tage), optional einen Vergleichszeitraum."], ["Diagramme lesen", "Lastgang, Teppich (Wochentag × Uhrzeit), Dauerlinie, Tagesprofil, Spitzen, Grenzwert."], ["Spitzen überwachen", "„Grenzwert“ öffnen, Grenzwert und Leistungspreis eintragen, „E-Mail-Warnung“ einschalten: Vorwarnung ab 90 %, Warnung bei Überschreitung."]],
    tipps: ["Hohe Grundlast nachts oder am Wochenende deutet auf Leerlauf hin – ein guter Ansatz für Maßnahmen."], fragen: [["Die Seite ist leer.", "In der Datenbank fehlen Viertelstundenwerte; die Seite erklärt, welche Daten nötig sind."]] },
  { id: "zaehler", gruppe: "Energie analysieren", titel: "Zähler & Bilanz", seite: "zaehler", menue: "Energie analysieren › Zähler & Bilanz", rollen: ["energie"],
    wozu: "Bildet die Zählerstruktur ab (Hauptzähler mit Unterzählern) und zeigt, wie viel Energie keiner Messung zugeordnet ist.",
    schritte: [["Struktur vorschlagen", "„Struktur aus den Energiedaten vorschlagen“ legt Hauptzähler, Anlagen und einen virtuellen Restzähler an."], ["Zähler anlegen", "„Neuer Zähler“ und den übergeordneten Zähler wählen."], ["Virtueller Zähler", "Quelle „Virtueller Zähler“, Formel z. B. HZ - P1 - P2."], ["Manuelle Zähler", "QR-Etiketten drucken und an die Zähler kleben; abgelesen wird mit der Mobilen Erfassung."]],
    tipps: ["Eine große Bilanzdifferenz (Δ) weist auf Verluste oder nicht gemessene Verbraucher hin."], fragen: [] },
  { id: "kosten", gruppe: "Kosten & CO₂", titel: "Energiekosten und Kostenstellen", seite: "kosten", menue: "Kosten & CO₂ › Energiekosten / Kostenstellen", rollen: ["energie", "gf", "leitung"],
    wozu: "Kosten je Energieträger und Monat, Preis je Einheit, Kosten je Tonne und Hochrechnung bis Jahresende. „Kostenstellen“ verteilt die Kosten nach gemessenem Verbrauch.",
    schritte: [["Daten vorhanden / fehlende Monate", "Die Zeile „Daten vorhanden“ oben zeigt je Quelle, welche Monate des Jahres in der Datenbank stehen. Grün: vollständig. Orange: Es fehlen Monate – sie sind fett genannt („fehlt: Feb, Jun“) und zählen in Summen und Vergleichen nicht mit. Der laufende Monat gilt nicht als Lücke."], ["Budget", "Karte „Budget“ auf der Seite Energiekosten: mit „Budget festlegen“ einen Jahresbetrag je Energieträger eintragen. Balken = Ist bis zum letzten Monat, Strich = Budget, Raute = Prognose zum Jahresende; Status im Rahmen / knapp / über Budget."], ["Kosten lesen", "Kennzahlen: Kosten, Kosten je Tonne, Prognose, größter Kostenblock. Diagramm je Energieträger, Vorjahr oder je Tonne."], ["Export", "Tabellen je Energieträger und Monat als CSV."], ["Kostenstellen pflegen", "Im Werksplan bei jeder Anlage oder Halle das Feld „Kostenstelle“ ausfüllen; die Halle gilt für Anlagen ohne eigene Kostenstelle."], ["Weitergeben", "Zeitraum wählen, Tabelle als CSV an die Buchhaltung."]],
    tipps: ["Wird eine Außentemperatur gefunden, erscheint ein witterungsbereinigter Vergleich der Heizenergie."], fragen: [] },
  { id: "uebersicht", gruppe: "Betrieb", titel: "Übersicht Produktion", seite: "uebersicht", menue: "Betrieb › Übersicht Produktion", rollen: ["produktion", "leitung", "gf"],
    wozu: "Wie viel im Jahr verarbeitet wurde, verteilt auf Presse I, Presse II und UBC-Aufbereitung, im Vergleich zum Vorjahr.",
    schritte: [["Daten vorhanden / fehlende Monate", "Die Zeile „Daten vorhanden“ oben zeigt je Quelle, welche Monate des Jahres in der Datenbank stehen. Grün: vollständig. Orange: Es fehlen Monate – sie sind fett genannt („fehlt: Feb, Jun“) und zählen in Summen und Vergleichen nicht mit. Der laufende Monat gilt nicht als Lücke."], ["Viele Tabellen: Reiterleiste scrollen", "Passen nicht alle Tabellen-Reiter in die Breite, mit den Pfeilen ‹ › links und rechts, dem Mausrad, der Bildlaufleiste oder per Wischen nach links und rechts scrollen. Der gewählte Reiter rückt automatisch ins Bild."], ["Jahr wählen", "In der Kopfzeile."], ["Monatswerte", "Mit der Maus über eine Säule fahren."], ["Weitere Reiter", "Jede Verbrauchs- oder Kostentabelle erscheint automatisch als eigener Reiter."]],
    tipps: ["Vergleiche mit dem Vorjahr nutzen immer dieselben Monate."], fragen: [] },
  { id: "instandhaltung", gruppe: "Instandhaltung", titel: "Instandhaltung: Überblick und Leitstand", seite: "instandhaltung", menue: "Betrieb › Instandhaltung", rollen: ["werkstatt", "leitung", "produktion", "gf"],
    wozu: "Das Modul ersetzt die SharePoint-Listen: Anlagen, Wartungspläne, Wartungsaufträge mit Nachweis, Störungen, Betriebsstunden, Ersatzteile, Erinnerungen, Eskalation und Monatsbericht – verknüpft mit Produktion und Energie.",
    schritte: [
      ["Leitstand lesen", "Oben das Steuerband: Anlagenzustand, Termintreue (Ziel ≥ 90 %), überfällige Aufträge, offene Störungen."],
      ["Anlagen-Wand", "Eine Kachel je Anlage, nach Dringlichkeit sortiert: Rot = Stillstand, Orange = überfällig, eingeschränkt oder Störung, Gelb = fällig in 7 Tagen oder in Toleranz, Grün = in Ordnung. Klick öffnet die Anlage."],
      ["Nächste 14 Tage", "Je Tag die fälligen Aufträge; links die überfälligen. Klick auf einen Tag filtert den Arbeitsvorrat."],
      ["Arbeitsvorrat", "„Heute wichtig“, „Meine“ oder „30 Tage“. Die farbige Leiste zeigt die Priorität."],
      ["Reiter", "Aufträge, Wartungspläne, Störungen, Anlagen, Ersatzteile, Auswertung, Kontrolle; für Administratoren Import und Einstellungen."]
    ],
    tipps: ["Erinnerungen 30, 7 und 0 Tage vor Fälligkeit; Eskalation 5, 14 und 30 Tage nach Fristende.", "Testdaten (markiert „TEST“) zählen in keiner Kennzahl."],
    fragen: [["Warum steht eine Anlage auf Gelb, obwohl der Auftrag schon fällig war?", "Der Auftrag liegt noch in seiner Toleranz („Toleranz bis …“). Überfällig wird er erst danach."]] },
  { id: "ih-auftraege", gruppe: "Instandhaltung", titel: "Wartungsaufträge bearbeiten und abschließen", seite: "instandhaltung", menue: "Betrieb › Instandhaltung › Aufträge", rollen: ["werkstatt", "leitung"],
    wozu: "Ein Auftrag dokumentiert, was tatsächlich getan wurde. Er entsteht automatisch aus einem Plan, aus einer Störung oder als Einzelauftrag.",
    schritte: [
      ["Intern oder extern im Auftrag", "Einzelauftrag und Serienauftrag haben ebenfalls „Wer bearbeitet?“ (Intern/Extern mit Firma). Ein Serienauftrag gibt die Firma an jeden erzeugten Auftrag weiter. Im Auftrag zeigt die Zeile „Bearbeitung“ die Firma mit „Karteikarte“ und „Ändern“."],
      ["Kalender und Board", "Im Reiter Aufträge rechts umschalten: „Kalender“ zeigt jeden Auftrag am Fälligkeitstag, „Board“ zeigt Spalten von Offen bis Abgenommen. Karten zwischen offenen Spalten ziehen ändert den Status; Abschließen und Abnehmen laufen wie gewohnt über den Auftrag."],
      ["Auftrag öffnen", "Im Leitstand, in „Meine“ oder im Reiter „Aufträge“ anklicken. Die Nummer (WA-2026-0001) steht oben."],
      ["Planen und zuweisen", "„Geplant am“ setzen (Status wird „Eingeplant“), Bearbeiter wählen."],
      ["Arbeit beginnen", "„Arbeit beginnen“. Bei Unterbrechung „Wartet auf Material“ oder „Wartet auf Fremdfirma“, danach „Weiterarbeiten“."],
      ["Material entnehmen", "„Material entnehmen“: Ersatzteil, Menge – Bestand und Teilekosten werden automatisch gebucht."],
      ["Abschließen mit Nachweis", "„Abschließen“: ausgeführt von, Beginn, Ende, Ergebnis (Karte wählen), Befund und Betriebsbereitschaft – beides immer ausdrücklich wählen. Optional Arbeitszeit, Kosten, Nachweislink."],
      ["Prüfungen und Mängel", "Bei Prüfungen ist die Mängelklasse Pflicht. Bei „Folgemaßnahme“ oder einem Mangel entsteht ein verknüpfter Folgeauftrag mit Frist. Gefährlicher Mangel = nicht betriebsbereit."],
      ["Abnahme", "Eine zweite Person (nicht der Bearbeiter) prüft und wählt „Abnehmen“."],
      ["Stornieren", "Falsche Aufträge werden nie gelöscht, sondern mit Grund storniert (Instandhaltungsleitung)."]
    ],
    tipps: ["Nach dem Abschluss schreibt die Software den Plan selbst fort: starr ab Solltermin, dynamisch ab Durchführung, bei Betriebsstunden ab dem Zählerstand.", "Ein abgeschlossener Auftrag ist gesperrt – Korrekturen über einen neuen Auftrag oder die Leitung."],
    fragen: [["Der Abschluss wird abgelehnt.", "Die Meldung nennt genau, was fehlt (z. B. Befund oder Zählerstand). Ergänzen und erneut abschließen."], ["Kann ich meine eigene Arbeit abnehmen?", "Nein – Vier-Augen-Prinzip."]] },
  { id: "ih-plaene", gruppe: "Instandhaltung", titel: "Wartungspläne anlegen und freigeben", seite: "instandhaltung", menue: "Betrieb › Instandhaltung › Wartungspläne", rollen: ["leitung"],
    wozu: "Ein Wartungsplan beschreibt eine wiederkehrende Tätigkeit. Aktive Pläne erzeugen die Aufträge automatisch und ohne Doppelungen.",
    schritte: [
      ["Intern oder extern im Wartungsplan", "Im Wartungsplan unter „3 · Wer und wie?“: „Wer bearbeitet?“ – Intern oder Extern mit Firma aus der Firmenkartei (oder frei eingetippt). Jeder Auftrag aus dem Plan übernimmt diese Angabe."],
      ["Serienauftrag (kurzes Formular)", "Knopf „Serienauftrag“ oben auf der Seite Instandhaltung (Instandhaltungsleitung und Administratoren): Tätigkeit, Anlage, wie oft (täglich, wöchentlich, alle 2 Wochen, monatlich, vierteljährlich, halbjährlich, jährlich oder eigenes Intervall), erster Termin, fester Rhythmus oder ab Erledigung, Verantwortlicher und was zu tun ist. Die Vorschau zeigt die nächsten Termine. Gespeichert wird ein Wartungsplan; die einzelnen Aufträge entstehen automatisch kurz vor jedem Termin (täglich am Tag selbst, wöchentlich 2 Tage, monatlich 7 Tage vorher). Weitere Angaben (Toleranzen, Prüfgrundlage, Dokumente) später im Wartungsplan ergänzen."],
      ["Neuer Plan", "„Wartungsplan“ oben rechts. Tätigkeit, Anlage, Art und Priorität wählen."],
      ["Auslöser", "Kalender (alle x Tage/Wochen/Monate/Jahre), Betriebsstunden (alle x Stunden), Ereignis (z. B. nach Umbau) oder Einmalig."],
      ["Terminlogik", "Starr: fester Rhythmus, eine Verspätung verschiebt den Zyklus nicht (gesetzliche Prüfungen). Dynamisch: zählt ab der tatsächlichen Durchführung (Verschleißteile)."],
      ["Vorlauf und Toleranz", "„Auftrag vorher“: wann der Auftrag entsteht. „Frühestens“: frühester zulässiger Termin. „Toleranz“: erst danach überfällig und eskaliert."],
      ["Vorschau nutzen", "Rechts erscheinen die nächsten fünf Termine mit Auftragsdatum und Toleranzende; Wochenenden sind markiert. Bei Betriebsstunden schätzt die Software das Datum aus den letzten Ablesungen."],
      ["Wer und wie", "Verantwortlicher (erhält Erinnerungen), Standard-Bearbeiter, Befähigung, Prüfgrundlage, Dokumente, Arbeitsbeschreibung, Sicherheitshinweis."],
      ["Freigeben", "Zuerst „Entwurf“ speichern und prüfen; dann „Freigeben und aktivieren“. Name, Datum und Planversion werden festgehalten."]
    ],
    tipps: ["Jede fachliche Änderung erhöht die Planversion und braucht eine neue Freigabe.", "Ereignispläne lösen Sie in der Planliste mit „Ereignis eingetreten“ aus."], fragen: [["Warum entsteht kein Auftrag?", "Plan aktiv? Fälligkeit und Vorlauf richtig? Gibt es schon einen Auftrag für diesen Termin? Bei Betriebsstunden: ist der Zählerstand erfasst?"]] },
  { id: "stoerungen", gruppe: "Instandhaltung", titel: "Störungen melden, bewerten, schließen", seite: "wartung", menue: "Betrieb › Störungen (oder Instandhaltung › Störungen)", rollen: ["produktion", "werkstatt", "leitung", "alle"],
    wozu: "Jede Störung wird in unter einer Minute gemeldet – am PC oder per QR-Code am Handy – und bis zur dauerhaften Abstellung der Ursache verfolgt.",
    schritte: [
      ["Intern oder extern", "In „Störung melden“ unter „Wer bearbeitet?“: Intern (eigene Instandhaltung) oder Extern. Bei Extern eine hinterlegte Firma aus der Liste wählen – oder „Nicht in der Liste – Namen eingeben“ und den Firmennamen eintippen. In der Störung zeigt die Zeile „Bearbeitung“ die Firma; „Karteikarte“ öffnet Kontakt, Kundennummer und Rechnungen, „Ändern“ passt die Zuordnung an. Wird ein Auftrag erstellt, übernimmt er die Firma."],
      ["Bei Gefahr zuerst", "Anlage sichern und die betrieblichen Notfall- und Meldewege nutzen. Die Meldung im System ersetzt sie nicht."],
      ["Melden – Wo?", "„Störung melden“ (oben, an der Anlage oder per QR-Code). Anlage suchen; die Karte zeigt Status und offene Störungen."],
      ["Was ist passiert?", "Kurz beschreiben oder einen Vorschlag antippen (frühere Störungen dieser Anlage stehen vorne). Art wählen."],
      ["Wie dringend?", "Priorität (Niedrig, Normal, Hoch, Kritisch) und Auswirkung auf die Produktion (Keine bis Vollstillstand) als Karte wählen – beides Pflicht. „Kritisch“ ist kein Sofortalarm."],
      ["Details und Fotos", "Beobachtung (auch per „Diktieren“), Sofortmaßnahme (Schnellantworten), bis zu 6 Fotos oder ein Link zur Ablage. Ein Entwurf wird automatisch gemerkt."],
      ["Bewerten und Auftrag", "Leitung oder Werkstatt: „Bewerten“, dann „Auftrag erstellen“ – Priorität wird übernommen. Nach dem Auftragsabschluss mit „betriebsbereit“ steht die Störung auf „Behoben“."],
      ["Schließen", "„Schließen“ mit Ursache, Ursachenkategorie, Korrekturmaßnahme und Wiederinbetriebnahme."],
      ["Stornieren und löschen", "Fehlmeldung oder Test: „Stornieren“ mit Grund (Leitung). Nur Administratoren können eine stornierte Störung danach „Endgültig löschen“."]
    ],
    tipps: ["Vollstillstand setzt die Anlage auf „Außer Betrieb“ und informiert die Verantwortlichen per E-Mail; nach der Behebung kehrt der Status zurück.", "Gleiche Störungsart an derselben Anlage innerhalb von 90 Tagen wird als Wiederholstörung markiert."],
    fragen: [["Ich habe aus Versehen eine Störung gemeldet.", "Die Instandhaltungsleitung storniert sie mit dem Grund „Fehlmeldung“ – sie zählt dann in keiner Kennzahl."], ["Kann ich später ein Foto ergänzen?", "Ja: die meldende Person oder die Instandhaltung, bis zu 6 Fotos je Störung."]] },
  { id: "ih-anlagen", gruppe: "Instandhaltung", titel: "Anlagen, Dokumente, QR-Code, Betriebsstunden", seite: "instandhaltung", menue: "Betrieb › Instandhaltung › Anlagen", rollen: ["leitung", "werkstatt", "produktion"],
    wozu: "Das Anlagenkataster enthält jede wartungsrelevante Einheit – auch Fahrzeuge und mobile Maschinen, die nicht im Werksplan stehen.",
    schritte: [
      ["Anlage pflegen", "Name, Asset-ID (MRS-[Bereich]-[Klasse]-[Nr.]), Gruppe, Kritikalität A/B/C mit Begründung, Status, Verantwortlicher und Stellvertretung."],
      ["Dokumente", "In der Anlage hochladen mit Art, Datum, „gültig bis“, Status und ggf. „vertraulich“. 30 Tage vor Ablauf kommt eine Erinnerung. Alte Dokumente als „ungültig“ markieren."],
      ["Betriebsstunden automatisch (Pressen)", "In der Anlage „Betriebsstunden relevant“ einschalten. In der Karte „Betriebsstunden“: „automatisch erfassen aus“ einschalten, „Laufzeit laut Palettenprotokoll – Presse I / Presse II / Dosenpresse“ wählen (bei gleichnamigen Anlagen vorbelegt), den Startmonat und den Stand davor eintragen, „Übernehmen“. Die Vorschau zeigt die Laufzeit seit dem Startmonat (Zeit mit einer Palette in Arbeit) und den neuen Stand. Der Stand wird sofort und danach regelmäßig automatisch fortgeschrieben (Ablesung „automatisch“); Wartungspläne mit Auslöser „Betriebsstunden“ (z. B. alle 500 h) erzeugen ihre Aufträge dann von selbst. Alternativ: Betriebsstunden der Anlagendaten (ME)."],
      ["QR-Etikett", "„Etikett drucken“ und an die Anlage kleben. Gescannt öffnet es am Handy die Anlage mit „Störung melden“ und „Betriebsstunden erfassen“."],
      ["Betriebsstunden", "„Ablesung erfassen“. Ein kleinerer Stand als zuvor wird abgelehnt; bei Zählertausch „Zählerwechsel“ mit Bemerkung. Oder automatisch aus den Anlagendaten (ME) ab einem Startmonat."],
      ["Anlagenakte", "„Anlagenakte (PDF)“: vollständige Historie für Audit und Aufbewahrung."]
    ],
    tipps: ["Ausmustern statt löschen: alle Pläne der Anlage werden deaktiviert, die Historie bleibt."], fragen: [] },
  { id: "ih-firmen", gruppe: "Betrieb", titel: "Firmenkartei (Fremdfirmen)", seite: "instandhaltung", menue: "Betrieb › Instandhaltung › Firmen", rollen: ["leser", "bearbeiter", "admin"],
    wozu: "Eine Karteikarte je externer Firma: Kontakt, unsere Kundennummer, Leistungen, Vertrag, Rechnungen und alle verknüpften Störungen und Aufträge.",
    schritte: [["Externe Kosten auswerten", "Reiter „Auswertung“, Karte „Externe Kosten“ (gewähltes Jahr): Summe der Rechnungen aus der Firmenkartei, Anteil, der einer Anlage zugeordnet ist, Monatsdiagramm nach Störungen, Wartung und ohne Vorgang, sowie Tabellen je Anlage und je Firma (Klick öffnet die Karteikarte). Die Anlage ergibt sich aus dem Vorgang, der bei der Rechnung angegeben ist – Rechnungen deshalb möglichst mit Vorgang erfassen."], ["Firma anlegen", "Reiter „Firmen“ › „Neue Firma“ (Instandhaltungsleitung und Einkauf): Firmenname, unsere Kundennummer bei der Firma, Leistungsbereich, Kontakt (Ansprechpartner, Telefon, E-Mail, Adresse, Webseite) und Kundeninformationen (Leistungen, Vertrag/Konditionen, Notizen)."],
      ["Karteikarte öffnen", "Klick auf eine Firma in der Liste oder auf „Karteikarte“ in einer Störung bzw. einem Auftrag. Telefon und E-Mail sind anklickbar; die Kundennummer lässt sich kopieren; „Vorgänge mit dieser Firma“ öffnet die Störung oder den Auftrag."],
      ["Rechnungen", "„Rechnung erfassen“: Nummer, Datum, Betrag, zugehöriger Vorgang und die Rechnung als PDF/Bild ablegen oder als Link (https://… oder Netzwerkpfad \\\\Server\\Ablage\\…) hinterlegen. Die Summe steht oben in der Karteikarte."],
      ["Nur eingetippte Firmen", "Wurde in Vorgängen ein Firmenname nur eingetippt, zeigt der Reiter „Firmen“ einen Hinweis mit „… anlegen“. Beim Anlegen werden diese Vorgänge automatisch mit der neuen Karteikarte verknüpft."],
      ["Archivieren oder löschen", "„Archivieren“: Die Firma erscheint nicht mehr in der Auswahl, alte Vorgänge behalten ihre Firma. „Löschen“ ist nur für versehentlich angelegte Firmen möglich – solange sie mit keinem Vorgang verknüpft ist und keine Rechnungen hat (sonst ist der Knopf gesperrt und nennt den Grund). Jede Löschung wird mit allen Angaben protokolliert."]],
    tipps: ["Die Werkstatt kann Firmen auswählen und Karteikarten ansehen, aber nicht ändern."], fragen: [] },
  { id: "ih-teile", gruppe: "Instandhaltung", titel: "Ersatzteile und Lager", seite: "instandhaltung", menue: "Betrieb › Instandhaltung › Ersatzteile", rollen: ["werkstatt", "leitung"],
    wozu: "Bestände, Mindestbestände und Bewegungen der Ersatzteile – mit Kosten direkt im Auftrag.",
    schritte: [["Lieferant aus der Firmenkartei", "Im Ersatzteil (Abschnitt „3 · Lieferant“) schlägt das Feld beim Tippen die hinterlegten Firmen vor; ein anderer Name kann frei eingegeben werden."], ["Bestellvorschlag", "Knopf „Bestellvorschlag“: alle Ersatzteile unter dem Mindestbestand, nach Lieferant gruppiert, mit Bestellmenge (hinterlegte Bestellmenge oder Auffüllen auf das Doppelte des Mindestbestands), Preis und Summe – per E-Mail, als CSV oder als PDF."], ["Teil anlegen", "Artikelnummer, Bezeichnung, Lagerort, Einheit, Mindestbestand, Preis, Lieferant, passende Anlagen, Anfangsbestand."], ["Buchen", "„Buchen“: Zugang, Verbrauch, Rückgabe oder Korrektur (mit Begründung). Der Bestand ändert sich nur über Buchungen und wird nie negativ."], ["Mindestbestand", "Erreicht der Bestand den Mindestbestand, geht einmalig eine E-Mail an die Verantwortlichen."]],
    tipps: [], fragen: [] },
  { id: "ih-auswertung", gruppe: "Instandhaltung", titel: "Auswertung, Kontrolle, Monatsbericht, Import", seite: "instandhaltung", menue: "Betrieb › Instandhaltung › Auswertung / Kontrolle / Import / Einstellungen", rollen: ["leitung", "gf", "admin"],
    wozu: "Kennzahlen und Kontrolle der Instandhaltung, verknüpft mit Produktion und Energie.",
    schritte: [
      ["Externe Kosten je Anlage und Firma", "Reiter „Auswertung“, Karte „Externe Kosten“ (gewähltes Jahr): Summe der Rechnungen aus der Firmenkartei, Anteil, der einer Anlage zugeordnet ist, Monatsdiagramm nach Störungen, Wartung und ohne Vorgang, sowie Tabellen je Anlage und je Firma (Klick öffnet die Karteikarte). Die Anlage ergibt sich aus dem Vorgang, der bei der Rechnung angegeben ist – Rechnungen deshalb möglichst mit Vorgang erfassen."],
      ["Produktion × Energie × Instandhaltung", "Je Anlage: Verfügbarkeit, Stillstand, geschätzter Produktionsausfall (t, € bei hinterlegtem Wert je Tonne), Produktion, EnPI, Instandhaltungskosten je Tonne. „Betriebszeiten“ legt Schichten und Tage fest."],
      ["Auswertung", "Termintreue, MTTR, Stillstand, Kosten je Monat und Anlage; Energie-Auffälligkeiten mit Vorschlag „Inspektionsauftrag“."],
      ["Kontrolle", "Datenqualität (fehlende Asset-ID, Dubletten, Pläne ohne Verantwortlichen …) und Monatsbericht als PDF."],
      ["Einstellungen (Admin)", "Rollen, Eskalationsstufen (5/14/30 Tage) und Empfänger, Empfänger des Monatsberichts."],
      ["Import aus SharePoint (Admin)", "Liste in SharePoint als CSV exportieren, hier wählen, „Prüfen“ (ohne Änderung), dann „Übernehmen“ (mit automatischer Sicherung). Reihenfolge: Anlagen, Pläne, Aufträge, Störungen, Betriebsstunden, Ersatzteile."]
    ],
    tipps: ["Verfügbarkeit zählt nur Stillstände in der geplanten Betriebszeit."], fragen: [] },
  { id: "werk", gruppe: "Betrieb", titel: "Werksplan 3D", seite: "werk", menue: "Betrieb › Werksplan 3D", rollen: ["alle"],
    wozu: "Der digitale Zwilling des Standorts: vom Werk über die Halle und die Anlage bis zur einzelnen Komponente – mit Energie, Strom, Kosten und Instandhaltung auf jeder Ebene.",
    schritte: [["Werk", "Hallen, Trafostation (Stromkabel so dick wie der Verbrauch), Verwaltung, LKW-Waage, Schrottboxen. Etiketten zeigen kWh, Kosten und Zustand."], ["Halle", "Halle anklicken: die Kamera fliegt hin, Dach und Front werden durchsichtig."], ["Anlage", "Anlage anklicken: Energie, Kosten, CO₂, EnPI, Live-Status, Instandhaltung, Dokumente."], ["Komponente", "Komponente anklicken (z. B. Hydraulikaggregat, Schredder): eigene Messwerte, sofern vorhanden."], ["Zurück", "Pfad oben links, „← Zurück“ oder Esc. Ziehen dreht, Mausrad zoomt."]],
    tipps: ["„Werksplan bearbeiten“ (Bearbeiter) legt Hallen und Anlagen an und verbindet sie mit den Energiedaten."], fragen: [] },
  { id: "schichtbuch", gruppe: "Betrieb", titel: "Schichtbuch", seite: "schichtbuch", menue: "Betrieb › Schichtbuch", rollen: ["leser", "bearbeiter", "admin"],
    wozu: "Übergaben, Ereignisse und Hinweise je Schicht festhalten, damit die nächste Schicht sie zu Arbeitsbeginn liest.",
    schritte: [["Schichtbericht", "Oben „Schichtbericht“ wählen: Für einen Tag je Schicht (Früh 06–14, Spät 14–22, Nacht 22–06 Uhr) die Produktion laut Palettenprotokoll (Tonnen und Paletten je Maschine), die in der Schicht gemeldeten Störungen und die Schichtbuch-Einträge. Darunter die Produktion je Schicht der letzten 7 Tage; ein Klick auf einen Tag zeigt ihn oben. Die Nachtschicht zählt zum Tag, an dem sie beginnt. Jede Schichtkarte zeigt auch die erkannten Stillstände und – wenn Ziele festgelegt sind – die Zielerreichung (grün ab 100 %, orange ab 80 %, sonst rot); der Strich im Maschinenbalken ist das Ziel."],
      ["Jetzt (aktuelle Schicht)", "Die Ansicht „Jetzt“ öffnet sich zuerst: laufende Schicht mit Restzeit, produzierte Tonnen gegenüber dem Ziel und dem Soll bis jetzt (Ziel anteilig zur vergangenen Produktionszeit), je Maschine Status (läuft / steht / nicht geplant), letzte Palette und Fortschritt (der Strich ist das Soll bis jetzt). Darunter die Stillstände dieser Schicht, offene Störungen mit „Störung melden“ und die Übergabe der vorigen Schicht mit Eingabefeld. Aktualisiert sich jede Minute; die Uhrzeit kommt vom Datenbank-Server."],
      ["Erinnerung: Gründe nachtragen", "Stillstände ohne Grund (laufende und vorige Schicht) stehen orange oben in „Jetzt“ mit „Jetzt nachtragen“ und in der Glocke. 45 Minuten vor Schichtende erscheint einmal der Hinweis „Schichtende: Gründe nachtragen“. Stillstände der vorigen Schicht ohne Grund werden in „Jetzt“ unter den eigenen angezeigt und können dort direkt begründet werden."],
      ["Alarm bei Stillstand", "Wird an einer Maschine in ihrer üblichen Produktionszeit länger als ihre Palettendauer + Mindestdauer (Standard 30 min) keine Palette fertig, erscheint der Stillstand rot in der Glocke oben und einmal als Hinweis unten rechts („Zur Schicht“). Den Grund kann man schon während des Stillstands wählen; er bleibt erhalten, wenn der Stillstand endet."],
      ["Stillstände", "Oben „Stillstände“ wählen: Die Software erkennt Stillstände selbst aus dem Palettenprotokoll – eine Lücke ohne Palette von mindestens 30 Minuten (einstellbar), nur in den üblichen Produktionsstunden der Maschine (Wochentag × Viertelstunde, aus den 8 Wochen davor). Arten: Unterbrechung, Später Beginn, Früheres Ende, Keine Produktion. Darüber Dauer, ungeplanter Anteil, Verfügbarkeit (1 − ungeplanter Stillstand / geplante Zeit), Ursachen nach Dauer und eine Übersicht je Maschine und Schicht; „CSV“ lädt die Liste herunter."],
      ["Grund in einem Klick", "Bei einem Stillstand „+ Grund wählen“ anklicken und einen Grund antippen (Rüsten / Sortenwechsel, Materialmangel, Technische Störung, Wartung / Reinigung, Personal / Pause, Logistik / Stapler, Geplant / kein Bedarf, Sonstiges) – das speichert sofort. Optional eine Notiz und die Verknüpfung mit einer gemeldeten Störung; „Als Störung melden“ öffnet die Störungsmeldung vorausgefüllt. Jede angemeldete Person kann Gründe erfassen; jede Änderung wird protokolliert. „Geplant / kein Bedarf“ zählt nicht als ungeplanter Stillstand."],
      ["Monatsbericht", "„Monatsbericht“ (im Schichtbericht und bei den Stillständen) öffnet den Bericht eines Monats: Produktion und Ziel, Paletten, ungeplanter Stillstand, Verfügbarkeit, Zusammenfassung in Sätzen, Produktion je Tag und Schicht, Tabellen je Schicht (Ø je Schicht, Tage mit erreichtem Ziel) und je Maschine, Stillstände nach Ursache, die 10 längsten Stillstände, gemeldete Störungen und Unterschriftsfelder. Mit den Pfeilen den Monat wechseln; „PDF herunterladen“ speichert ihn als A4-PDF. Gezählt werden nur abgeschlossene Tage."],
      ["Stillstand und Störung verknüpfen, MTBF / MTTR", "Wählt man bei einem Stillstand „Technische Störung“, wird eine in dieser Zeit für dieselbe Maschine gemeldete Störung automatisch verknüpft. In der Störung (Instandhaltung › Störungen) zeigt „Stillstand laut Palettenprotokoll“ die verknüpften Stillstände mit ihrer Dauer und passende Vorschläge („Verknüpfen“ / „Lösen“). Die Karte „Zuverlässigkeit je Maschine“ (bei den Stillständen und unter Instandhaltung › Auswertung, 30 oder 90 Tage) zeigt je Maschine die Ausfälle, MTBF = Laufzeit ÷ Ausfälle, MTTR = Ausfallzeit ÷ Ausfälle und die technische Verfügbarkeit MTBF ÷ (MTBF + MTTR). Ausfall = Stillstand mit Grund „Technische Störung“ oder mit einer Störung verknüpft; mehrere Stillstände derselben Störung zählen einmal. Auch der Monatsbericht enthält diese Werte."],
      ["Entwicklung je Woche", "Unter „Stillstände“ unten: der ungeplante Stillstand je Woche (Balken je Maschine, die laufende Woche heller und mit *) und die Verfügbarkeit (Linie). Oben Ø der letzten 4 abgeschlossenen Wochen mit Vergleich zu den 4 Wochen davor (grün = besser, rot = schlechter). Darunter die Ursachen beider Zeiträume nebeneinander, sortiert nach der größten Zunahme. Ein Klick auf einen Balken öffnet diese Woche. Wahl 12 oder 26 Wochen; der Filter Maschine gilt auch hier."],
      ["Cockpit-Band „Heute“", "Oben im Cockpit zeigt ein blaues Band die laufende Schicht (Tonnen, % vom Soll), die Prognose zum Monatsende, den Zustand der Maschinen und die Warnungen. Ein Klick auf eine Kachel öffnet die passende Seite. Unten im Menü zeigt eine kleine Karte die laufende Schicht; ein Klick öffnet „Jetzt“."],
      ["Prognose Monatsende", "In „Jetzt“ zeigt „Produktion bis Monatsende“, wie viele Tonnen bis zum Monatsende zu erwarten sind: bisherige Tonnen + Ø je Werktag × verbleibende Werktage (Mo–Fr), mit Spanne. Mit Schichtzielen: Monatsziel, Ampel (erreicht / knapp / verfehlt) und die nötigen Tonnen je Werktag ab heute. Dieselbe Zahl gibt es als Cockpit-Widget „Produktion Monatsende“ und oben auf dem Hallenmonitor."],
      ["Material", "Die Ansicht „Material“ zeigt je Sorte der Paletten: Tonnen, Anteil, Paletten, Ø kg je Palette, Leistung in t/h (Tonnen ÷ Palettenzeit; der Strich ist der Durchschnitt) und die Aufteilung auf Früh, Spät und Nacht. Filter nach Zeitraum und Maschine; ein Klick auf „+“ zeigt die Werte je Maschine. Sätze oben nennen die langsamste und die schnellste Sorte. „CSV“ lädt die Tabelle herunter."],
      ["Stillstände je Material", "Unter „Material“ unten: Je Sorte die Laufzeit, die Stillstände (ein Stillstand zählt zu dem Material, das direkt davor gepresst wurde), der ungeplante Stillstand je 10 h Laufzeit (rot = deutlich über dem Durchschnitt, Strich = Durchschnitt), der häufigste Grund, die Zahl der Wechsel zu diesem Material und die Ø Rüstzeit (Zeit zwischen der letzten Palette davor und der ersten Palette des neuen Materials). Darunter die häufigsten Sortenwechsel (rot = deutlich länger als die normale Pause zwischen zwei Paletten). Höchstens 93 Tage."],
      ["Monatsbericht per E-Mail", "„Ziele & Erkennung“ › Abschnitt 3: Empfänger wählen (sie brauchen eine E-Mail-Adresse im Benutzerprofil). Am 1. jedes Monats zur eingestellten Versandstunde geht der Schichtbericht des Vormonats per E-Mail: Produktion und Monatsziel, Paletten, ungeplanter Stillstand, Verfügbarkeit, Tabellen je Schicht und je Maschine (mit MTBF / MTTR), Ursachen und Stillstände ohne Grund. „Vormonat jetzt senden“ schickt ihn sofort (Test)."],
      ["Wiederkehrende Ausfälle", "Hat eine Maschine in den letzten 14 Tagen 3 oder mehr technische Ausfälle (Grund „Technische Störung“ oder mit einer Störung verknüpft), erscheint sie rot in der Glocke und unter Instandhaltung › Auswertung › „Wiederkehrende Ausfälle“ mit allen Ausfällen. „Auftrag anlegen“ öffnet einen vorausgefüllten Reparaturauftrag (Priorität hoch, alle Ausfälle in der Beschreibung). Zusätzlich geht höchstens einmal pro Woche und Maschine eine E-Mail an die Empfänger des Instandhaltungsberichts und des Schichtberichts."],
      ["Schichtziele und Erkennung", "Bearbeiter und Administratoren: „Ziele & Erkennung“ (bzw. „Schichtziele festlegen“). Je Maschine und Schicht ein Ziel in Tonnen eintragen; „Vorschlag: Ø der letzten 4 Wochen“ füllt die Felder mit dem Durchschnitt der Schichten mit Produktion. Darunter die Mindestdauer eines Stillstands (10–240 Minuten). Die Ziele gelten für alle Benutzer; am Wochenende wird kein Tagesziel angezeigt."], ["Eintrag schreiben", "Schicht (wird nach der Uhrzeit vorgeschlagen), Art (Info, Übergabe, Störung, Sicherheit, Qualität), optional die Anlage und den Text eingeben, dann „Eintragen“. Jede angemeldete Person kann schreiben."],
      ["Lesen", "Ungelesene Einträge sind hervorgehoben; „Gelesen“ oder „Alle als gelesen markieren“. Filter nach Zeitraum, Art und Anlage."],
      ["Löschen", "Eigene Einträge können 24 Stunden lang gelöscht werden, Administratoren jederzeit. Das Löschen wird protokolliert."]],
    tipps: ["Bei einer Störung zusätzlich „Störung melden“ nutzen – das Schichtbuch ersetzt die Störungsmeldung nicht.", "Erkannt wird nur, was im Palettenprotokoll fehlt: Läuft eine Presse, ohne Paletten abzuschließen, erscheint das ebenfalls als Stillstand. Feiertage erscheinen als „Keine Produktion“ – Grund „Geplant / kein Bedarf“ wählen.", "Die Gründe liegen in daten/stillstaende.json und sind in der täglichen Sicherung enthalten."],
    fragen: [["Warum ist die Nacht kein Stillstand?", "Gezählt wird nur in den Stunden, in denen die Maschine an diesem Wochentag üblicherweise produziert (an mindestens jedem zweiten Tag der letzten 8 Wochen)."], ["Woher kommt die Verfügbarkeit?", "Geplante Zeit = übliche Produktionsstunden der gewählten Tage; davon wird der ungeplante Stillstand abgezogen."]] },
  { id: "warnungen", gruppe: "Betrieb", titel: "Warnungen und Benachrichtigungen", seite: "warnungen", menue: "Betrieb › Warnungen", rollen: ["energie", "leitung"],
    wozu: "Die Software prüft laufend: Verbrauch über dem Erwartungswert, fehlende Monate, gefährdetes Jahresziel, überfällige Maßnahmen.",
    schritte: [["Lesen", "Rot zuerst, dann Orange. Jede Warnung sagt, was auffällt und wo man nachsieht."], ["Abonnieren", "Benutzermenü › Benachrichtigungen: kritische Auffälligkeiten, Fristen, Wochen- und Monatsbericht per E-Mail."]], tipps: ["Eine E-Mail-Warnung bei Lastspitzen stellen Sie unter Energie analysieren › Lastgang & Spitzen › „Grenzwert“ ein (Kapitel „Lastgang, Lastspitzen und Spitzenwarnung“)."], fragen: [] },
  { id: "unterwegs", gruppe: "Betrieb", titel: "Mobile Erfassung und Hallenmonitor", seite: "unterwegs", menue: "Betrieb › Mobile Erfassung / Hallenmonitor", rollen: ["produktion", "werkstatt"],
    wozu: "Handy-Ansicht für Mitarbeitende vor Ort (Zählerstände, Störungen, auch bei schlechtem Netz) und Großbildanzeige für die Halle.",
    schritte: [["Handy", "Adresse öffnen, anmelden; optional „App installieren“ bzw. „Zum Startbildschirm“."], ["Zähler ablesen", "QR-Code scannen oder Zähler antippen, Stand eingeben, speichern. Ohne Netz wird gesammelt und später gesendet."], ["Hallenmonitor", "Am Hallen-PC anmelden (eigenes Leser-Konto), „Hallenmonitor“, F11 für Vollbild. Die Ansichten wechseln automatisch. Die erste Ansicht „Schichten heute“ zeigt Früh-, Spät- und Nachtschicht des Tages (Tonnen, Paletten, Zielerreichung, Stillstände; die laufende Schicht ist hervorgehoben) und darunter je Maschine, ob sie läuft oder steht. Aktualisiert sich jede Minute; über das Zahnrad lässt sich die Ansicht ausschalten."]],
    tipps: ["Installation und Offline-Betrieb brauchen HTTPS (Aufgabe des Administrators)."], fragen: [] },
  { id: "massnahmen", gruppe: "Verbessern & ISO 50001", titel: "Maßnahmen", seite: "massnahmen", menue: "Verbessern & ISO 50001 › Maßnahmen", rollen: ["energie", "leitung"],
    wozu: "Alle Vorhaben zur Verbesserung der Energieleistung mit Verantwortlichen, Fristen und erwarteter Einsparung – und der Wirkungskontrolle nach der Umsetzung.",
    schritte: [["Anlegen", "„Neue Maßnahme“: Titel, Anlage, Priorität, Verantwortliche, Frist, erwartete Einsparung."], ["Umsetzen", "Status „In Umsetzung“."], ["Wirkung prüfen", "„Umgesetzt“ mit Datum: die Seite vergleicht den Verbrauch vorher und nachher."]], tipps: [], fragen: [] },
  { id: "iso", gruppe: "Verbessern & ISO 50001", titel: "ISO 50001, Audit, Bericht und Monatskommentar", seite: "iso", menue: "Verbessern & ISO 50001", rollen: ["energie", "gf", "admin"],
    wozu: "Begleitet das Energiemanagementsystem: Anforderungen, Energiepolitik, Ziele, Managementbewertung, Audits, Energiebericht und Monatskommentar.",
    schritte: [["Energieaudit nach DIN EN 16247", "Audit › „Energieaudit EN 16247“: Datengrundlage für den Energieauditor – Energieträger mit kWh, Kosten und CO₂, Monatsverlauf, Aufteilung auf die Anlagen, Kennzahlen je Tonne, Zähler, Maßnahmen mit Amortisation und Hinweise auf Datenlücken. Standardmäßig das letzte vollständige Jahr. Das Audit selbst führt eine qualifizierte Person durch."], ["KI-Hilfe im Audit", "In jeder Klausel (auch im Tablet-Modus) „KI-Hilfe für diese Klausel“: zusätzliche Auditfragen passend zu Ihren Daten, fehlende Nachweise und ein Formulierungsvorschlag für Feststellungen. „In Notizen übernehmen“ fügt den Vorschlag als gekennzeichneten Text ein. Die Bewertung trifft immer der Auditor."], ["Audit im Tablet-Modus", "Im geöffneten Audit „Tablet-Modus“: eine Klausel nach der anderen, große Bewertungsknöpfe, Notizen per Diktat, „Foto aufnehmen“ öffnet die Kamera; das Foto wird der Klausel als Nachweis angehängt. Nach dem Abschluss sind Fotos gesperrt; jede Fotodatei ist mit einer Prüfsumme gegen Veränderung geschützt."], ["Dossier für die Zertifizierungsstelle", "Audit › „Zertifizierungsdossier“: alle Nachweise in der Reihenfolge der Norm – Deckblatt mit Umsetzungsgrad, Kontext, Energiepolitik, energetische Bewertung mit EnPI und Ausgangsbasis, Ziele und Maßnahmen, Dokumente, Instandhaltung, interne Audits mit Feststellungen, Managementbewertung, Checkliste aller Anforderungen und offene Punkte. „Drucken / PDF“ erzeugt das Dokument für den externen Auditor."], ["Anforderungen", "Jede Anforderung bewerten (erfüllt, teilweise, offen) und die Feststellung notieren; „Im System“ zeigt vorhandene Nachweise."], ["Energiepolitik und Ziele", "Vorlage anpassen, freigeben; Ziele mit Kennzahl, Zielwert und Termin."], ["Audit", "Audit anlegen, Feststellungen erfassen, Maßnahmen ableiten, abschließen (mit Prüfsumme)."], ["Energiebericht", "Zeitraum wählen, ggf. Zusammenfassung ergänzen, „Drucken“ › „Als PDF speichern“."], ["Monatskommentar", "Monat wählen, „Mit KI schreiben“ oder selbst schreiben, Zahlen prüfen, speichern."]],
    tipps: ["Der KI-Entwurf ist ein Vorschlag; die Verantwortung bleibt beim Verfasser."], fragen: [] },
  { id: "ki", gruppe: "KI-Assistent", titel: "KI-Assistent", seite: "assistent", menue: "Roboter unten rechts (oder Seite „KI-Assistent“)", rollen: ["alle"],
    wozu: "Beantwortet Fragen in eigenen Worten zu allen Daten und zur Bedienung: Produktion, Energie, Kosten und Instandhaltung.",
    schritte: [
      ["Fragen", "Roboter unten rechts anklicken und in eigenen Worten fragen, z. B. „Welche Anlage hatte im März den höchsten Verbrauch je Tonne?“ oder „Was ist diese Woche in der Instandhaltung überfällig?“."],
      ["Diese Seite erklären", "„Diese Seite erklären“ erklärt die Seite, auf der Sie gerade sind."],
      ["Dinge erledigen lassen", "Der Assistent handelt direkt: „Störung melden: Hydraulikleck an Presse II, Anlage steht“ öffnet die Meldung vorausgefüllt; „Zeig die überfälligen Aufträge an Presse I“ öffnet die gefilterte Liste; „Öffne Energiekosten“ die Seite. Das funktioniert auch ohne KI-Dienst."],
      ["Ihr Tag heute", "Beim Öffnen zeigt der Assistent passend zu Ihrer Rolle, was heute wichtig ist (Stillstände, überfällige und heute fällige Aufträge, neue Störungen, Abnahmen, Ersatzteile). Ein Klick öffnet die passende Liste."],
      ["Nachfragen", "Unter jeder Antwort stehen passende Folgefragen zum Antippen."],
      ["Sprechen statt tippen", "Das Mikrofon im Eingabefeld nimmt die Frage per Sprache auf (Chrome, Edge, Handy)."],
      ["Verlauf", "Das Gespräch bleibt erhalten, auch wenn Sie das Fenster schließen. „Neues Gespräch“ beginnt von vorn."],
      ["Firmenwissen", "Unter „Firmenwissen“ tragen Mitarbeitende Fakten ein (z. B. Schichtzeiten); der Assistent nutzt sie bei jeder Antwort."]
    ],
    tipps: ["Der Assistent nennt Zahlen nur, wenn er sie gerade aus der Datenbank gelesen hat.", "Ohne KI-Dienst beantwortet er Bedienungsfragen weiterhin aus diesem Handbuch und einfache Zahlenfragen direkt aus den Daten.", "Bei wichtigen Entscheidungen die Zahlen auf der jeweiligen Seite gegenprüfen."],
    fragen: [["Der Assistent sagt, der KI-Dienst sei nicht verfügbar.", "Der Administrator prüft unter Verwaltung › Systemzustand die Karte „KI“ (Schlüssel, Guthaben)."]] },
  { id: "daten", gruppe: "Daten", titel: "Daten ansehen, pflegen und prüfen", seite: "tabellen", menue: "Daten › Daten ansehen / Datenqualität / KPI-Abgleich", rollen: ["energie", "admin"],
    wozu: "Direkter Blick in die Tabellen der Datenbank, Pflege von Werten und automatische Prüfung auf Lücken und Unstimmigkeiten.",
    schritte: [["Abgleich der Produktionsdaten", "Karte „Abgleich der Produktionsdaten“: Je Monat und für Presse I, Presse II und die UBC-Aufbereitung die Tonnen aus drei Quellen – Palettenprotokoll, Energiedaten und Monatsproduktion. Weichen sie um mehr als 10 % voneinander ab oder fehlt eine Quelle, ist das Feld orange und oben als Satz aufgeführt (zum Weitergeben an die Fachabteilung). Monate vor dem Start des Palettenprotokolls und der laufende Monat zählen nicht als Fehler."], ["Ansehen", "Tabelle links wählen, Jahr/Monat filtern oder suchen; „CSV“ exportiert."], ["Pflegen (Bearbeiter)", "Stift: bearbeiten; Kopieren: als neue Zeile; Papierkorb: löschen. „Mehrere Zeilen einfügen“ aus Excel mit Vorschau."], ["Datenqualität", "Rote und orange Punkte lesen, Ursache beheben, Seite neu öffnen."], ["KPI-Abgleich", "Gespeicherte gegen berechnete Kennzahlen; rote Zellen korrigieren."]], tipps: [], fragen: [] },
  { id: "verwaltung", gruppe: "Verwaltung", titel: "Benutzer, Sicherungen, Systemzustand, Protokoll", seite: "system", menue: "Verwaltung", rollen: ["admin"],
    wozu: "Aufgaben des Administrators: Zugänge, E-Mail, Datensicherung, Gesundheitscheck und Nachweis aller Änderungen.",
    schritte: [["Ersteinrichtung", "Beim ersten Anmelden eines Administrators öffnet sich der Assistent „Ersteinrichtung“ (später im Benutzermenü): Systemprüfung, Ausgangsbasis, Einsparziel, Strompreis und CO₂-Faktoren, Benutzer und E-Mail mit Test-E-Mail, Einstieg in die Instandhaltung. „Einrichtung abschließen“ beendet das automatische Öffnen."], ["Benutzer", "„Neuer Benutzer“: Name, Anmeldename, Rolle, erstes Passwort, E-Mail. Ausscheidende deaktivieren."], ["Sicherungen", "Automatisch jede Nacht; herunterladen und wiederherstellen unter Verwaltung › Benutzer › Sicherung. Dokumentdateien liegen im Spiegel „_dokumente“."], ["Systemzustand", "Rote, dann orange Karten lesen und „Was tun?“ befolgen; „Jetzt prüfen“."], ["Änderungsprotokoll", "Zeitraum, Benutzer oder Aktion wählen, Zeile aufklappen, CSV für die Auditakte."]],
    tipps: ["Systemzustand einmal pro Woche ansehen, auch ohne E-Mail."], fragen: [["Wie setze ich das Passwort eines Benutzers zurück?", "Der Benutzer nutzt „Passwort vergessen?“. Ohne E-Mail erzeugt der Administrator am Server einen Einmal-Code (Befehl im Administratorhandbuch)."]] }
];
const SCHNELLSTART = [
  { rolle: "produktion", titel: "Produktion / Schichtleitung", schritte: ["Störung melden: „Störung melden“ oben in der Instandhaltung wählen oder den QR-Code an der Anlage scannen.", "Priorität und Auswirkung als Karte wählen, kurz beschreiben, Foto aufnehmen, melden.", "Betriebsstunden erfassen, wenn die Anlage es verlangt (QR-Code › „Betriebsstunden erfassen“).", "Übersicht Produktion: Mengen des Jahres und Vergleich zum Vorjahr."], kapitel: ["stoerungen", "uebersicht", "unterwegs"] },
  { rolle: "werkstatt", titel: "Instandhaltung / Werkstatt", schritte: ["Instandhaltung › Übersicht › „Meine“: Ihre Aufträge.", "Auftrag öffnen, „Arbeit beginnen“, Material entnehmen, „Abschließen“ mit Befund und Betriebsbereitschaft.", "Neue Störungen bewerten und „Auftrag erstellen“.", "Störung nach Behebung mit Ursache schließen."], kapitel: ["ih-auftraege", "stoerungen", "ih-teile"] },
  { rolle: "leitung", titel: "Instandhaltungsleitung", schritte: ["Täglich den Leitstand prüfen: Rot und Orange zuerst.", "Erledigte Aufträge abnehmen.", "Neue Pläne als Entwurf anlegen, prüfen, freigeben.", "Monatlich Kontrolle › Datenqualität und Monatsbericht."], kapitel: ["instandhaltung", "ih-plaene", "ih-auswertung"] },
  { rolle: "energie", titel: "Energiemanagement", schritte: ["Energie & EnPI: Basisjahr, Ziel und Preis festlegen.", "Monatlich Prognose und Warnungen prüfen.", "Maßnahmen anlegen und Wirkung kontrollieren.", "ISO 50001 und Energiebericht pflegen."], kapitel: ["energie", "warnungen", "massnahmen", "iso"] },
  { rolle: "gf", titel: "Geschäftsführung", schritte: ["Cockpit: Kennzahlen auf einen Blick.", "Instandhaltung › Auswertung: Verfügbarkeit, Ausfall und Kosten je Anlage.", "Energiekosten: Kosten je Energieträger und je Tonne.", "Monatsbericht kommt per E-Mail."], kapitel: ["cockpit", "ih-auswertung", "kosten"] },
  { rolle: "admin", titel: "Administration", schritte: ["Benutzer anlegen, Rollen zuweisen (auch Instandhaltungsrollen).", "E-Mail einrichten und testen.", "Systemzustand wöchentlich prüfen; Sicherungen kontrollieren.", "Import aus SharePoint und Eskalationsempfänger einstellen."], kapitel: ["rollen", "verwaltung", "ih-auswertung"] }
];
const GLOSSAR = [
  ["Asset-ID", "Eindeutige Kennung einer Anlage, z. B. MRS-MEQ-BAG-01 (Bereich, Klasse, Nummer)."], ["Abnahme", "Prüfung eines erledigten Auftrags durch eine zweite Person (Vier-Augen-Prinzip)."],
  ["Baseline", "Erwarteter Energieverbrauch aus dem Basisjahr, abhängig von der Produktionsmenge."], ["Betriebsbereitschaft", "Ausdrückliche Bewertung nach einer Arbeit: Anlage betriebsbereit oder nicht."],
  ["CUSUM", "Aufsummierte Abweichung vom erwarteten Verbrauch; steigt bei Einsparung."], ["EnPI", "Energieleistungskennzahl: Energie je verarbeiteter Tonne (kWh/t)."],
  ["Eskalation", "Stufenweise Benachrichtigung bei überfälligen Aufträgen (5, 14, 30 Tage nach Fristende)."], ["Fristende", "Fälligkeit plus Toleranz; erst danach überfällig."],
  ["Folgeauftrag", "Automatisch verknüpfter Auftrag, wenn nach einer Arbeit noch etwas zu tun bleibt oder ein Mangel festgestellt wurde."], ["Freigabe", "Aktivierung eines Wartungsplans mit Name, Datum und Planversion."],
  ["Kritikalität", "Bedeutung einer Anlage: A hoch, B mittel, C niedrig."], ["Leitstand", "Übersicht der Instandhaltung mit Steuerband, Anlagen-Wand, 14-Tage-Vorschau und Arbeitsvorrat."],
  ["Mängelklasse", "Bei Prüfungen: kein, geringer, erheblicher oder gefährlicher Mangel."], ["MTTR", "Mittlere Reparaturzeit von der Störung bis zur Wiederinbetriebnahme."],
  ["Serienschlüssel", "Interner Schutz gegen doppelte Aufträge aus demselben Plan und Termin."], ["SEU", "Wesentlicher Energieeinsatz: die Anlagen mit dem größten Energieverbrauch."],
  ["Terminlogik", "Starr: ab Solltermin. Dynamisch: ab tatsächlicher Durchführung."], ["Toleranz", "Zeitraum nach der Fälligkeit, in dem ein Auftrag noch nicht als überfällig gilt."],
  ["Verfügbarkeit", "Anteil der geplanten Betriebszeit ohne Stillstand."], ["Wiederholstörung", "Gleiche Störungsart an derselben Anlage innerhalb von 90 Tagen."],
  ["Wiegeschein", "Beleg einer Anlieferung: Brutto − Tara = Netto, abzüglich Qualitätsabzug = bewertete Menge."]
];
const HB_STOPP = new Set("wie was wer wo wann warum kann konnen ich man mir mich mein meine meinen der die das den dem des ein eine einen einem einer und oder mit fur auf ist sind wird werden bitte gibt geht mache machen tue tun trage tragen finde finden soll sollte muss hier dort da im in an am zu zum zur von vom bei aus nach uber unter noch auch nur schon dann denn als wenn ob nicht kein keine erklare erklaere erklaren erklaeren ausfuhrlich ausfuehrlich genau bitte zeig zeige zeigen sag sage".split(" "));
function handbuchSuchen(frage, max = 4) {
  const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g, "ss");
  const worte = [...new Set(norm(frage).split(/[^a-z0-9]+/).filter(w => w.length > 2 && !HB_STOPP.has(w)))];
  const texte = HANDBUCH.map(k => ({ k, titel: norm(k.titel), text: norm([k.titel, k.wozu, k.menue, ...k.schritte.flat(), ...(k.tipps || []), ...(k.fragen || []).flat()].join(" ")) }));
  // pondération par rareté : un mot présent dans peu de chapitres compte davantage (« Wartungsplan » plus que « Warnung »)
  const gewicht = Object.fromEntries(worte.map(w => { const df = texte.filter(t => t.text.includes(w)).length; return [w, df ? Math.log((texte.length + 1) / df) : 0]; }));
  const treffer = texte.map(({ k, titel, text }) => ({ k, punkte: worte.reduce((s, w) => { const n = text.split(w).length - 1; return s + (n ? gewicht[w] * (1 + Math.log(n)) + (titel.includes(w) ? 3 * gewicht[w] : 0) : 0); }, 0) }))
    .filter(x => x.punkte > 0.3).sort((a, b) => b.punkte - a.punkte).slice(0, max);
  const begriffe = GLOSSAR.filter(([b]) => worte.some(w => norm(b).includes(w) || w.includes(norm(b))));
  return { kapitel: treffer.map(x => ({ id: x.k.id, titel: x.k.titel, menue: x.k.menue, wozu: x.k.wozu, schritte: x.k.schritte.map(([t, s]) => `${t}: ${s}`), tipps: x.k.tipps, fragen: x.k.fragen })), begriffe };
}

function systemPromptKomplett(jahr, benutzer, seite = benutzer?.seite) {
  const wissen = kiWissen();
  return `${systemPrompt(jahr)}

${ANALYSE_METHODE}

Allgemein:
- Beantworte jede Frage zum Unternehmen, zu seinen Daten und zur Bedienung dieser Software. Hole die Zahlen immer mit den Werkzeugen; erfinde nie Werte.
- Fehlen Daten für eine Antwort, sag genau, was fehlt und wo man es in der Software einträgt.
- Nenne bei Bedarf die passende Seite mit Menüweg, damit der Benutzer selbst nachsehen kann.
- Kennzahlen (KPI): Geht es um Stand, Überblick, Bilanz, Entwicklung oder Kennzahlen, zeige zuerst mit „darstellen“ (art „kennzahlen“) die 3 bis 6 wichtigsten KPI,
  jeweils mit Wert, Einheit und Vergleich (z. B. „−3,2 % ggü. Basis 2024“ oder „+5 % ggü. Vorjahr“), danach bei Bedarf Diagramme oder Tabellen.
  Typische KPI: Energieverbrauch, EnPI je Anlage und Standort, Energiekosten, Kosten je Tonne, CO₂ je Tonne, Spitzenlast, Grundlast, Zählerbilanz-Differenz,
  Erfüllungsgrad ISO 50001, offene und überfällige Maßnahmen, offene Störungen.
- Allgemeines Fachwissen (z. B. was ein EnPI ist, was ISO 50001 verlangt) darfst du erklären; kennzeichne es als allgemeines Wissen, wenn es nicht aus den Daten stammt.
- Antworte auf Deutsch, klar und für Nicht-Fachleute verständlich; Zahlen mit Einheit und Zeitraum.
- Nenne Zahlen aus dem Unternehmen nur, wenn du sie in diesem Gespräch mit einem Werkzeug gelesen hast.
- Der Benutzer heißt ${benutzer?.name || "unbekannt"} und hat die Rolle ${benutzer?.rolle || "leser"}. Heute ist ${new Date().toLocaleDateString("de-DE")}.
${seite?.label ? `- Der Benutzer ist gerade auf der Seite „${String(seite.label).slice(0, 80)}“ (Menügruppe ${String(seite.gruppe || "").slice(0, 60)}). „Diese Seite“ meint diese Seite.\n` : ""}- Für Fragen zur Bedienung („wie“, „wo“, „was bedeutet“) nutze zuerst das Werkzeug „handbuch“ und nenne den Menüweg; erfinde keine Funktionen.
- Beende jede Antwort mit genau einer letzten Zeile im Format „FOLGEFRAGEN: Frage 1 | Frage 2 | Frage 3“ – drei kurze, sinnvolle Anschlussfragen aus Sicht des Benutzers.

${SOFTWARE_HILFE}
${wissen.length ? `
Firmenwissen (von den Mitarbeitenden gepflegt; gilt als verlässlich und geht allgemeinen Annahmen vor):
${wissen.map(w => `- ${w.titel}: ${w.text}`).join("\n")}` : ""}`;
}

// ---------------------------------------------------------------------
// 7. Routes API + démarrage
// ---------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: "12mb" }));   // assez pour coller jusqu'à 1.000 lignes depuis Excel
app.use(express.static(path.join(DOSSIER, "dist")));   // interface React construite par « npm run build »

// ---------------------------------------------------------------------
// Application mobile (PWA) : manifeste, service hors ligne et icônes servis directement par le serveur
//   (aucun fichier à copier). Installation et mode hors ligne : uniquement en HTTPS (ou sur localhost).
// ---------------------------------------------------------------------
const PWA_ICONS = { "pwa-192.png": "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", "pwa-512.png": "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", "pwa-maskable-512.png": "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", "apple-touch-icon.png": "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", "favicon.png": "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" };   // logo MRS (globe) sur fond blanc
app.get("/favicon.ico", (req, res) => res.type("png").set("Cache-Control", "public, max-age=604800").send(Buffer.from(PWA_ICONS["favicon.png"], "base64")));
for (const [datei, b64] of Object.entries(PWA_ICONS)) {
  const bild = Buffer.from(b64, "base64");
  app.get(`/${datei}`, (req, res) => { res.type("png").set("Cache-Control", "public, max-age=604800").send(bild); });
}
app.get("/manifest.webmanifest", (req, res) => {
  res.type("application/manifest+json").send(JSON.stringify({
    name: process.env.STANDORT ? `${APP_NAME} · ${process.env.STANDORT}` : APP_NAME, short_name: APP_NAME.length > 12 ? APP_NAME.split(" ")[0] : APP_NAME,
    description: "Energie- und Produktionsdaten, Zählerablesung und Störmeldung", lang: "de", dir: "ltr",
    start_url: "/#unterwegs", scope: "/", display: "standalone", orientation: "any", background_color: "#14212B", theme_color: "#14212B",
    icons: [{ src: "/pwa-192.png", sizes: "192x192", type: "image/png" }, { src: "/pwa-512.png", sizes: "512x512", type: "image/png" },
            { src: "/pwa-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }],
    shortcuts: [{ name: "Zählerstand erfassen", url: "/#unterwegs", icons: [{ src: "/pwa-192.png", sizes: "192x192" }] },
                { name: "Cockpit", url: "/#cockpit", icons: [{ src: "/pwa-192.png", sizes: "192x192" }] }]
  }));
});
// service hors ligne : interface en cache (démarre sans réseau), dernières réponses GET de l'API en secours
app.get("/sw.js", (req, res) => {
  res.type("application/javascript").set("Cache-Control", "no-cache").send(`
const CACHE = "mrs-${VERSION}-${APP_STAND}";
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(["/", "/manifest.webmanifest", "/pwa-192.png"])).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== CACHE).map(x => caches.delete(x)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin) return;
  const merken = (antw) => { if (antw.ok) { const k = antw.clone(); caches.open(CACHE).then(c => c.put(r, k)); } return antw; };
  if (r.mode === "navigate") { e.respondWith(fetch(r).then(merken).catch(() => caches.match("/"))); return; }
  if (u.pathname.startsWith("/api/")) { e.respondWith(fetch(r).then(merken).catch(() => caches.match(r).then(x => x || new Response(JSON.stringify({ fehler: "Keine Verbindung zum Server." }), { status: 503, headers: { "Content-Type": "application/json" } })))); return; }
  e.respondWith(caches.match(r).then(x => x || fetch(r).then(merken)));
});`);
});

// ---------------------------------------------------------------------
// Connexion et rôles
//   leser      : tout voir, rien modifier
//   bearbeiter : en plus modifier les tables (si ALLOW_WRITE=true) et le plan d'actions
//   admin      : en plus gérer les utilisateurs et voir le protocole des modifications
// Comptes dans benutzer.json (mots de passe chiffrés avec scrypt), sessions en mémoire (8 h).
// Au tout premier démarrage, le compte administrateur se crée depuis le PC du serveur.
// ---------------------------------------------------------------------
const BENUTZER_DATEI = path.join(DATEN, "benutzer.json");
const ROLLEN = ["leser", "bearbeiter", "admin"];
const SITZUNG_MS = 8 * 3600 * 1000;
const sitzungen = new Map();                 // jeton → { login, ablauf }
const fehlversuche = new Map();              // ip → { n, bis }

function benutzerLesen() {
  try { return JSON.parse(fs.readFileSync(BENUTZER_DATEI, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return []; throw new Error(`benutzer.json ist beschädigt: ${err.message}`); }
}
function benutzerSchreiben(liste) {
  const tmp = BENUTZER_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(liste, null, 2), "utf8");
  fs.renameSync(tmp, BENUTZER_DATEI);
}
function pwHash(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(String(pw), salt, 64).toString("hex")}`;
}
function pwStimmt(pw, gespeichert) {
  const [salt, h] = String(gespeichert || "").split(":");
  if (!salt || !h) return false;
  const a = crypto.scryptSync(String(pw ?? ""), salt, 64), b = Buffer.from(h, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const oeffentlich = (b) => ({ login: b.login, name: b.name, rolle: b.rolle, aktiv: b.aktiv !== false, letzteAnmeldung: b.letzteAnmeldung ?? null, erstellt: b.erstellt ?? null,
  email: b.email ?? null, ihRolle: b.ihRolle ?? null, abo: { woche: !!b.abo?.woche, monat: !!b.abo?.monat, kritisch: !!b.abo?.kritisch, fristen: !!b.abo?.fristen } , cockpit: Array.isArray(b.cockpit) ? b.cockpit : null, profil: b.profil ?? null });
// adresse et abonnements (création / modification par l'admin)
function emailUndAbo(ziel, d) {
  if (d.email !== undefined) {
    const e = String(d.email ?? "").trim();
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) { const x = new Error("Bitte eine gültige E-Mail-Adresse eingeben."); x.status = 400; throw x; }
    ziel.email = e || null;
  }
  if (d.abo) ziel.abo = { woche: !!d.abo.woche, monat: !!d.abo.monat, kritisch: !!d.abo.kritisch, fristen: !!d.abo.fristen };
}
const istLokal = (req) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
const kekse = (req) => Object.fromEntries((req.headers.cookie || "").split(";").map(x => x.trim()).filter(Boolean)
  .map(x => { const i = x.indexOf("="); return [x.slice(0, i), decodeURIComponent(x.slice(i + 1))]; }));
const fehler400 = (t, status = 400) => { const e = new Error(t); e.status = status; return e; };

function sitzungVon(req) {
  const t = kekse(req).mrs_sitzung;
  const s = t && sitzungen.get(t);
  if (!s || s.ablauf < Date.now()) { if (t) sitzungen.delete(t); return null; }
  const b = benutzerLesen().find(x => x.login === s.login && x.aktiv !== false);
  if (!b) { sitzungen.delete(t); return null; }
  s.ablauf = Date.now() + SITZUNG_MS;        // la session se prolonge tant qu'on travaille
  return { token: t, benutzer: b };
}
function sitzungStarten(res, login) {
  const t = crypto.randomBytes(32).toString("hex");
  sitzungen.set(t, { login, ablauf: Date.now() + SITZUNG_MS });
  res.setHeader("Set-Cookie", `mrs_sitzung=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SITZUNG_MS / 1000}`);
}
const sitzungenBeenden = (login) => { for (const [t, s] of sitzungen) if (s.login === login) sitzungen.delete(t); };
function pruefeNeu(d, liste, neu = true) {
  const login = String(d.login ?? "").trim().toLowerCase();
  const name = String(d.name ?? "").trim().slice(0, 80);
  if (neu && !/^[a-z0-9._-]{3,32}$/.test(login)) throw fehler400("Benutzername: 3 bis 32 Zeichen, nur Buchstaben, Ziffern, Punkt, Bindestrich, Unterstrich.");
  if (neu && liste.some(x => x.login === login)) throw fehler400("Diesen Benutzernamen gibt es schon.");
  if (!name) throw fehler400("Bitte einen Namen eingeben.");
  if (d.rolle !== undefined && !ROLLEN.includes(d.rolle)) throw fehler400("Ungültige Rolle.");
  if ((neu || d.passwort) && String(d.passwort ?? "").length < 8) throw fehler400("Das Passwort muss mindestens 8 Zeichen haben.");
  return { login, name };
}

// version publique : sert à vérifier qu'interface et serveur proviennent de la même livraison
const APP_STAND = "2026-12-07h";
app.get("/api/version", (req, res) => res.json({ stand: APP_STAND }));
// ---------------------------------------------------------------------
// Aucune trace de la base dans les réponses d'erreur : adresse, noms de tables, messages SQL bruts → texte neutre (détail dans le protocole du serveur)
// ---------------------------------------------------------------------
const SQL_FEHLER = /invalid (object|column) name|login failed|failed to connect|connection (is closed|lost)|econnrefused|etimeout|esocket|requesterror|conversion failed|syntax near|permission was denied|could not find|timeout expired|deadlock|cannot (insert|open)|violation of|sql server|tedious|mssql/i;
function fehlerNeutral(t) {
  const text = String(t ?? "");
  if (SQL_FEHLER.test(text)) return "Die Daten konnten gerade nicht aus der Datenbank gelesen werden. Bitte später erneut versuchen oder den Administrator informieren.";
  return text.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/\S*)?/g, "Datenbank-Server").replace(/(?:(?:die|der) )?(?:Tabelle )?\[?dbo\]?\.\[?[A-Za-z0-9_-]+\]?/gi, "eine Datenbanktabelle");
}
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (b) => {
    if (b && typeof b === "object" && typeof b.fehler === "string") {
      const neu = fehlerNeutral(b.fehler);
      if (neu !== b.fehler) { console.error(`[Fehler] ${req.method} ${req.path}: ${b.fehler}`); b = { ...b, fehler: neu }; }
    }
    return json(b);
  };
  next();
});

app.get("/api/auth/status", (req, res) => {
  const liste = benutzerLesen(), s = sitzungVon(req);
  res.json({ eingerichtet: liste.length > 0, einrichtungErlaubt: istLokal(req), benutzer: s ? oeffentlich(s.benutzer) : null, marke: { name: APP_NAME, untertitel: APP_UNTERTITEL, standort: STANDORT || null, standorte: STANDORTE } });
});
app.post("/api/auth/einrichten", (req, res) => {
  try {
    const liste = benutzerLesen();
    if (liste.length) throw fehler400("Die Anmeldung ist bereits eingerichtet.", 409);
    if (!istLokal(req)) throw fehler400("Die Einrichtung ist nur direkt am Server-PC möglich.", 403);
    const { login, name } = pruefeNeu(req.body, liste);
    const jetzt = new Date().toISOString();
    benutzerSchreiben([{ login, name, rolle: "admin", aktiv: true, hash: pwHash(req.body.passwort), erstellt: jetzt, letzteAnmeldung: jetzt }]);
    protokoll({ aktion: "BENUTZER EINRICHTEN", wer: login, tabelle: "benutzer.json", neu: { login, name, rolle: "admin" } });
    sitzungStarten(res, login);
    res.json({ benutzer: oeffentlich({ login, name, rolle: "admin" }) });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/auth/anmelden", (req, res) => {
  const ip = req.socket.remoteAddress, f = fehlversuche.get(ip);
  if (f && f.bis > Date.now()) return res.status(429).json({ fehler: `Zu viele Fehlversuche. Bitte in ${Math.ceil((f.bis - Date.now()) / 1000)} Sekunden erneut versuchen.` });
  const liste = benutzerLesen();
  const b = liste.find(x => x.login === String(req.body?.login ?? "").trim().toLowerCase());
  if (!b || b.aktiv === false || !pwStimmt(req.body?.passwort, b.hash)) {
    const n = (f?.n || 0) + 1;
    fehlversuche.set(ip, { n, bis: n >= 5 ? Date.now() + 60000 : 0 });
    return res.status(401).json({ fehler: "Benutzername oder Passwort ist falsch." });
  }
  fehlversuche.delete(ip);
  b.letzteAnmeldung = new Date().toISOString();
  benutzerSchreiben(liste);
  sitzungStarten(res, b.login);
  res.json({ benutzer: oeffentlich(b) });
});
// mot de passe oublié : code par e-mail (réponse toujours identique, pour ne pas révéler les comptes)
app.post("/api/auth/passwort-vergessen", async (req, res) => {
  const ip = req.socket.remoteAddress, f = fehlversuche.get(`code|${ip}`);
  if (f && f.bis > Date.now()) return res.status(429).json({ fehler: "Zu viele Anfragen. Bitte in einigen Minuten erneut versuchen." });
  fehlversuche.set(`code|${ip}`, { n: (f?.n || 0) + 1, bis: (f?.n || 0) + 1 >= 3 ? Date.now() + 10 * 60000 : 0 });
  const login = String(req.body?.login ?? "").trim().toLowerCase();
  const b = benutzerLesen().find(x => x.login === login && x.aktiv !== false);
  let gesendet = false;
  if (b?.email && mailer) {
    try {
      const code = codeAnlegen(login, 15, "email");
      const html = mailRahmen("Passwort zurücksetzen", `Angefordert am ${new Date().toLocaleString("de-DE")}`,
        `<p>Ihr Einmal-Code für <b>${esc(b.name)}</b> (${esc(login)}):</p><p style="font-size:26px;font-weight:700;letter-spacing:.12em;font-family:Consolas,monospace">${code}</p>
         <p>Der Code ist 15 Minuten gültig und kann nur einmal benutzt werden. Auf der Anmeldeseite „Passwort vergessen?“ wählen und den Code mit einem neuen Passwort eingeben.</p>
         <p style="color:#5F6B76;font-size:12px">Sie haben das nicht angefordert? Dann diese E-Mail ignorieren; Ihr Passwort bleibt unverändert.</p>`, { text: "Zur Anmeldung", url: APP_URL });
      await mailSenden(b.email, `${APP_NAME}: Code zum Zurücksetzen des Passworts`, html, textVersion(html), "passwort");
      gesendet = true;
      protokoll({ aktion: "PASSWORT-CODE (E-MAIL)", wer: login, tabelle: "benutzer.json" });
    } catch (err) { console.error("[Passwort vergessen]", err.message); }
  }
  res.json({ ok: true, emailMoeglich: !!mailer, hinweis: "Wenn das Konto existiert und eine E-Mail-Adresse hinterlegt ist, wurde ein Code gesendet." , ...(process.env.NODE_ENV === "test" ? { gesendet } : {}) });
});
app.post("/api/auth/passwort-zuruecksetzen", (req, res) => {
  try {
    const ip = req.socket.remoteAddress, f = fehlversuche.get(ip);
    if (f && f.bis > Date.now()) throw fehler400(`Zu viele Fehlversuche. Bitte in ${Math.ceil((f.bis - Date.now()) / 1000)} Sekunden erneut versuchen.`, 429);
    const login = String(req.body?.login ?? "").trim().toLowerCase(), neu = String(req.body?.neu ?? "");
    if (neu.length < 8) throw fehler400("Das neue Passwort muss mindestens 8 Zeichen haben.");
    const codes = codesLesen(), c = codes.find(x => x.login === login);
    const falsch = () => { const n = (fehlversuche.get(ip)?.n || 0) + 1; fehlversuche.set(ip, { n, bis: n >= 5 ? Date.now() + 60000 : 0 }); };
    if (!c) { falsch(); throw fehler400("Der Code ist ungültig oder abgelaufen. Bitte einen neuen Code anfordern."); }
    if (c.hash !== codeHash(req.body?.code)) {
      c.versuche = (c.versuche || 0) + 1; falsch();
      codesSchreiben(c.versuche >= 5 ? codes.filter(x => x !== c) : codes);
      throw fehler400(c.versuche >= 5 ? "Zu viele falsche Eingaben: der Code wurde gesperrt. Bitte einen neuen Code anfordern." : "Der Code ist falsch.");
    }
    const liste = benutzerLesen(), b = liste.find(x => x.login === login && x.aktiv !== false);
    if (!b) throw fehler400("Der Code ist ungültig oder abgelaufen. Bitte einen neuen Code anfordern.");
    b.hash = pwHash(neu); benutzerSchreiben(liste);
    codesSchreiben(codes.filter(x => x !== c));
    sitzungenBeenden(login); fehlversuche.delete(ip);
    protokoll({ aktion: "PASSWORT ZURÜCKGESETZT", wer: login, tabelle: "benutzer.json", neu: { ueber: c.quelle === "server" ? "Code vom Server" : "Code per E-Mail" } });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/auth/abmelden", (req, res) => {
  const t = kekse(req).mrs_sitzung;
  if (t) sitzungen.delete(t);
  res.setHeader("Set-Cookie", "mrs_sitzung=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
  res.json({ ok: true });
});

// toutes les autres routes /api demandent une session
app.use("/api", (req, res, next) => {
  if (req.path.startsWith("/auth/")) return next();
  const s = sitzungVon(req);
  if (!s) return res.status(401).json({ fehler: "Bitte anmelden.", anmeldung: true });
  req.benutzer = s.benutzer;
  next();
});
const nurAdmin = (req) => { if (req.benutzer.rolle !== "admin") throw fehler400("Nur für Administratoren.", 403); };

app.post("/api/auth/passwort", (req, res) => {
  const s = sitzungVon(req);
  if (!s) return res.status(401).json({ fehler: "Bitte anmelden.", anmeldung: true });
  try {
    const liste = benutzerLesen(), b = liste.find(x => x.login === s.benutzer.login);
    if (!pwStimmt(req.body?.alt, b.hash)) throw fehler400("Das bisherige Passwort ist falsch.");
    if (String(req.body?.neu ?? "").length < 8) throw fehler400("Das neue Passwort muss mindestens 8 Zeichen haben.");
    b.hash = pwHash(req.body.neu);
    benutzerSchreiben(liste);
    protokoll({ aktion: "PASSWORT GEÄNDERT", wer: b.login, tabelle: "benutzer.json" });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// --- gestion des utilisateurs (admin) ---
app.get("/api/benutzer", (req, res) => { try { nurAdmin(req); res.json(benutzerLesen().map(oeffentlich)); } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); } });
// rôle Instandhaltung et domaine de travail fixés par l'administrateur (vide : automatique / au choix de la personne)
function zuordnungSetzen(b, body) {
  if ("ihRolle" in (body || {})) {
    const v = body.ihRolle || null;
    if (v && !IH_ROLLEN[v]) throw fehler400("Unbekannte Rolle in der Instandhaltung.");
    b.ihRolle = v;
  }
  if ("profil" in (body || {})) {
    const v = body.profil || null;
    if (v && !PROFILE_SERVER.includes(v)) throw fehler400("Unbekannter Arbeitsbereich.");
    if ((b.profil ?? null) !== v) { b.profil = v; b.cockpit = null; }   // le Cockpit reprend la composition du domaine
  }
}
app.post("/api/benutzer", (req, res) => {
  try {
    nurAdmin(req);
    const liste = benutzerLesen();
    const { login, name } = pruefeNeu(req.body, liste);
    const neu = { login, name, rolle: req.body.rolle || "leser", aktiv: true, hash: pwHash(req.body.passwort), erstellt: new Date().toISOString(), letzteAnmeldung: null };
    emailUndAbo(neu, req.body);
    zuordnungSetzen(neu, req.body);
    benutzerSchreiben([...liste, neu]);
    protokoll({ aktion: "BENUTZER NEU", wer: req.benutzer.login, tabelle: "benutzer.json", neu: oeffentlich(neu) });
    res.json(oeffentlich(neu));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/benutzer/:login", (req, res) => {
  try {
    nurAdmin(req);
    const liste = benutzerLesen(), b = liste.find(x => x.login === req.params.login);
    if (!b) throw fehler400("Benutzer nicht gefunden.", 404);
    const { name } = pruefeNeu({ ...req.body, name: req.body.name ?? b.name }, liste, false);
    const rolle = req.body.rolle ?? b.rolle, aktiv = req.body.aktiv ?? (b.aktiv !== false);
    const adminsDanach = liste.filter(x => (x.login === b.login ? rolle === "admin" && aktiv : x.rolle === "admin" && x.aktiv !== false)).length;
    if (!adminsDanach) throw fehler400("Es muss mindestens ein aktiver Administrator bleiben.");
    const alt = oeffentlich(b);
    Object.assign(b, { name, rolle, aktiv });
    emailUndAbo(b, req.body);
    zuordnungSetzen(b, req.body);
    if (req.body.passwort) b.hash = pwHash(req.body.passwort);
    benutzerSchreiben(liste);
    if (!aktiv || req.body.passwort || rolle !== alt.rolle) sitzungenBeenden(b.login);
    protokoll({ aktion: "BENUTZER ÄNDERN", wer: req.benutzer.login, tabelle: "benutzer.json", alt, neu: { ...oeffentlich(b), passwortNeu: !!req.body.passwort } });
    res.json(oeffentlich(b));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/benutzer/:login", (req, res) => {
  try {
    nurAdmin(req);
    if (req.params.login === req.benutzer.login) throw fehler400("Sie können sich nicht selbst löschen.");
    const liste = benutzerLesen(), b = liste.find(x => x.login === req.params.login);
    if (!b) throw fehler400("Benutzer nicht gefunden.", 404);
    benutzerSchreiben(liste.filter(x => x.login !== b.login));
    sitzungenBeenden(b.login);
    protokoll({ aktion: "BENUTZER LÖSCHEN", wer: req.benutzer.login, tabelle: "benutzer.json", alt: oeffentlich(b) });
    res.json({ geloescht: 1 });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// ---------------------------------------------------------------------
// Sauvegardes automatiques (chaque nuit + au démarrage si la dernière a plus de 24 h)
//   BACKUP_ORDNER  dossier des sauvegardes (défaut : ./sicherungen)
//   BACKUP_ZIEL    deuxième copie, par ex. un partage réseau \\server\\freigabe\\mrs (optionnel)
//   BACKUP_ANZAHL  nombre de sauvegardes gardées (défaut : 30)
//   BACKUP_STUNDE  heure de la sauvegarde nocturne (défaut : 2)
// La .env n'est PAS sauvegardée (elle contient des mots de passe) : la garder à part.
// ---------------------------------------------------------------------
const SICHERUNG_DATEIEN = ["schichtbuch.json", "stillstaende.json", "crm.json", "instandhaltung.json", "benutzer.json", "massnahmen.json", "kommentare.json", "einstellungen.json", "anlagen.json", "wartung.json", "zaehler.json", "iso50001.json", "papierkorb.json", "ki-wissen.json", "ki-feedback.json", "audits.json", "aenderungen.log"];
const WIEDERHERSTELLBAR = ["schichtbuch.json", "stillstaende.json", "crm.json", "instandhaltung.json", "benutzer.json", "massnahmen.json", "kommentare.json", "einstellungen.json", "anlagen.json", "wartung.json", "zaehler.json", "iso50001.json"];
const BACKUP_ORDNER = path.resolve(DATEN, env("BACKUP_ORDNER", "sicherungen"));
const BACKUP_ZIEL = env("BACKUP_ZIEL", "") ? path.resolve(env("BACKUP_ZIEL")) : null;
const BACKUP_ANZAHL = Math.max(3, parseInt(env("BACKUP_ANZAHL", "30"), 10) || 30);
const BACKUP_STUNDE = Math.min(23, Math.max(0, parseInt(env("BACKUP_STUNDE", "2"), 10) || 2));
const SICHERUNG_NAME = /^\d{4}-\d{2}-\d{2}_\d{6}(_[a-z]+)?$/;

function sicherungenListe() {
  try {
    return fs.readdirSync(BACKUP_ORDNER).filter(n => SICHERUNG_NAME.test(n)).sort().reverse().map(name => {
      const dateien = fs.readdirSync(path.join(BACKUP_ORDNER, name));
      const groesse = dateien.reduce((s, d) => s + fs.statSync(path.join(BACKUP_ORDNER, name, d)).size, 0);
      const [d, t, art] = name.split("_");
      return { name, zeit: new Date(`${d}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`).toISOString(), art: art || "auto", dateien, groesse };
    });
  } catch { return []; }
}
function sichern(art = "auto") {
  const jetzt = new Date(), z = (n) => String(n).padStart(2, "0");
  const name = `${jetzt.getFullYear()}-${z(jetzt.getMonth() + 1)}-${z(jetzt.getDate())}_${z(jetzt.getHours())}${z(jetzt.getMinutes())}${z(jetzt.getSeconds())}${art === "auto" ? "" : `_${art}`}`;
  const ziel = path.join(BACKUP_ORDNER, name);
  fs.mkdirSync(ziel, { recursive: true });
  const kopiert = [];
  for (const d of SICHERUNG_DATEIEN) {
    const quelle = path.join(DATEN, d);
    if (fs.existsSync(quelle)) { fs.copyFileSync(quelle, path.join(ziel, d)); kopiert.push(d); }
  }
  if (!kopiert.length && art === "auto") { fs.rmSync(ziel, { recursive: true, force: true }); return null; }   // rien à sauvegarder encore
  // documents téléversés (Werksplan, Instandhaltung) : un miroir unique, seuls les nouveaux fichiers sont copiés (pas de copie par sauvegarde)
  const spiegel = (quelle, nach) => {
    let n = 0;
    const lauf = (q, z) => { if (!fs.existsSync(q)) return; for (const e of fs.readdirSync(q, { withFileTypes: true })) {
      const a = path.join(q, e.name), b = path.join(z, e.name);
      if (e.isDirectory()) lauf(a, b); else if (!fs.existsSync(b) || fs.statSync(b).size !== fs.statSync(a).size) { fs.mkdirSync(z, { recursive: true }); fs.copyFileSync(a, b); n++; } } };
    lauf(quelle, nach); return n;
  };
  try {
    let dok = 0;
    for (const ordner of ["dokumente", "ih-dokumente", "audit-dokumente"]) {
      dok += spiegel(path.join(DATEN, ordner), path.join(BACKUP_ORDNER, "_dokumente", ordner));
      if (BACKUP_ZIEL) dok += spiegel(path.join(DATEN, ordner), path.join(BACKUP_ZIEL, "_dokumente", ordner));
    }
    if (dok) kopiert.push(`${dok} neue Dokumentdateien`);
  } catch (err) { console.error("[Sicherung] Dokumente:", err.message); }
  if (BACKUP_ZIEL) {
    try { fs.cpSync(ziel, path.join(BACKUP_ZIEL, name), { recursive: true }); }
    catch (err) { console.error(`[Sicherung] Zweite Kopie nach ${BACKUP_ZIEL} fehlgeschlagen:`, err.message); }
  }
  // seules les sauvegardes automatiques sont supprimées au-delà de BACKUP_ANZAHL
  const auto = sicherungenListe().filter(x => x.art === "auto");
  for (const alt of auto.slice(BACKUP_ANZAHL)) fs.rmSync(path.join(BACKUP_ORDNER, alt.name), { recursive: true, force: true });
  console.log(`[Sicherung] ${name}: ${kopiert.join(", ") || "keine Dateien"}`);
  return name;
}
function naechtlicheSicherung() {
  const letzte = sicherungenListe().find(x => x.art === "auto");
  if (!letzte || Date.now() - new Date(letzte.zeit) > 24 * 3600 * 1000) { try { sichern("auto"); } catch (err) { console.error("[Sicherung]", err.message); } }
  const n = new Date(), next = new Date(n); next.setHours(BACKUP_STUNDE, 0, 0, 0);
  if (next <= n) next.setDate(next.getDate() + 1);
  setTimeout(() => { try { sichern("auto"); } catch (err) { console.error("[Sicherung]", err.message); } naechtlicheSicherung(); }, next - n);
}

// ---------------------------------------------------------------------
// Systemzustand : 12 contrôles (base, sauvegarde, disque, e-mail, fraîcheur des données, erreurs …)
//   page pour les administrateurs + contrôle toutes les heures, e-mail aux administrateurs en cas d'erreur
// ---------------------------------------------------------------------
function ordnerGroesse(p, tiefe = 0) {
  if (tiefe > 6) return 0;
  let s = 0;
  try { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const v = path.join(p, e.name); s += e.isDirectory() ? ordnerGroesse(v, tiefe + 1) : fs.statSync(v).size; } } catch { /* illisible */ }
  return s;
}
const mb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(0.1, b / 1e6).toFixed(1)} MB`);
async function systemPruefen() {
  const p = [], add = (key, titel, status, wert, text, hinweis = null) => p.push({ key, titel, status, wert, text, hinweis });
  // 1. base de données
  const t0 = Date.now();
  try {
    const r = await Promise.race([(await pool()).request().query("SELECT @@VERSION AS v, DB_NAME() AS db"), new Promise((_, n) => setTimeout(() => n(new Error("keine Antwort nach 15 s")), 15000))]);
    const ms = Date.now() - t0;
    add("db", "Datenbank", ms > 3000 ? "warnung" : "ok", `${ms} ms`, "Die Datenbank ist verbunden.", ms > 3000 ? "Die Datenbank antwortet langsam: Netzwerk und Auslastung des Datenbank-Servers prüfen." : null);
  } catch (err) { console.error(`[DB] Systemprüfung: ${err.message}`); add("db", "Datenbank", "fehler", "keine Verbindung", "Die Datenbank ist nicht erreichbar.", "Datenbank-Dienst, Netzwerk und Zugangsdaten in der .env prüfen (Details im Server-Protokoll)."); }
  // 2. sauvegarde
  const sg = sicherungenListe(), letzte = sg[0];
  if (!letzte) add("sicherung", "Datensicherung", "fehler", "keine", "Es gibt noch keine Sicherung.", "Unter „Benutzer › Sicherung“ eine Sicherung anlegen; prüfen, ob der Ordner beschreibbar ist.");
  else {
    const h = (Date.now() - new Date(letzte.zeit)) / 3600000, zweit = BACKUP_ZIEL ? fs.existsSync(BACKUP_ZIEL) : null;
    add("sicherung", "Datensicherung", h > 72 || zweit === false ? "fehler" : h > 26 ? "warnung" : "ok", h < 1 ? "vor weniger als 1 h" : h < 48 ? `vor ${Math.round(h)} h` : `vor ${Math.round(h / 24)} Tagen`,
      `${sg.length} Sicherungen vorhanden${BACKUP_ZIEL ? (zweit ? `, Kopie nach ${BACKUP_ZIEL}` : `; das zweite Ziel ${BACKUP_ZIEL} ist NICHT erreichbar`) : ", nur auf diesem Server"}.`,
      h > 26 ? "Die nächtliche Sicherung ist ausgeblieben: Server-Protokoll prüfen." : zweit === false ? "Netzlaufwerk oder Pfad von BACKUP_ZIEL prüfen." : !BACKUP_ZIEL ? "Empfehlung: BACKUP_ZIEL auf ein anderes Laufwerk oder einen Netzwerkpfad setzen, damit die Sicherung einen Serverausfall übersteht." : null);
  }
  // 3. espace disque
  try {
    const f = fs.statfsSync(DATEN), frei = f.bavail * f.bsize, ges = f.blocks * f.bsize, q = ges ? frei / ges : 1;
    add("platz", "Speicherplatz", frei < 1e9 ? "fehler" : frei < 5e9 || q < 0.05 ? "warnung" : "ok", `${mb(frei)} frei`, `${Math.round(q * 100)} % des Laufwerks frei (von ${mb(ges)}).`,
      frei < 5e9 || q < 0.05 ? "Speicher freigeben oder das Laufwerk vergrößern; alte Sicherungen werden automatisch gelöscht (BACKUP_ANZAHL)." : null);
  } catch { add("platz", "Speicherplatz", "info", "unbekannt", "Der freie Speicher konnte nicht ermittelt werden."); }
  // 4. dossier de données
  const daten = ordnerGroesse(DATEN), protokollGr = (() => { try { return fs.statSync(path.join(DATEN, "aenderungen.log")).size; } catch { return 0; } })();
  add("daten", "Datenordner", protokollGr > 200e6 ? "warnung" : "ok", mb(daten), `Benutzer, Zähler, Dokumente, Sicherungen; davon Änderungsprotokoll ${mb(protokollGr)}.`,
    protokollGr > 200e6 ? "Das Änderungsprotokoll ist sehr groß: alte Einträge archivieren (Datei aenderungen.log umbenennen)." : null);
  // 5. e-mail
  if (!mailer) add("mail", "E-Mail-Versand", "info", "nicht eingerichtet", "Benachrichtigungen, Berichte und Systemmeldungen werden nicht versendet.", "SMTP_HOST, SMTP_USER und SMTP_PASS in der .env eintragen.");
  else {
    const letzteMail = zustandLesen().verlauf?.[0];
    try {
      await Promise.race([mailer.verify(), new Promise((_, n) => setTimeout(() => n(new Error("Zeitüberschreitung")), 10000))]);
      add("mail", "E-Mail-Versand", letzteMail && letzteMail.ok === false ? "warnung" : "ok", "erreichbar",
        letzteMail ? `Letzte E-Mail ${new Date(letzteMail.zeit).toLocaleString("de-DE")}: ${letzteMail.ok ? "gesendet" : `fehlgeschlagen (${letzteMail.fehler})`}.` : "Mailserver erreichbar; noch keine E-Mail gesendet.",
        letzteMail?.ok === false ? "Die letzte E-Mail ist fehlgeschlagen: Empfängeradresse und Mailserver-Protokoll prüfen." : null);
    } catch (err) { add("mail", "E-Mail-Versand", "fehler", "nicht erreichbar", err.message, "Mailserver, Zugangsdaten und Firewall (Port SMTP_PORT) prüfen."); }
  }
  // 6. et 7. fraîcheur des données (le mois en cours n'est en général pas encore saisi)
  const jetzt = new Date();
  const letzterMonat = async (fn) => { for (const j of [jetzt.getFullYear(), jetzt.getFullYear() - 1]) { const d = await fn(j); const m = Math.max(0, ...(d.aktuell || []).map(x => Number(x.Monat) || 0)); if (m) return { j, m }; } return null; };
  for (const [key, titel, fn] of [["produktion", "Produktionsdaten", produktion], ["energie", "Energiedaten", energie]]) {
    try {
      const x = await letzterMonat(fn);
      const alter = x ? (jetzt.getFullYear() - x.j) * 12 + jetzt.getMonth() + 1 - x.m : null;
      add(key, titel, alter == null ? "fehler" : alter <= 2 ? "ok" : alter === 3 ? "warnung" : "fehler", x ? `bis ${String(x.m).padStart(2, "0")}/${x.j}` : "keine Daten",
        x ? (alter <= 1 ? "Aktuell." : `Der letzte erfasste Monat liegt ${alter} Monate zurück.`) : "In den letzten zwei Jahren wurden keine Daten gefunden.",
        alter == null || alter > 2 ? "Prüfen, ob die Daten in die Datenbank übertragen werden (Import, Schnittstelle, manuelle Eingabe)." : null);
    } catch (err) { add(key, titel, "fehler", "nicht lesbar", err.message); }
  }
  // 8. assistant IA
  if (KI_GATEWAY) {
    let erreichbar = false, fehlerText = "";
    try { const r = await fetch(KI_GATEWAY, { signal: AbortSignal.timeout(5000) }); erreichbar = r.status < 500; } catch (err) { fehlerText = err.message; }
    add("gateway", "KI-Gateway", erreichbar ? "warnung" : "fehler", erreichbar ? "erreichbar" : "nicht erreichbar",
      `${KI_GATEWAY}${erreichbar ? "" : ` (${fehlerText || "keine Antwort"})`}. Fragen und Unternehmensdaten gehen über diesen Router an die dort eingestellten Anbieter; es können auch andere Modelle als Claude antworten.`,
      erreichbar ? "Im Router nur Anbieter eintragen, denen das Unternehmen die Daten anvertrauen darf (Datenschutz). Den Selbsttest regelmäßig ausführen." : "Den Router (z. B. OmniRoute) starten bzw. die Adresse KI_GATEWAY_URL prüfen. Läuft die Software in Docker, statt localhost host.docker.internal verwenden.");
  }
  if (KI_LOKAL) {
    try {
      const r = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5000) });
      const modelle = r.ok ? ((await r.json()).models || []).map(m => m.name) : [];
      const da = modelle.some(n => n === OLLAMA_MODEL || n.split(":")[0] === OLLAMA_MODEL.split(":")[0] && !OLLAMA_MODEL.includes(":"));
      add("lokal", "Lokale KI (Ollama)", r.ok && da ? "ok" : "fehler", r.ok ? (da ? OLLAMA_MODEL : "Modell fehlt") : `HTTP ${r.status}`,
        r.ok ? (da ? `Erreichbar unter ${OLLAMA_URL}; beantwortet einfache Fragen kostenlos.` : `Ollama läuft, aber das Modell ${OLLAMA_MODEL} ist nicht geladen (vorhanden: ${modelle.join(", ") || "keine"}).`) : "Ollama antwortet nicht korrekt.",
        r.ok && da ? null : r.ok ? `Auf dem Server ausführen: ollama pull ${OLLAMA_MODEL}` : "Ollama-Dienst prüfen.");
    } catch (err) {
      add("lokal", "Lokale KI (Ollama)", "fehler", "nicht erreichbar", `${OLLAMA_URL}: ${err.message}`,
        "Ollama starten; damit Docker es erreicht, muss Ollama auf allen Adressen lauschen (OLLAMA_HOST=0.0.0.0) und im docker-compose.yml extra_hosts gesetzt sein.");
    }
  }
  if (claude) {
    try {
      await claude.messages.create({ model: MODELL, max_tokens: 1, messages: [{ role: "user", content: "ok" }] }, { timeout: 20000 });
      add("claude", "Claude-Verbindung", "ok", "Schlüssel gültig", `Testanfrage an ${MODELL}${KI_GATEWAY ? ` über ${KI_GATEWAY}` : ""} erfolgreich.`);
    } catch (err) {
      add("claude", "Claude-Verbindung", err.status === 429 ? "warnung" : "fehler", err.status ? `Fehler ${err.status}` : "nicht erreichbar", kiFehlerText(err));
    }
  }
  for (const k of Object.keys(KI_ANBIETER).filter(anbieterAktiv)) {
    const a = KI_ANBIETER[k];
    try {
      const r = await fetch(`${a.url.replace(/\/+$/, "")}/models`, { headers: { Authorization: `Bearer ${a.key}` }, signal: AbortSignal.timeout(10000) });
      add(`ki_${k}`, a.name, r.ok ? "ok" : "fehler", r.ok ? "Schlüssel gültig" : `Fehler ${r.status}`,
        r.ok ? `Modell ${a.modell}; Daten werden verarbeitet in: ${a.sitz}.` : `Der Schlüssel wird abgelehnt oder der Dienst ist nicht erreichbar (${k.toUpperCase()}_API_KEY prüfen).`,
        a.sitz === "China" ? "Hinweis Datenschutz: Daten werden in China verarbeitet; nur einsetzen, wenn das Unternehmen dies erlaubt." : null);
    } catch (err) { add(`ki_${k}`, a.name, "fehler", "nicht erreichbar", err.message); }
  }
  if (PERPLEXITY_KEY) add("web", "Web-Recherche (Perplexity)", claude ? "ok" : "warnung", PERPLEXITY_MODEL,
    claude ? "Claude kann bei Bedarf aktuelle Informationen im Internet suchen; gesendet wird nur die allgemeine Suchfrage." : "Perplexity ist eingerichtet, wird aber nur zusammen mit Claude genutzt (ANTHROPIC_API_KEY fehlt).");
  add("ki", "KI-Assistent", kette().length ? "ok" : "info", kette().length > 1 ? `${kette().length} KI in Reihe: ${kette().map(k => ANBIETER_INFO(k).name).join(" → ")}` : kette().length ? "eingerichtet" : "nicht eingerichtet", claude ? "Assistent und Kommentar-Entwürfe stehen zur Verfügung." : "Ohne KI arbeiten Assistent und Monatskommentar mit einfachen Auswertungen.");
  // 9. surveillance des pics
  const sp = [...spitzenStatus.values()], alt = sp.filter(x => x.status === "veraltet");
  add("spitzen", "Spitzenlast-Überwachung", alt.length ? "warnung" : sp.length ? "ok" : "info", sp.length ? `${sp.length} überwacht` : "keine",
    sp.length ? (alt.length ? `Keine aktuellen Messwerte für: ${alt.map(x => x.name).join(", ")}.` : "Alle überwachten Messreihen liefern aktuelle Werte.") : "Es ist keine Grenzwert-Überwachung eingeschaltet.",
    alt.length ? "Die Zählerdaten kommen nicht mehr in der Datenbank an: Zähler, Gateway oder Import prüfen." : null);
  // 10. erreurs du serveur
  const n24 = FEHLERPUFFER.filter(e => Date.now() - new Date(e.zeit) < 86400000).length;
  add("fehler", "Fehlermeldungen (24 h)", n24 >= 50 ? "fehler" : n24 >= 5 ? "warnung" : "ok", String(n24), n24 ? `Letzte: ${FEHLERPUFFER[0].text.slice(0, 120)}` : "Keine Fehler in den letzten 24 Stunden.",
    n24 >= 5 ? "Die Liste unten zeigt die Meldungen; häufige gleiche Meldungen deuten auf ein dauerhaftes Problem hin." : null);
  // 11. comptes administrateurs
  const admins = benutzerLesen().filter(b => b.rolle === "admin" && b.aktiv !== false), ohneMail = admins.filter(b => !b.email);
  add("admins", "Administratoren", admins.length >= 2 && !ohneMail.length ? "ok" : "warnung", String(admins.length),
    `${admins.length} aktive Administrator(en)${ohneMail.length ? `, ${ohneMail.length} ohne E-Mail-Adresse (erhält keine Systemmeldungen)` : ""}.`,
    admins.length < 2 ? "Einen zweiten Administrator anlegen, damit der Zugang bei Urlaub oder Ausfall nicht verloren geht." : ohneMail.length ? "E-Mail-Adresse im Benutzermenü eintragen." : null);
  // 12. HTTPS et serveur
  const rss = process.memoryUsage().rss;
  add("server", "Server", rss > 1.5e9 ? "warnung" : APP_URL.startsWith("https") ? "ok" : "info", `läuft seit ${Math.round(process.uptime() / 3600)} h`,
    `Version ${VERSION}, Node ${process.version}, Speicher ${mb(rss)}, Adresse ${APP_URL}.`,
    rss > 1.5e9 ? "Hoher Speicherverbrauch: Dienst neu starten und beobachten." : !APP_URL.startsWith("https") ? "Für die Handy-App (Installation, Offline-Start) wird eine HTTPS-Adresse benötigt." : null);
  const gesamt = p.some(x => x.status === "fehler") ? "fehler" : p.some(x => x.status === "warnung") ? "warnung" : "ok";
  return { zeit: new Date().toISOString(), gesamt, pruefungen: p, fehler: FEHLERPUFFER.slice(0, 100), standort: STANDORT || null };
}
app.get("/api/system/zustand", async (req, res) => {
  try { nurAdmin(req); res.json(await systemPruefen()); }
  catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// contrôle toutes les heures : e-mail aux administrateurs pour chaque nouveau problème (puis rappel après 24 h)
const systemGemeldet = new Map();
async function systemUeberwachen() {
  const z = await systemPruefen();
  const probleme = z.pruefungen.filter(x => x.status === "fehler");
  for (const k of [...systemGemeldet.keys()]) if (!probleme.some(x => x.key === k)) systemGemeldet.delete(k);     // résolu
  const neu = probleme.filter(x => !systemGemeldet.has(x.key) || Date.now() - systemGemeldet.get(x.key) > 24 * 3600000);
  if (!neu.length || !mailer) return;
  const an = benutzerLesen().filter(b => b.rolle === "admin" && b.aktiv !== false && b.email).map(b => b.email);
  if (!an.length) return;
  neu.forEach(x => systemGemeldet.set(x.key, Date.now()));
  const html = mailRahmen("Systemzustand: Handlungsbedarf", `Automatische Prüfung vom ${new Date().toLocaleString("de-DE")}`,
    liste(neu.map(x => zeile("#CF4B3B", `${x.titel}: ${x.wert}`, `${x.text}${x.hinweis ? ` – Was tun: ${x.hinweis}` : ""}`))), { text: "Systemzustand öffnen", url: `${APP_URL}/#system` });
  await mailSenden(an, `${APP_NAME} – Systemzustand: ${neu.map(x => x.titel).join(", ")}`, html, textVersion(html), "system").catch(() => {});
}
if (process.env.NODE_ENV !== "test") {
  setTimeout(() => systemUeberwachen().catch(err => console.error("[Systemzustand]", err.message)), 3 * 60 * 1000);
  setInterval(() => systemUeberwachen().catch(err => console.error("[Systemzustand]", err.message)), 60 * 60 * 1000);
}

app.get("/api/system", async (req, res) => {
  try {
    nurAdmin(req);
    let db = { ok: true };
    try { await (await pool()).request().query("SELECT 1 AS ok"); } catch (err) { db = { ok: false, fehler: "Keine Verbindung zur Datenbank" }; }
    res.json({
      version: VERSION, node: process.version, gestartet: GESTARTET.toISOString(), laufzeitSek: Math.round(process.uptime()),
      speicherMB: Math.round(process.memoryUsage().rss / 1048576), host: HOST, port: PORT, datenbank: db.ok ? "verbunden" : "nicht verbunden", db,
      ki: !!claude, bearbeiten: BEARBEITEN_AKTIV, benutzer: benutzerLesen().length, sitzungen: sitzungen.size,
      log: logDatei(), sicherung: { ordner: BACKUP_ORDNER, zweitesZiel: BACKUP_ZIEL, anzahl: BACKUP_ANZAHL, stunde: BACKUP_STUNDE },
      sicherungen: sicherungenListe()
    });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/sicherungen", (req, res) => {
  try { nurAdmin(req); const name = sichern("manuell"); protokoll({ aktion: "SICHERUNG", wer: req.benutzer.login, tabelle: name }); res.json({ name }); }
  catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/sicherungen/:name/wiederherstellen", (req, res) => {
  try {
    nurAdmin(req);
    if (!SICHERUNG_NAME.test(req.params.name)) throw fehler400("Ungültige Sicherung.");
    const ordner = path.join(BACKUP_ORDNER, req.params.name);
    if (!fs.existsSync(ordner)) throw fehler400("Sicherung nicht gefunden.", 404);
    const davor = sichern("vorher");                          // état actuel gardé avant de restaurer
    const zurueck = [];
    for (const d of WIEDERHERSTELLBAR) {
      const q = path.join(ordner, d);
      if (fs.existsSync(q)) { JSON.parse(fs.readFileSync(q, "utf8")); fs.copyFileSync(q, path.join(DATEN, d)); zurueck.push(d); }
    }
    if (zurueck.includes("benutzer.json")) {
      const logins = new Set(benutzerLesen().filter(b => b.aktiv !== false).map(b => b.login));
      for (const [t, s] of sitzungen) if (!logins.has(s.login)) sitzungen.delete(t);
    }
    protokoll({ aktion: "WIEDERHERSTELLUNG", wer: req.benutzer.login, tabelle: req.params.name, neu: { dateien: zurueck, sicherungDavor: davor } });
    res.json({ dateien: zurueck, sicherungDavor: davor });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/sicherungen/:name/download", (req, res) => {
  try {
    nurAdmin(req);
    if (!SICHERUNG_NAME.test(req.params.name)) throw fehler400("Ungültige Sicherung.");
    const ordner = path.join(BACKUP_ORDNER, req.params.name);
    if (!fs.existsSync(ordner)) throw fehler400("Sicherung nicht gefunden.", 404);
    const inhalt = Object.fromEntries(fs.readdirSync(ordner).map(d => [d, fs.readFileSync(path.join(ordner, d), "utf8")]));
    res.setHeader("Content-Disposition", `attachment; filename="Sicherung_${req.params.name}.json"`);
    res.json({ sicherung: req.params.name, version: VERSION, dateien: inhalt });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// protocole des modifications (les 500 dernières lignes, la plus récente en premier)
app.get("/api/protokoll", (req, res) => {
  try {
    nurAdmin(req);
    let text = "";
    try { text = fs.readFileSync(path.join(DATEN, "aenderungen.log"), "utf8"); } catch { /* pas encore de fichier */ }
    const zeilen = text.split("\n").filter(Boolean).slice(-500).reverse().map((z, i) => { try { return { nr: i, ...JSON.parse(z) }; } catch { return { nr: i, aktion: "?", roh: z }; } });
    res.json(zeilen);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// Petit raccourci : exécute la fonction et renvoie le JSON (ou l'erreur)
const route = (fn, code = 500) => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (err) { res.status(err.status || code).json({ fehler: err.message }); }
};
const jahrAus = (req) => {
  const j = parseInt(req.query.jahr, 10);
  if (!Number.isInteger(j) || j < 2000 || j > 2100) { const e = new Error("Ungültiges Jahr"); e.status = 400; throw e; }
  return j;
};

app.get("/api/jahre", route(() => jahre()));
app.get("/api/produktion", route((req) => produktion(jahrAus(req))));
app.get("/api/energie/jahre", route(() => energieJahre()));
app.get("/api/kpi", route((req) => req.query.quelle === "berechnet" ? kpiBerechnet(jahrAus(req))
  : kpiDaten(jahrAus(req), req.query.quelle === "gesamt" ? "gesamt" : "monat")));
app.get("/api/energie", route((req) => energie(jahrAus(req))));
app.get("/api/status", (req, res) => res.json({ kiName: KI_NAME, ki: kette().length > 0, claude: kette().some(k => k !== "lokal"), lokal: KI_LOKAL, kette: kette().map(k => ANBIETER_INFO(k).name), modell: claude ? MODELL : null, lokalModell: KI_LOKAL ? OLLAMA_MODEL : null, appUrl: APP_URL }));   // APP_URL : liens des codes QR
app.get("/api/tabellen", route(() => tabellenListe()));
// ---------------------------------------------------------------------
// Standort : nom, adresse et position réelle du site (carte du Werksplan)
//   Position cherchée une seule fois pour l'adresse via OpenStreetMap (Nominatim), puis enregistrée ; corrigeable par clic sur la carte.
// ---------------------------------------------------------------------
const STANDORT_STANDARD = {
  firma: env("STANDORT_FIRMA", "MRS Metall Recycling Service Willich GmbH & Co. KG"),
  adresse: env("STANDORT_ADRESSE", "Daimlerstraße 24, 47877 Willich-Münchheide"),
  suche: env("STANDORT_SUCHE", "Daimlerstraße 24, 47877 Willich, Deutschland")
};
async function standortLesen() {
  const alle = einstellungenLesen(), st = { ...STANDORT_STANDARD, ...(alle.standort || {}) };
  if (st.lat == null || st.lon == null) {
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=de&q=${encodeURIComponent(st.suche || st.adresse)}`,
        { headers: { "User-Agent": `${APP_NAME} (Werksplan)`, "Accept-Language": "de" }, signal: AbortSignal.timeout(10000) });
      const t = (await r.json())?.[0];
      if (t) {
        Object.assign(st, { lat: Number(t.lat), lon: Number(t.lon), quelle: "OpenStreetMap (Adresssuche)" });
        alle.standort = { ...(alle.standort || {}), lat: st.lat, lon: st.lon, quelle: st.quelle }; einstellungenSchreiben(alle);
      }
    } catch (err) { console.error("[Standort] Adresssuche:", err.message); }
  }
  return st;
}
app.get("/api/standort", route(() => standortLesen()));
app.put("/api/standort", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const b = req.body || {}, lat = Number(b.lat), lon = Number(b.lon);
    if (!(lat >= 47 && lat <= 55.5 && lon >= 5.5 && lon <= 15.5)) throw fehler400("Die Position liegt nicht in Deutschland.");
    const alle = einstellungenLesen(), alt = alle.standort ?? null;
    alle.standort = { ...(alle.standort || {}), lat, lon, quelle: "manuell festgelegt",
      ...(b.firma ? { firma: String(b.firma).slice(0, 120) } : {}), ...(b.adresse ? { adresse: String(b.adresse).slice(0, 200) } : {}) };
    einstellungenSchreiben(alle);
    protokoll({ aktion: "STANDORT ÄNDERN", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: alle.standort });
    res.json({ ...STANDORT_STANDARD, ...alle.standort });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// ---------------------------------------------------------------------
// Werk 3D : toutes les valeurs de la base liées à chaque composant (Presse 1/2/3, UBC, Mobile Equipment)
//   Recherche des colonnes par leur nom dans toutes les tables avec mois/année ou date ; somme par mois
//   (moyenne pour les ratios : EnPI, facteurs, parts, %). Résultat gardé 5 minutes.
// ---------------------------------------------------------------------
const KOMPONENTEN_MUSTER = {
  p1: /(^|_)(p1|presse_?1|presse_?i)(?![0-9i])/i, p2: /(^|_)(p2|presse_?2|presse_?ii)(?![0-9i])/i, p3: /(^|_)(p3|presse_?3|presse_?iii)(?![0-9])/i,
  ubc: /ubc|(^|_)ub_/i, me: /(^|_)me_|mobil|radlader|stapler/i
};
const VERHAELTNIS = /enpi|faktor|quote|anteil|prozent|rate|grad|kennzahl|indicator|kpi|_je_|pro_|durchschnitt|schnitt|temperatur|preis/i;
let komponentenCache = new Map();
async function komponentenWerte(jahr) {
  const c = komponentenCache.get(jahr);
  if (c && Date.now() - c.t < 5 * 60000) return c.d;
  const r = await (await pool()).request().query(`SELECT c.TABLE_SCHEMA AS s, c.TABLE_NAME AS t, c.COLUMN_NAME AS spalte, c.DATA_TYPE AS typ
    FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
    WHERE t.TABLE_TYPE = 'BASE TABLE' ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`);
  const tabellen = new Map();
  for (const z of r.recordset) { const k = `${z.s}.${z.t}`; if (!tabellen.has(k)) tabellen.set(k, { s: z.s, t: z.t, spalten: [] }); tabellen.get(k).spalten.push({ spalte: z.spalte, typ: z.typ }); }
  const erg = Object.fromEntries(Object.keys(KOMPONENTEN_MUSTER).map(k => [k, []]));
  for (const t of tabellen.values()) {
    const zeit = zeitSpalten(t.spalten), a = zeitAusdruck(zeit);
    if (!a?.monat) continue;
    const zeitNamen = new Set([zeit.jahr, zeit.monat, zeit.datum].filter(Boolean));
    const treffer = [];
    for (const sp of t.spalten) {
      if (!ZAHL_TYPEN.includes(sp.typ) || zeitNamen.has(sp.spalte) || istKennung(sp.spalte)) continue;
      const komp = Object.keys(KOMPONENTEN_MUSTER).find(k => KOMPONENTEN_MUSTER[k].test(sp.spalte) || (KOMPONENTEN_MUSTER[k].test(t.t) && !Object.values(KOMPONENTEN_MUSTER).some(re => re.test(sp.spalte))));
      if (komp) treffer.push({ komp, spalte: sp.spalte, mittel: VERHAELTNIS.test(sp.spalte) || VERHAELTNIS.test(t.t) });
    }
    if (!treffer.length) continue;
    try {
      const zeilen = await nurLesen(async (tx) => (await new sql.Request(tx).input("jahr", sql.Int, jahr).query(
        `SELECT ${a.monat} AS m, ${treffer.map((x, i) => `${x.mittel ? "AVG" : "SUM"}(CAST(${qi(x.spalte)} AS float)) AS c${i}`).join(", ")}
         FROM ${qi(t.s)}.${qi(t.t)} WHERE ${a.jahr} = @jahr GROUP BY ${a.monat}`)).recordset);
      treffer.forEach((x, i) => {
        const monate = Array(12).fill(null);
        for (const z of zeilen) { const m = Number(z.m); if (m >= 1 && m <= 12 && z[`c${i}`] != null) monate[m - 1] = Number(z[`c${i}`]); }
        const letzter = monate.reduce((l, v, j) => (v != null ? j + 1 : l), 0);
        if (!letzter) return;
        erg[x.komp].push({ tabelle: `${t.s}.${t.t}`, spalte: x.spalte, art: x.mittel ? "mittel" : "summe", monate, letzterMonat: letzter, letzterWert: monate[letzter - 1],
          jahr: x.mittel ? null : monate.reduce((s, v) => s + (v || 0), 0) });
      });
    } catch (err) { console.warn(`[Werk 3D] ${t.s}.${t.t}:`, err.message); }
  }
  komponentenCache.set(jahr, { t: Date.now(), d: erg });
  return erg;
}
app.get("/api/werk3d/werte", route((req) => komponentenWerte(parseInt(req.query.jahr, 10) || new Date().getFullYear())));
app.get("/api/verbrauch/tabellen", route(() => verbrauchsTabellen()));
// tables supplémentaires de l'Übersicht (bearbeiter / admin)
app.get("/api/uebersicht/zusatz", route(() => ({ zusatz: einstellungenLesen().uebersicht?.zusatz || [], muster: UEBERSICHT_ZUSATZ.source })));
app.put("/api/uebersicht/zusatz", async (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const vorhanden = new Set((await tabellenListe()).map(t => `${t.schema}.${t.tabelle}`.toLowerCase()));
    const neu = [...new Set((Array.isArray(req.body?.zusatz) ? req.body.zusatz : []).map(String))].filter(x => vorhanden.has(x.toLowerCase())).slice(0, 50);
    const alle = einstellungenLesen(), alt = alle.uebersicht?.zusatz || [];
    alle.uebersicht = { ...(alle.uebersicht || {}), zusatz: neu }; einstellungenSchreiben(alle);
    verbrauchCache = null;
    protokoll({ aktion: "ÜBERSICHT TABELLEN", wer: req.benutzer.login, tabelle: "einstellungen.json", alt: { zusatz: alt }, neu: { zusatz: neu } });
    res.json({ zusatz: neu });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});   // Übersicht : tables de consommation / coûts
app.get("/api/tabellen/:name/uebersicht", async (req, res) => {
  try { res.json(await tabellenUebersicht(req.params.name, zahlParam(req.query.jahr, 1900, 2100), zahlParam(req.query.monat, 1, 12), req.query.nur === "verbrauch")); }
  catch (err) { res.status(/nicht gefunden/.test(err.message) ? 404 : 500).json({ fehler: err.message }); }
});
app.get("/api/tabellen/:name", async (req, res) => {
  try { res.json(await tabellenVorschau(req.params.name, req.query.limit, zahlParam(req.query.jahr, 1900, 2100), zahlParam(req.query.monat, 1, 12), String(req.query.suche || ""))); }
  catch (err) { res.status(/nicht gefunden/.test(err.message) ? 404 : 500).json({ fehler: err.message }); }
});

// retrouver dans la base la ligne qui vient d'être ajoutée (mêmes valeurs), où qu'elle soit dans la table
app.post("/api/tabellen/:name/finden", async (req, res) => {
  try {
    const meta = await tabellenMeta(req.params.name), werte = req.body?.werte || {};
    const felder = meta.spalten.filter(s => werte[s.spalte] !== undefined && werte[s.spalte] !== "" && werte[s.spalte] !== null && !["varbinary", "image", "xml", "text", "ntext"].includes(s.typ));
    if (!felder.length) return res.json({ zeilen: [] });
    const zeilen = await nurLesen(async (tx) => {
      const q = new sql.Request(tx);
      felder.forEach((s, i) => q.input(`f${i}`, sqlTyp(s), wandle(s, werte[s.spalte])));
      return (await q.query(`SELECT TOP (5) * FROM ${qi(meta.schema)}.${qi(meta.table)} WHERE ${felder.map((s, i) => `${qi(s.spalte)} = @f${i}`).join(" AND ")}`)).recordset;
    });
    res.json({ zeilen });
  } catch (err) { res.status(500).json({ fehler: err.message }); }
});

// --- Modification des tables (ALLOW_WRITE=true dans .env + rôle bearbeiter/admin) ---
const tabelleErlaubt = (name) => {
  if (!EDIT_TABELLEN.length) return true;
  const n = String(name).toLowerCase();
  return EDIT_TABELLEN.includes(n) || EDIT_TABELLEN.includes(n.replace(/^dbo\./, ""));
};
function darfBearbeiten(req, res) {
  if (!BEARBEITEN_AKTIV) return res.status(403).json({ fehler: "Das Bearbeiten ist nicht freigegeben. Bitte wenden Sie sich an Ihren Administrator." }), false;
  if (!darfSchreiben(req)) return res.status(403).json({ fehler: "Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen." }), false;
  if (req.params.name && !tabelleErlaubt(req.params.name)) return res.status(403).json({ fehler: "Diese Tabelle ist nicht zum Bearbeiten freigegeben." }), false;
  return true;
}
const bearbeiten = (fn) => async (req, res) => {
  if (!darfBearbeiten(req, res)) return;
  try { res.json(await fn(req)); }
  catch (err) { console.error(`[Bearbeiten] ${req.method} ${req.params.name}:`, err.message); res.status(400).json({ fehler: err.message }); }
};

app.get("/api/bearbeiten/status", (req, res) => res.json({ aktiv: BEARBEITEN_AKTIV && darfSchreiben(req), passwort: false, tabellen: EDIT_TABELLEN.length ? EDIT_TABELLEN : null }));
app.post("/api/bearbeiten/pruefen", (req, res) => { if (darfBearbeiten(req, res)) res.json({ ok: true }); });
app.post("/api/tabellen/:name/zeilen", bearbeiten((req) => zeileEinfuegen(req.params.name, req.body?.werte, req.benutzer.login)));
app.post("/api/tabellen/:name/zeilen/mehrere", bearbeiten((req) => zeilenEinfuegen(req.params.name, req.body?.zeilen, req.benutzer.login)));
app.put("/api/tabellen/:name/zeilen", bearbeiten((req) => zeileAendern(req.params.name, req.body, req.benutzer.login)));
app.delete("/api/tabellen/:name/zeilen", bearbeiten((req) => zeileLoeschen(req.params.name, req.body, req.benutzer.login)));

// ---------------------------------------------------------------------
// 5c. Werksplan 3D : halles et installations, avec leur documentation
//     daten/anlagen.json  : position, dimensions, description, données techniques, liens
//     daten/dokumente/<id>/ : fichiers téléversés (PDF, plans, photos …)
//     Lire : tout le monde. Modifier, téléverser, supprimer : rôle « bearbeiter » ou « admin ».
// ---------------------------------------------------------------------
const ANLAGEN_DATEI = path.join(DATEN, "anlagen.json");
const DOKU_ORDNER = path.join(DATEN, "dokumente");
const W_TYPEN = ["halle", "presse", "aufbereitung", "ofen", "lager", "sonstige"];
const W_SEU = ["P1", "P2", "UB", "ME"];
const DOKU_ENDUNGEN = [".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".txt", ".csv", ".dwg", ".dxf", ".step", ".stp", ".zip"];
const DOKU_INLINE = [".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".txt"];
// plan de départ (à adapter dans l'application : bouton « Bearbeiten »)
const W_START = [
  { id: "halle-1", name: "Halle 1", typ: "halle", x: -22, z: 0, breite: 38, tiefe: 26, hoehe: 12,
    beschreibung: "Pressenhalle mit Presse I, Presse II und Presse III. Fläche, Baujahr und Ansprechpartner hier ergänzen." },
  { id: "halle-2", name: "Halle 2", typ: "halle", x: 22, z: 0, breite: 38, tiefe: 26, hoehe: 12,
    beschreibung: "Halle mit UBC-Aufbereitung und der Anlage ME. Fläche, Baujahr und Ansprechpartner hier ergänzen." },
  { id: "presse-1", name: "Presse I", typ: "presse", halle: "halle-1", seu: "P1", x: -32, z: -3, breite: 6, tiefe: 5, hoehe: 7 },
  { id: "presse-2", name: "Presse II", typ: "presse", halle: "halle-1", seu: "P2", x: -22, z: -3, breite: 6, tiefe: 5, hoehe: 7 },
  { id: "presse-3", name: "Presse III", typ: "presse", halle: "halle-1", x: -12, z: -3, breite: 6, tiefe: 5, hoehe: 7 },
  { id: "ubc", name: "UBC-Aufbereitung", typ: "aufbereitung", halle: "halle-2", seu: "UB", x: 14, z: -3, breite: 11, tiefe: 6, hoehe: 6 },
  { id: "me", name: "ME", typ: "ofen", halle: "halle-2", seu: "ME", x: 31, z: -3, breite: 7, tiefe: 7, hoehe: 7,
    beschreibung: "Anlage mit erfassten Betriebsstunden. Genaue Bezeichnung mit der Fachabteilung klären." },
  { id: "lager", name: "Materiallager", typ: "lager", x: 0, z: 22, breite: 24, tiefe: 8, hoehe: 4 }
].map(a => ({ halle: null, seu: null, drehung: 0, beschreibung: "", daten: [], links: [], notizen: "", dokumente: [], ...a }));

function anlagenLesen() {
  try { return JSON.parse(fs.readFileSync(ANLAGEN_DATEI, "utf8")); }
  catch (err) {
    if (err.code === "ENOENT") return JSON.parse(JSON.stringify(W_START));
    throw new Error(`anlagen.json ist beschädigt: ${err.message}`);
  }
}
function anlagenSchreiben(liste) {
  const tmp = ANLAGEN_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(liste, null, 2), "utf8");
  fs.renameSync(tmp, ANLAGEN_DATEI);
}
function anlagenPruefen(liste, bisher) {
  if (!Array.isArray(liste) || liste.length > 150) throw fehler400("Ungültige Liste der Elemente (höchstens 150).");
  const text = (v, max) => String(v ?? "").trim().slice(0, max);
  const zahl = (v, min, max, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw fehler400(`„${name}“ muss zwischen ${min} und ${max} liegen.`);
    return Math.round(n * 100) / 100;
  };
  const ids = new Set();
  const neu = liste.map(e => {
    const id = String(e?.id ?? "");
    if (!/^[a-z0-9-]{1,40}$/.test(id) || ids.has(id)) throw fehler400(`Ungültige oder doppelte Kennung: ${id}`);
    ids.add(id);
    const name = text(e.name, 80);
    if (!name) throw fehler400("Jedes Element braucht einen Namen.");
    if (!W_TYPEN.includes(e.typ)) throw fehler400(`Ungültiger Typ bei „${name}“.`);
    const links = (Array.isArray(e.links) ? e.links : []).slice(0, 30)
      .map(l => ({ titel: text(l?.titel, 120), url: text(l?.url, 500) })).filter(l => l.url);
    for (const l of links) if (!/^(https?:\/\/|\\\\)/i.test(l.url))
      throw fehler400(`Link bei „${name}“: nur http(s)://… oder ein Netzwerkpfad \\\\server\\freigabe ist erlaubt.`);
    return {
      id, name, typ: e.typ, halle: e.typ === "halle" ? null : (e.halle || null), seu: W_SEU.includes(e.seu) ? e.seu : null,
      x: zahl(e.x, -500, 500, "X"), z: zahl(e.z, -500, 500, "Z"),
      breite: zahl(e.breite, 0.5, 300, "Breite"), tiefe: zahl(e.tiefe, 0.5, 300, "Tiefe"), hoehe: zahl(e.hoehe, 0.5, 60, "Höhe"),
      drehung: zahl(e.drehung ?? 0, -360, 360, "Drehung"),
      beschreibung: text(e.beschreibung, 4000), notizen: text(e.notizen, 4000),
      kostenstelle: text(e.kostenstelle, 60),
      daten: (Array.isArray(e.daten) ? e.daten : []).slice(0, 40)
        .map(x => ({ name: text(x?.name, 60), wert: text(x?.wert, 200) })).filter(x => x.name || x.wert),
      links,
      live: livePruefen(e.live),
      dokumente: bisher.find(b => b.id === id)?.dokumente ?? []          // les fichiers ne se modifient que par leurs propres routes
    };
  });
  for (const a of neu) if (a.halle && !neu.some(h => h.id === a.halle && h.typ === "halle")) a.halle = null;
  return neu;
}
// ---------------------------------------------------------------------
// 5e. Données en temps réel (Live) pour le Werksplan 3D
//     Chaque élément peut être relié à une table de la base : la dernière ligne (colonne de temps la plus récente)
//     donne l'état (marche / arrêt / panne) et les valeurs affichées. Lecture seule, noms vérifiés dans INFORMATION_SCHEMA.
//     Le serveur garde le résultat 5 s en mémoire : beaucoup d'écrans ouverts ne chargent pas la base.
// ---------------------------------------------------------------------
function livePruefen(l) {
  if (!l || !l.tabelle) return null;
  const n = (v, max = 128) => (v == null || String(v).trim() === "" ? null : String(v).trim().slice(0, max));
  const tabelle = n(l.tabelle);
  if (!/^[A-Za-z_][A-Za-z0-9_ ]*(\.[A-Za-z_][A-Za-z0-9_ ]*)?$/.test(tabelle.replace(/[[\]]/g, ""))) throw fehler400("Live-Daten: ungültiger Tabellenname.");
  if (!n(l.zeitSpalte)) throw fehler400("Live-Daten: bitte die Zeitspalte wählen.");
  const schwelle = Number(l.schwelle);
  return {
    tabelle, zeitSpalte: n(l.zeitSpalte),
    filterSpalte: n(l.filterSpalte), filterWert: n(l.filterSpalte) ? String(l.filterWert ?? "").slice(0, 200) : null,
    statusSpalte: n(l.statusSpalte), laufWerte: n(l.laufWerte, 300), stoerWerte: n(l.stoerWerte, 300),
    schwelleSpalte: n(l.statusSpalte) ? null : n(l.schwelleSpalte), schwelle: Number.isFinite(schwelle) ? schwelle : 0,
    werte: (Array.isArray(l.werte) ? l.werte : []).slice(0, 4)
      .map(w => ({ spalte: n(w?.spalte), name: n(w?.name, 40), einheit: n(w?.einheit, 12) })).filter(w => w.spalte),
    maxAlterMin: Number(l.maxAlterMin) > 0 ? Math.min(10080, Math.round(Number(l.maxAlterMin))) : 15
  };
}
const liveWert = (v) => (v instanceof Date ? v.toISOString() : typeof v === "string" && v.trim() !== "" && !isNaN(v) ? Number(v) : v ?? null);
async function liveLesen(cfg) {
  const struktur = await tabelleBeschreiben(cfg.tabelle);               // existe ? (sinon erreur claire)
  const vorhanden = new Set(struktur.spalten.map(s => s.spalte));
  const pruef = (spalte, feld) => { if (spalte && !vorhanden.has(spalte)) throw new Error(`Die Spalte „${spalte}“ (${feld}) gibt es nicht in ${struktur.tabelle}.`); };
  pruef(cfg.zeitSpalte, "Zeit"); pruef(cfg.filterSpalte, "Filter"); pruef(cfg.statusSpalte, "Status"); pruef(cfg.schwelleSpalte, "Schwelle");
  cfg.werte.forEach(w => pruef(w.spalte, "Anzeige"));
  const [schema, table] = teileName(cfg.tabelle);
  const ziel = `${qi(schema)}.${qi(table)}`, z = qi(cfg.zeitSpalte);
  const spalten = [...new Set([cfg.statusSpalte, cfg.schwelleSpalte, ...cfg.werte.map(w => w.spalte)].filter(Boolean))];
  const filter = (req) => {
    if (!cfg.filterSpalte) return `WHERE ${z} IS NOT NULL`;
    req.input("f", sql.NVarChar(200), String(cfg.filterWert ?? ""));
    return `WHERE ${z} IS NOT NULL AND LTRIM(RTRIM(CAST(${qi(cfg.filterSpalte)} AS nvarchar(200)))) = @f`;
  };
  return nurLesen(async (tx) => {
    const r1 = new sql.Request(tx);
    // temps et âge calculés par SQL Server lui-même : pas de décalage de fuseau horaire
    const zeile = (await r1.query(`SELECT TOP (1) CONVERT(varchar(19), ${z}, 120) AS __zeit, DATEDIFF(SECOND, ${z}, GETDATE()) AS __alter
      ${spalten.map((s, i) => `, ${qi(s)} AS [c${i}]`).join("")} FROM ${ziel} ${filter(r1)} ORDER BY ${z} DESC`)).recordset[0];
    if (!zeile) return { status: "keine", werte: [], verlauf: [] };
    const wert = (spalte) => liveWert(zeile[`c${spalten.indexOf(spalte)}`]);
    const liste = (t) => String(t || "").split(/[,;]/).map(x => x.trim().toLowerCase()).filter(Boolean);
    let status = "daten", rohStatus = null;
    if (cfg.maxAlterMin && zeile.__alter > cfg.maxAlterMin * 60) status = "veraltet";
    else if (cfg.statusSpalte) {
      rohStatus = wert(cfg.statusSpalte);
      const v = String(rohStatus ?? "").trim().toLowerCase();
      status = liste(cfg.stoerWerte).includes(v) ? "stoerung" : liste(cfg.laufWerte).includes(v) ? "lauf" : "stopp";
    } else if (cfg.schwelleSpalte) status = Number(wert(cfg.schwelleSpalte)) > cfg.schwelle ? "lauf" : "stopp";
    // courbe des 60 dernières valeurs de la première colonne affichée
    let verlauf = [];
    const erste = cfg.werte[0]?.spalte;
    if (erste) {
      const r2 = new sql.Request(tx);
      verlauf = (await r2.query(`SELECT TOP (60) CONVERT(varchar(16), ${z}, 120) AS t, ${qi(erste)} AS v FROM ${ziel} ${filter(r2)} ORDER BY ${z} DESC`)).recordset
        .reverse().map(x => ({ t: x.t, v: Number(x.v) })).filter(x => Number.isFinite(x.v));
    }
    return { status, rohStatus, zeit: zeile.__zeit, alterSek: zeile.__alter,
             werte: cfg.werte.map(w => ({ name: w.name || w.spalte, einheit: w.einheit, wert: wert(w.spalte) })), verlauf };
  });
}
let liveCache = null, liveLaeuft = null;
function liveAlle() {
  if (liveCache && Date.now() - liveCache.t < 5000) return Promise.resolve(liveCache.daten);
  if (!liveLaeuft) liveLaeuft = (async () => {
    const anlagen = {};
    await Promise.all(anlagenLesen().filter(a => a.live?.tabelle).map(async a => {
      try { anlagen[a.id] = await liveLesen(a.live); }
      catch (err) { anlagen[a.id] = { status: "fehler", fehler: err.message, werte: [], verlauf: [] }; }
    }));
    const daten = { zeit: new Date().toISOString(), anlagen };
    liveCache = { t: Date.now(), daten };
    return daten;
  })().finally(() => { liveLaeuft = null; });
  return liveLaeuft;
}
app.get("/api/live", route(() => liveAlle()));
app.get("/api/live/spalten", route((req) => tabelleBeschreiben(String(req.query.tabelle || ""))));
app.post("/api/live/test", async (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const cfg = livePruefen(req.body?.live);
    if (!cfg) throw fehler400("Bitte zuerst eine Tabelle wählen.");
    res.json(await liveLesen(cfg));
  } catch (err) { res.status(err.status || 400).json({ fehler: err.message }); }
});

const dokumentVon = (req) => {
  const a = anlagenLesen().find(x => x.id === req.params.id);
  const dok = a?.dokumente?.find(d => d.id === req.params.dok);
  return { a, dok };
};

app.get("/api/anlagen", route((req) => ({ liste: anlagenLesen(), darf: darfSchreiben(req) })));
// ---------------------------------------------------------------------
// Corbeille du Werksplan : éléments supprimés (avec documents) + éléments retrouvés dans les sauvegardes
// ---------------------------------------------------------------------
const PAPIERKORB_DATEI = path.join(DATEN, "papierkorb.json"), PAPIERKORB_DOKU = path.join(DATEN, "papierkorb", "dokumente");
function papierkorbLesen() {
  try { return JSON.parse(fs.readFileSync(PAPIERKORB_DATEI, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return []; throw new Error(`papierkorb.json ist beschädigt: ${err.message}`); }
}
function papierkorbSchreiben(l) { const tmp = PAPIERKORB_DATEI + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(l, null, 2), "utf8"); fs.renameSync(tmp, PAPIERKORB_DATEI); }
function geloeschteElemente() {
  const jetzt = new Set(anlagenLesen().map(a => a.id)), gesehen = new Set();
  const korb = papierkorbLesen().filter(x => x?.element?.id && !jetzt.has(x.element.id) && !gesehen.has(x.element.id) && gesehen.add(x.element.id))
    .map(x => ({ ...x, quelle: "papierkorb" }));
  const ausSicherung = [];
  for (const sg of sicherungenListe()) {                    // la plus récente d'abord
    try {
      const l = JSON.parse(fs.readFileSync(path.join(BACKUP_ORDNER, sg.name, "anlagen.json"), "utf8"));
      for (const a of Array.isArray(l) ? l : []) if (a?.id && !jetzt.has(a.id) && !gesehen.has(a.id)) { gesehen.add(a.id); ausSicherung.push({ element: a, quelle: "sicherung", sicherung: sg.name, stand: sg.zeit }); }
    } catch { /* sauvegarde sans anlagen.json */ }
  }
  return [...korb, ...ausSicherung];
}
app.get("/api/anlagen/papierkorb", route((req) => {
  if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung.", 403);
  const namen = new Map(anlagenLesen().map(a => [a.id, a.name]));
  return geloeschteElemente().map(x => ({ id: x.element.id, name: x.element.name, typ: x.element.typ, halle: namen.get(x.element.halle) ?? null, quelle: x.quelle,
    geloeschtAm: x.geloeschtAm ?? null, von: x.von ?? null, stand: x.stand ?? null, dokumente: (x.element.dokumente || []).length }));
}));
app.post("/api/anlagen/wiederherstellen", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const id = String(req.body?.id || ""), liste = anlagenLesen();
    if (liste.some(a => a.id === id)) throw fehler400("Dieses Element ist bereits im Werksplan.");
    const fund = geloeschteElemente().find(x => x.element.id === id);
    if (!fund) throw fehler400("Element nicht gefunden.", 404);
    const el = { ...fund.element };
    if (el.halle && !liste.some(h => h.id === el.halle)) el.halle = null;      // halle disparue entre-temps
    // documents : retour de la corbeille ; sans fichier (supprimé avant la corbeille) l'entrée est retirée
    const korbDoku = path.join(PAPIERKORB_DOKU, id), ziel = path.join(DOKU_ORDNER, id);
    if (fs.existsSync(korbDoku) && !fs.existsSync(ziel)) { fs.mkdirSync(DOKU_ORDNER, { recursive: true }); fs.renameSync(korbDoku, ziel); }
    const vorher = (el.dokumente || []).length;
    el.dokumente = (el.dokumente || []).filter(d => d?.datei && fs.existsSync(path.join(ziel, d.datei)));
    const neu = anlagenPruefen([...liste, el], [...liste, el]);
    anlagenSchreiben(neu);
    papierkorbSchreiben(papierkorbLesen().filter(x => x?.element?.id !== id));
    liveCache = null;
    protokoll({ aktion: "WERKSPLAN WIEDERHERGESTELLT", wer: req.benutzer.login, tabelle: "anlagen.json", neu: { name: el.name, quelle: fund.quelle === "sicherung" ? `Sicherung ${fund.sicherung}` : "Papierkorb" } });
    res.json({ name: el.name, dokumente: el.dokumente.length, dokumenteFehlen: vorher - el.dokumente.length });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

app.put("/api/anlagen", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const bisher = anlagenLesen();
    const neu = anlagenPruefen(req.body?.liste, bisher);
    const entfernt = bisher.filter(a => !neu.some(n => n.id === a.id));
    if (entfernt.length) {                                   // corbeille : l'élément et ses documents restent récupérables
      const korb = papierkorbLesen();
      for (const a of entfernt) {
        const quelle = path.join(DOKU_ORDNER, a.id), ziel = path.join(PAPIERKORB_DOKU, a.id);
        try { if (fs.existsSync(quelle)) { fs.mkdirSync(PAPIERKORB_DOKU, { recursive: true }); fs.rmSync(ziel, { recursive: true, force: true }); fs.renameSync(quelle, ziel); } }
        catch (err) { console.error("[Papierkorb]", err.message); }
        korb.unshift({ element: a, geloeschtAm: new Date().toISOString(), von: req.benutzer.name });
      }
      papierkorbSchreiben(korb.slice(0, 200));
    }
    anlagenSchreiben(neu);
    liveCache = null;                                       // configuration modifiée : relire tout de suite
    const geaendert = neu.filter(n => JSON.stringify(n) !== JSON.stringify(bisher.find(b => b.id === n.id))).map(n => n.name);
    protokoll({ aktion: "WERKSPLAN ÄNDERN", wer: req.benutzer.login, tabelle: "anlagen.json",
      alt: entfernt.length ? { name: `entfernt: ${entfernt.map(a => a.name).join(", ")}` } : undefined,
      neu: geaendert.length ? { name: geaendert.join(", ") } : undefined });
    res.json({ liste: neu, darf: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/anlagen/:id/dokumente", express.raw({ type: () => true, limit: "25mb" }), (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const liste = anlagenLesen(), a = liste.find(x => x.id === req.params.id);
    if (!a) throw fehler400("Element nicht gefunden. Bitte zuerst den Werksplan speichern.", 404);
    let name = "";
    try { name = decodeURIComponent(String(req.headers["x-dateiname"] || "")); } catch { /* nom illisible */ }
    name = path.basename(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim().slice(0, 150);
    const endung = path.extname(name).toLowerCase();
    if (!name || !DOKU_ENDUNGEN.includes(endung)) throw fehler400(`Dateityp nicht erlaubt. Erlaubt: ${DOKU_ENDUNGEN.join(" ")}`);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw fehler400("Die Datei ist leer.");
    if ((a.dokumente || []).length >= 100) throw fehler400("Höchstens 100 Dokumente je Element.");
    const dok = { id: crypto.randomUUID(), name, datei: `${crypto.randomUUID()}${endung}`, groesse: req.body.length,
                  zeit: new Date().toISOString(), wer: req.benutzer.name };
    fs.mkdirSync(path.join(DOKU_ORDNER, a.id), { recursive: true });
    fs.writeFileSync(path.join(DOKU_ORDNER, a.id, dok.datei), req.body);
    a.dokumente = [...(a.dokumente || []), dok];
    anlagenSchreiben(liste);
    protokoll({ aktion: "DOKUMENT NEU", wer: req.benutzer.login, tabelle: "anlagen.json", neu: { name: `${a.name}: ${name}` } });
    res.json({ liste, darf: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/anlagen/:id/dokumente/:dok", (req, res) => {
  try {
    const { a, dok } = dokumentVon(req);
    const datei = dok && path.join(DOKU_ORDNER, a.id, dok.datei);
    if (!dok || !fs.existsSync(datei)) return res.status(404).json({ fehler: "Dokument nicht gefunden." });
    const endung = path.extname(dok.datei).toLowerCase();
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", `${DOKU_INLINE.includes(endung) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(dok.name)}`);
    res.sendFile(datei);
  } catch (err) { res.status(500).json({ fehler: err.message }); }
});
app.delete("/api/anlagen/:id/dokumente/:dok", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const liste = anlagenLesen(), a = liste.find(x => x.id === req.params.id);
    const dok = a?.dokumente?.find(d => d.id === req.params.dok);
    if (!dok) throw fehler400("Dokument nicht gefunden.", 404);
    fs.rmSync(path.join(DOKU_ORDNER, a.id, dok.datei), { force: true });
    a.dokumente = a.dokumente.filter(d => d.id !== dok.id);
    anlagenSchreiben(liste);
    protokoll({ aktion: "DOKUMENT LÖSCHEN", wer: req.benutzer.login, tabelle: "anlagen.json", alt: { name: `${a.name}: ${dok.name}` } });
    res.json({ liste, darf: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// ---------------------------------------------------------------------
// 5d. Maintenance et pannes (Wartung & Störungen), liées aux éléments du Werksplan
//     daten/wartung.json : { plaene: [...], stoerungen: [...] }
//     Signaler une panne : tout utilisateur connecté (aussi depuis le téléphone via QR).
//     Plans, « erledigt », clôture et suppression : rôle « bearbeiter » ou « admin ».
// ---------------------------------------------------------------------
const WARTUNG_DATEI = path.join(DATEN, "wartung.json");
const W_EINHEITEN = ["tage", "wochen", "monate"];
function wartungLesen() {
  try { const d = JSON.parse(fs.readFileSync(WARTUNG_DATEI, "utf8")); return { plaene: d.plaene || [], stoerungen: d.stoerungen || [] }; }
  catch (err) { if (err.code === "ENOENT") return { plaene: [], stoerungen: [] }; throw new Error(`wartung.json ist beschädigt: ${err.message}`); }
}
function wartungSchreiben(d) {
  const tmp = WARTUNG_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), "utf8");
  fs.renameSync(tmp, WARTUNG_DATEI);
}
const heuteISO = () => new Date().toLocaleDateString("sv-SE");
// prochaine échéance = dernière exécution + intervalle (null si jamais faite)
function wNaechste(p) {
  if (!p.letzte) return null;
  const d = new Date(`${p.letzte}T12:00:00`);
  if (p.einheit === "monate") d.setMonth(d.getMonth() + p.intervall); else d.setDate(d.getDate() + p.intervall * (p.einheit === "wochen" ? 7 : 1));
  return d.toLocaleDateString("sv-SE");
}
const wText = (v, max) => (v == null || v === "" ? null : String(v).trim().slice(0, max) || null);
const wDatum = (v, feld) => {
  if (v == null || v === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || isNaN(new Date(v))) throw fehler400(`„${feld}“ ist kein gültiges Datum.`);
  return String(v);
};
const wZeit = (v, feld) => {
  if (v == null || v === "") return null;
  const d = new Date(v);
  if (isNaN(d)) throw fehler400(`„${feld}“ ist kein gültiger Zeitpunkt.`);
  return d.toISOString();
};
const wAnlage = (id) => {
  if (!anlagenLesen().some(a => a.id === id)) throw fehler400("Bitte eine Halle oder Anlage des Werksplans wählen.");
  return id;
};
function planPruefen(e) {
  const titel = wText(e?.titel, 150);
  if (!titel) throw fehler400("Bitte die Aufgabe eingeben.");
  const intervall = Number(e.intervall);
  if (!Number.isInteger(intervall) || intervall < 1 || intervall > 1000) throw fehler400("Das Intervall muss eine ganze Zahl zwischen 1 und 1000 sein.");
  const letzte = wDatum(e.letzte, "Zuletzt durchgeführt");
  if (letzte && letzte > heuteISO()) throw fehler400("„Zuletzt durchgeführt“ liegt in der Zukunft.");
  return { anlage: wAnlage(String(e.anlage || "")), titel, intervall, einheit: W_EINHEITEN.includes(e.einheit) ? e.einheit : "monate",
           verantwortlich: wText(e.verantwortlich, 120), beschreibung: wText(e.beschreibung, 2000), letzte };
}
function stoerungPruefen(e, alt) {
  const titel = wText(e?.titel, 150);
  if (!titel) throw fehler400("Bitte kurz beschreiben, was passiert ist.");
  const beginn = wZeit(e.beginn, "Seit") || alt?.beginn || new Date().toISOString();
  const ende = wZeit(e.ende, "Behoben am");
  if (new Date(beginn) > Date.now() + 5 * 60000) throw fehler400("Der Beginn liegt in der Zukunft.");
  if (ende && new Date(ende) < new Date(beginn) - 60000) throw fehler400("„Behoben am“ liegt vor dem Beginn der Störung.");   // 1 min de tolérance (saisie à la minute)
  return { anlage: wAnlage(String(e.anlage || "")), titel, stufe: ["stillstand", "eingeschraenkt"].includes(e.stufe) ? e.stufe : "stillstand",
           beschreibung: wText(e.beschreibung, 2000), beginn, ende, ursache: wText(e.ursache, 1000), behebung: wText(e.behebung, 1000) };
}
const wAntwort = (req, d) => ({ ...d, darf: darfSchreiben(req) });
const nurBearbeiter = (req) => { if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403); };

app.get("/api/wartung", route((req) => wAntwort(req, wartungKompat())));
app.post("/api/wartung/plaene", (req, res) => {
  return res.status(410).json({ fehler: IH_ALT });
  try {
    nurBearbeiter(req);
    const d = wartungLesen();
    const neu = { id: crypto.randomUUID(), ...planPruefen(req.body), historie: [], erstellt: new Date().toISOString() };
    d.plaene.push(neu); wartungSchreiben(d);
    protokoll({ aktion: "WARTUNGSPLAN NEU", wer: req.benutzer.login, tabelle: "wartung.json", neu: { titel: neu.titel, anlage: neu.anlage } });
    res.json(wAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/wartung/plaene/:id", (req, res) => {
  return res.status(410).json({ fehler: IH_ALT });
  try {
    nurBearbeiter(req);
    const d = wartungLesen(), i = d.plaene.findIndex(p => p.id === req.params.id);
    if (i < 0) throw fehler400("Wartungsplan nicht gefunden.", 404);
    const alt = d.plaene[i];
    d.plaene[i] = { ...alt, ...planPruefen({ ...alt, ...req.body }), geaendert: new Date().toISOString() };
    wartungSchreiben(d);
    protokoll({ aktion: "WARTUNGSPLAN ÄNDERN", wer: req.benutzer.login, tabelle: "wartung.json", alt: { titel: alt.titel }, neu: { titel: d.plaene[i].titel } });
    res.json(wAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/wartung/plaene/:id", (req, res) => {
  return res.status(410).json({ fehler: IH_ALT });
  try {
    nurBearbeiter(req);
    const d = wartungLesen(), alt = d.plaene.find(p => p.id === req.params.id);
    if (!alt) throw fehler400("Wartungsplan nicht gefunden.", 404);
    d.plaene = d.plaene.filter(p => p.id !== alt.id); wartungSchreiben(d);
    protokoll({ aktion: "WARTUNGSPLAN LÖSCHEN", wer: req.benutzer.login, tabelle: "wartung.json", alt: { titel: alt.titel, anlage: alt.anlage } });
    res.json(wAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/wartung/plaene/:id/erledigt", (req, res) => {
  return res.status(410).json({ fehler: IH_ALT });
  try {
    nurBearbeiter(req);
    const d = wartungLesen(), p = d.plaene.find(x => x.id === req.params.id);
    if (!p) throw fehler400("Wartungsplan nicht gefunden.", 404);
    const datum = wDatum(req.body?.datum, "Durchgeführt am") || heuteISO();
    if (datum > heuteISO()) throw fehler400("Das Datum liegt in der Zukunft.");
    p.historie = [{ id: crypto.randomUUID(), datum, notiz: wText(req.body?.notiz, 1000), wer: req.benutzer.name, zeit: new Date().toISOString() },
                  ...(p.historie || [])].slice(0, 200);
    if (!p.letzte || datum > p.letzte) p.letzte = datum;
    wartungSchreiben(d);
    protokoll({ aktion: "WARTUNG ERLEDIGT", wer: req.benutzer.login, tabelle: "wartung.json", neu: { titel: p.titel, datum } });
    res.json(wAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/stoerungen", (req, res) => {                              // ancienne adresse (saisie mobile, Werksplan) → module
  try {
    const d = ihLesen(), anl = ihAnlageZuWerk(d, String(req.body?.anlage || "")), b = req.body || {};
    if (!anl) throw fehler400("Bitte eine Halle oder Anlage wählen.");
    const st = ihStoerungAnlegen(d, { anlage: anl.id, titel: b.titel, beschreibung: b.beschreibung, produktionsauswirkung: b.stufe === "stillstand" ? "vollstillstand" : "einschraenkung", ausfallBeginn: b.beginn }, req.benutzer.login, req.benutzer.name);
    if (b.ende) { st.wiederinbetriebnahme = ihZeit(b.ende); st.status = "behoben"; ihAnlageStatusNachStoerung(d, st); }
    ihSchreiben(d); protokoll({ aktion: "STÖRUNG GEMELDET", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: st.nummer, titel: st.titel } });
    return res.json(wAntwort(req, wartungKompat()));
  } catch (err) { return res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/stoerungen-alt", (req, res) => {
  try {
    const d = wartungLesen();
    const neu = { id: crypto.randomUUID(), ...stoerungPruefen(req.body), gemeldetVon: req.benutzer.name, erstellt: new Date().toISOString() };
    if (neu.ende) neu.behobenVon = req.benutzer.name;
    d.stoerungen.unshift(neu); wartungSchreiben(d);
    protokoll({ aktion: "STÖRUNG GEMELDET", wer: req.benutzer.login, tabelle: "wartung.json", neu: { titel: neu.titel, anlage: neu.anlage, stufe: neu.stufe } });
    // stillstand : e-mail immédiat aux abonnés « kritisch »
    if (mailer && neu.stufe === "stillstand" && !neu.ende) {
      const anlageName = anlagenLesen().find(a => a.id === neu.anlage)?.name ?? neu.anlage;
      const html = mailRahmen("Störung: Stillstand", `${anlageName}, gemeldet von ${req.benutzer.name} am ${new Date(neu.beginn).toLocaleString("de-DE")}`,
        liste([zeile("#CF4B3B", neu.titel, neu.beschreibung || "Keine Beschreibung.")]), { text: "Im Werksplan öffnen", url: `${APP_URL}/#werk/${neu.anlage}` });
      mailSenden(abonnenten("kritisch"), `${APP_NAME} – Störung: ${anlageName} steht (${neu.titel})`, html, textVersion(html), "kritisch").catch(() => {});
    }
    res.json(wAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/stoerungen/:id", (req, res) => {
  try {
    ihRecht(req, "stoerungBewerten");
    const d = ihLesen(), st = d.stoerungen.find(x => x.id === req.params.id), b = req.body || {};
    if (!st) throw fehler400("Störung nicht gefunden.", 404);
    if (st.status === "geschlossen") throw fehler400("Die Störung ist geschlossen.", 409);
    if (b.titel) st.titel = ihText(b.titel, 150); if (b.beschreibung !== undefined) st.beschreibung = ihText(b.beschreibung, 4000);
    if (b.stufe) { st.produktionsauswirkung = b.stufe === "stillstand" ? "vollstillstand" : "einschraenkung"; st.stillstand = b.stufe === "stillstand"; }
    if (b.beginn) st.ausfallBeginn = ihZeit(b.beginn);
    if (b.ursache !== undefined) st.ursache = ihText(b.ursache, 2000); if (b.behebung !== undefined) st.korrekturmassnahme = ihText(b.behebung, 2000);
    if (b.ende) { st.wiederinbetriebnahme = ihZeit(b.ende); st.status = "behoben"; }
    ihAnlageStatusNachStoerung(d, st); ihVerlauf(st, req.benutzer.name, b.ende ? "als behoben gemeldet" : "aktualisiert"); ihSchreiben(d);
    protokoll({ aktion: b.ende ? "STÖRUNG BEHOBEN" : "STÖRUNG ÄNDERN", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: st.nummer } });
    return res.json(wAntwort(req, wartungKompat()));
  } catch (err) { return res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/stoerungen-alt/:id", (req, res) => {
  try {
    nurBearbeiter(req);
    const d = wartungLesen(), i = d.stoerungen.findIndex(s => s.id === req.params.id);
    if (i < 0) throw fehler400("Störung nicht gefunden.", 404);
    const alt = d.stoerungen[i];
    const neu = { ...alt, ...stoerungPruefen({ ...alt, ...req.body }, alt), geaendert: new Date().toISOString() };
    if (neu.ende && !alt.ende) neu.behobenVon = req.benutzer.name;
    if (!neu.ende) delete neu.behobenVon;
    d.stoerungen[i] = neu; wartungSchreiben(d);
    protokoll({ aktion: neu.ende && !alt.ende ? "STÖRUNG BEHOBEN" : "STÖRUNG ÄNDERN", wer: req.benutzer.login, tabelle: "wartung.json", neu: { titel: neu.titel, ende: neu.ende } });
    res.json(wAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/stoerungen/:id", (req, res) => res.status(409).json({ fehler: "Störungen werden als Nachweis nicht gelöscht. Bitte im Modul Instandhaltung schließen." }));
app.delete("/api/stoerungen-alt/:id", (req, res) => {
  try {
    nurBearbeiter(req);
    const d = wartungLesen(), alt = d.stoerungen.find(s => s.id === req.params.id);
    if (!alt) throw fehler400("Störung nicht gefunden.", 404);
    d.stoerungen = d.stoerungen.filter(s => s.id !== alt.id); wartungSchreiben(d);
    protokoll({ aktion: "STÖRUNG LÖSCHEN", wer: req.benutzer.login, tabelle: "wartung.json", alt: { titel: alt.titel, anlage: alt.anlage } });
    res.json(wAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// ---------------------------------------------------------------------
// 5k. Instandhaltung (étape 1) : cadastre des installations, plans de maintenance, ordres de travail
//   daten/instandhaltung.json ; remplace le pilote SharePoint du client (concept « Integriertes Instandhaltungsmanagement »)
//   Principes : une seule source ; plan (Soll) ≠ ordre (Ist) ; historique jamais écrasé (annuler au lieu de supprimer) ;
//   clôture seulement avec preuve ; ordres en série sans doublon (Serienschlüssel) ; rappels 30/7/0 jours et escalade.
// ---------------------------------------------------------------------
const IH_DATEI = path.join(DATEN, "instandhaltung.json");
const IH = {
  gruppen: ["stationaer", "mobil", "fahrzeug", "gebaeude", "sicherheit", "sonstiges"],
  status: ["in_betrieb", "eingeschraenkt", "ausser_betrieb", "ausgemustert"],
  krit: ["A", "B", "C"],
  wartungsart: ["inspektion", "wartung", "pruefung", "reinigung", "schmierung", "kalibrierung", "sicherheitskontrolle"],
  ausloeser: ["kalender", "betriebsstunden", "ereignis", "einmalig"],
  einheiten: ["tag", "woche", "monat", "jahr"],
  prioritaet: ["niedrig", "normal", "hoch", "kritisch"],
  auftragsart: ["serienwartung", "einzelwartung", "reparatur", "pruefung", "stoerungsbeseitigung"],
  astatus: ["entwurf", "offen", "eingeplant", "in_bearbeitung", "wartet_material", "wartet_fremdfirma", "erledigt", "abgenommen", "storniert"],
  ergebnis: ["ohne_befund", "mangel_behoben", "folgemassnahme", "nicht_durchgefuehrt"]
};
const IH_ROLLEN = { leitung: "Instandhaltungsleitung", werkstatt: "Instandhaltung / Werkstatt", produktion: "Produktion", einkauf: "Einkauf", audit: "Managementsystem / Audit", gf: "Geschäftsführung" };
const IH_ALLES = ["stammdaten", "plan", "planFreigabe", "auftrag", "abnahme", "stornieren", "stoerungMelden", "stoerungBewerten", "ablesung", "teileStamm", "buchen", "dokumente", "vertraulich", "test"];
const IH_RECHTE = { admin: IH_ALLES, leitung: IH_ALLES, werkstatt: ["auftrag", "stoerungMelden", "stoerungBewerten", "ablesung", "buchen", "dokumente"],
  produktion: ["stoerungMelden", "ablesung"], einkauf: ["stoerungMelden", "teileStamm", "buchen"], audit: ["vertraulich"], gf: ["stoerungMelden", "abnahme", "vertraulich"] };
// rôle Instandhaltung : choisi par l'administrateur ; sans choix, les comptes gardent leurs droits d'avant
const ihRolleVon = (b) => (b?.rolle === "admin" ? "admin" : IH_ROLLEN[b?.ihRolle] ? b.ihRolle : b?.rolle === "bearbeiter" ? "leitung" : "produktion");
const ihHat = (req, recht) => IH_RECHTE[ihRolleVon(req.benutzer)].includes(recht);
const ihRecht = (req, recht) => { if (!ihHat(req, recht)) throw fehler400(`Keine Berechtigung: Ihre Rolle (${IH_ROLLEN[ihRolleVon(req.benutzer)] || "Administrator"}) erlaubt das nicht.`, 403); };
const IH_OFFEN = ["entwurf", "offen", "eingeplant", "in_bearbeitung", "wartet_material", "wartet_fremdfirma"];
const ihLeer = () => ({ anlagen: [], plaene: [], firmen: [], auftraege: [], stoerungen: [], ablesungen: [], teile: [], bewegungen: [], dokumente: [], nummern: {}, meta: {} });
const tagISO = (d = new Date()) => d.toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
function ihPlus(datum, n, einheit) {
  const d = new Date(`${datum}T12:00:00Z`);
  if (einheit === "tag") d.setUTCDate(d.getUTCDate() + n);
  else if (einheit === "woche") d.setUTCDate(d.getUTCDate() + 7 * n);
  else if (einheit === "monat") d.setUTCMonth(d.getUTCMonth() + n);
  else if (einheit === "jahr") d.setUTCFullYear(d.getUTCFullYear() + n);
  return d.toISOString().slice(0, 10);
}
const tageZwischen = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000);

function ihLesen() {
  let d;
  try { d = { ...ihLeer(), ...JSON.parse(fs.readFileSync(IH_DATEI, "utf8")) }; }
  catch (err) { if (err.code !== "ENOENT") throw new Error(`instandhaltung.json ist beschädigt: ${err.message}`); d = ihUebernehmen(); }
  if (!d.meta.stoerungenUebernommen) { ihStoerungenUebernehmen(d); ihSchreiben(d); }
  return d;
}
// étape 2 : reprise unique des anciennes pannes (wartung.json) dans le module
function ihStoerungenUebernehmen(d) {
  let w = { stoerungen: [] };
  try { w = wartungLesen(); } catch { /* rien */ }
  for (const x of w.stoerungen || []) {
    const anl = ihAnlageZuWerk(d, x.anlage); if (!anl) continue;
    d.stoerungen.push({ id: x.id || crypto.randomUUID(), nummer: ihNummer(d, String(x.beginn || "").slice(0, 4) || undefined, "STO"), titel: x.titel, anlage: anl.id,
      gemeldetAm: x.erstellt || x.beginn, gemeldetVon: x.gemeldetVon || "", prioritaet: x.stufe === "stillstand" ? "hoch" : "normal", stillstand: x.stufe === "stillstand",
      produktionsauswirkung: x.stufe === "stillstand" ? "vollstillstand" : "einschraenkung", stoerungsart: "sonstiges", beschreibung: x.beschreibung || x.titel, sofortmassnahme: "",
      status: x.ende ? "geschlossen" : "neu", ausfallBeginn: x.beginn, wiederinbetriebnahme: x.ende || null, ursache: x.ursache || "", korrekturmassnahme: x.behebung || "",
      ursachenkategorie: x.ende ? "unbekannt" : null, historie: [{ zeit: new Date().toISOString(), wer: "System", aktion: "aus der bisherigen Störungsliste übernommen" }], uebernommen: true });
  }
  try { if ((w.stoerungen || []).length) { fs.copyFileSync(WARTUNG_DATEI, path.join(DATEN, `wartung-stoerungen-vor-instandhaltung-${tagISO()}.json`)); wartungSchreiben({ plaene: [], stoerungen: [] }); } }
  catch (err) { console.error("[Instandhaltung] Sicherung der alten Störungen:", err.message); }
  d.meta.stoerungenUebernommen = new Date().toISOString();
  if ((w.stoerungen || []).length) console.log(`[Instandhaltung] ${w.stoerungen.length} Störungen übernommen`);
}
// élément du Werksplan → installation du cadastre (créée si besoin)
function ihAnlageZuWerk(d, werkId) {
  let a = d.anlagen.find(x => x.werkId === werkId || x.id === werkId);
  if (a) return a;
  const w = anlagenLesen().find(x => x.id === werkId); if (!w) return null;
  a = { id: crypto.randomUUID(), assetId: "", name: w.name, gruppe: w.typ === "halle" ? "gebaeude" : "stationaer", bereich: "", kritikalitaet: "B", kritBegruendung: "", status: "in_betrieb",
    verantwortlich: null, stellvertretung: null, kostenstelle: w.kostenstelle || "", betriebsstunden: false, zaehlerstand: null, zaehlerDatum: null, werkId: w.id, erstellt: new Date().toISOString(), uebernommen: "Werksplan" };
  d.anlagen.push(a); return a;
}
function ihSchreiben(d) { const tmp = IH_DATEI + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(d, null, 2), "utf8"); fs.renameSync(tmp, IH_DATEI); }

// reprise unique : installations du Werksplan + anciens plans de maintenance (avec leur historique) ; copie de sécurité de l'ancien fichier
function ihUebernehmen() {
  const d = ihLeer(), jetzt = new Date().toISOString();
  const typGruppe = { halle: "gebaeude", lager: "gebaeude", presse: "stationaer", aufbereitung: "stationaer", ofen: "stationaer", sonstige: "sonstiges" };
  for (const a of anlagenLesen()) {
    d.anlagen.push({ id: crypto.randomUUID(), assetId: "", name: a.name, gruppe: /mobil|stapler|radlader|bagger|lader/i.test(a.name) ? "mobil" : typGruppe[a.typ] || "sonstiges",
      bereich: a.typ === "halle" ? a.name : (anlagenLesen().find(h => h.id === a.halle)?.name || ""), kritikalitaet: "B", kritBegruendung: "", status: "in_betrieb",
      verantwortlich: null, stellvertretung: null, kostenstelle: a.kostenstelle || "", betriebsstunden: false, zaehlerstand: null, zaehlerDatum: null,
      hersteller: "", modell: "", seriennummer: "", baujahr: null, inbetriebnahme: null, garantieende: null, servicepartner: "", uebergeordnet: null,
      werkId: a.id, bemerkung: "", erstellt: jetzt, uebernommen: "Werksplan" });
  }
  let w = { plaene: [], stoerungen: [] };
  try { w = wartungLesen(); } catch { /* pas d'anciens plans */ }
  const einheit = { tage: "tag", wochen: "woche", monate: "monat" };
  for (const p of w.plaene || []) {
    const anl = d.anlagen.find(a => a.werkId === p.anlage);
    if (!anl) continue;
    const plan = { id: crypto.randomUUID(), planId: "", titel: p.titel, anlage: anl.id, wartungsart: "wartung", ausloeser: "kalender", intervall: p.intervall, einheit: einheit[p.einheit] || "monat",
      terminlogik: "dynamisch", naechsteFaelligkeit: wNaechste(p) || tagISO(), naechsterZaehlerstand: null, vorlaufTage: 14, vorlaufStunden: null,
      verantwortlich: null, beschreibung: p.beschreibung || p.titel, sicherheit: "", prioritaet: "normal", dauerStunden: null, aktiv: true, version: 1,
      letzteDurchfuehrung: p.letzte || null, erstellt: jetzt, uebernommen: "Wartungsplan", verantwortlichText: p.verantwortlich || "" };
    d.plaene.push(plan);
    for (const h of (p.historie || []).slice().reverse()) {
      d.auftraege.push({ id: crypto.randomUUID(), nummer: ihNummer(d, h.datum?.slice(0, 4)), titel: `${anl.name}: ${p.titel}`, anlage: anl.id, plan: plan.id, art: "serienwartung",
        prioritaet: "normal", status: "erledigt", faelligAm: h.datum, sollFaelligkeit: h.datum, beschreibung: plan.beschreibung, bearbeiterText: h.wer || "", beginn: h.datum, ende: h.datum,
        ergebnis: "ohne_befund", befund: h.notiz || "Aus dem bisherigen Wartungsplan übernommen.", betriebsbereit: "bereit", historie: [{ zeit: jetzt, wer: "System", aktion: "aus bisherigem Wartungsplan übernommen" }],
        erstellt: h.zeit || jetzt, uebernommen: true });
    }
  }
  try {
    if ((w.plaene || []).length) {
      fs.copyFileSync(WARTUNG_DATEI, path.join(DATEN, `wartung-vor-instandhaltung-${tagISO()}.json`));
      wartungSchreiben({ plaene: [], stoerungen: w.stoerungen || [] });
    }
  } catch (err) { console.error("[Instandhaltung] Sicherung der alten Wartungspläne:", err.message); }
  d.meta.uebernommen = jetzt;
  ihSchreiben(d);
  protokoll({ aktion: "INSTANDHALTUNG EINGERICHTET", wer: "System", tabelle: "instandhaltung.json", neu: { anlagen: d.anlagen.length, plaene: d.plaene.length, auftraege: d.auftraege.length } });
  console.log(`[Instandhaltung] eingerichtet: ${d.anlagen.length} Anlagen, ${d.plaene.length} Pläne, ${d.auftraege.length} übernommene Aufträge`);
  return d;
}
const ihNr = (d, demo, praefix = "WA") => (demo ? ihNummer(d, "DEMO", praefix) : ihNummer(d, undefined, praefix));   // démo : numéros à part
function ihNummer(d, jahr = tagISO().slice(0, 4), praefix = "WA") {
  const k = `${praefix}-${jahr}`; d.nummern[k] = (d.nummern[k] || 0) + 1;
  return `${k}-${String(d.nummern[k]).padStart(4, "0")}`;
}
const ihText = (v, max) => (v == null ? "" : String(v).trim().slice(0, max));
const ihDatum = (v) => (v && /^\d{4}-\d{2}-\d{2}$/.test(String(v).slice(0, 10)) ? String(v).slice(0, 10) : null);
const ihZahl = (v, min = 0) => (v === "" || v == null ? null : Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : (() => { throw fehler400("Ungültige Zahl."); })());
const ihPerson = (v) => { if (!v) return null; const l = String(v); if (!benutzerLesen().some(b => b.login === l)) throw fehler400("Unbekannte Person."); return l; };
const ihWahl = (v, liste, std) => (liste.includes(v) ? v : std);
const ihFrist = (a) => a.fristEnde || a.faelligAm;                          // retard et escalade : seulement après la tolérance
const ohneTest = (l) => (l || []).filter(x => !x.test);
const ohneSt = (l) => (l || []).filter(x => !x.test && x.status !== "storniert");    // pannes : sans test ni annulées

function anlagePruefen(e, alt = {}, d) {
  const name = ihText(e.name ?? alt.name, 120);
  if (!name) throw fehler400("Bitte einen Anlagennamen eingeben.");
  const assetId = ihText(e.assetId ?? alt.assetId, 40).toUpperCase();
  if (assetId && d.anlagen.some(a => a.id !== alt.id && a.assetId === assetId)) throw fehler400(`Die Asset-ID ${assetId} ist bereits vergeben.`);
  const status = ihWahl(e.status ?? alt.status, IH.status, "in_betrieb");
  const g = (k, max = 120) => ihText(e[k] ?? alt[k], max);
  const werkId = e.werkId !== undefined ? (e.werkId || null) : alt.werkId ?? null;
  if (werkId && !anlagenLesen().some(x => x.id === werkId)) throw fehler400("Das gewählte Werksplan-Element gibt es nicht.");
  return { name, assetId, gruppe: ihWahl(e.gruppe ?? alt.gruppe, IH.gruppen, "sonstiges"), bereich: g("bereich", 60), kritikalitaet: ihWahl(e.kritikalitaet ?? alt.kritikalitaet, IH.krit, "B"),
    kritBegruendung: g("kritBegruendung", 1000), status, verantwortlich: ihPerson(e.verantwortlich !== undefined ? e.verantwortlich : alt.verantwortlich),
    stellvertretung: ihPerson(e.stellvertretung !== undefined ? e.stellvertretung : alt.stellvertretung), kostenstelle: g("kostenstelle", 40),
    betriebsstunden: !!(e.betriebsstunden ?? alt.betriebsstunden), hersteller: g("hersteller"), modell: g("modell"), seriennummer: g("seriennummer", 80),
    baujahr: e.baujahr !== undefined ? (e.baujahr ? ihZahl(e.baujahr, 1900) : null) : alt.baujahr ?? null, inbetriebnahme: ihDatum(e.inbetriebnahme ?? alt.inbetriebnahme),
    garantieende: ihDatum(e.garantieende ?? alt.garantieende), servicepartner: g("servicepartner"), uebergeordnet: (e.uebergeordnet ?? alt.uebergeordnet) || null,
    werkId, bemerkung: g("bemerkung", 2000), test: !!(e.test ?? alt.test), technischerPlatz: g("technischerPlatz", 80), ausgemustertAm: status === "ausgemustert" ? (ihDatum(e.ausgemustertAm ?? alt.ausgemustertAm) || tagISO()) : null };
}
function planPruefenIH(e, alt = {}, d) {
  const titel = ihText(e.titel ?? alt.titel, 150);
  if (!titel) throw fehler400("Bitte die Tätigkeit eingeben.");
  const anlage = e.anlage ?? alt.anlage;
  if (!d.anlagen.some(a => a.id === anlage)) throw fehler400("Bitte eine Anlage wählen.");
  const ausloeser = ihWahl(e.ausloeser ?? alt.ausloeser, IH.ausloeser, "kalender");
  const intervall = e.intervall !== undefined ? ihZahl(e.intervall, 1) : alt.intervall ?? null;
  const beschreibung = ihText(e.beschreibung ?? alt.beschreibung, 4000);
  if (!beschreibung) throw fehler400("Bitte die Arbeitsbeschreibung eingeben (was genau zu tun und zu prüfen ist).");
  const p = { titel, anlage, planId: ihText(e.planId ?? alt.planId, 40).toUpperCase(), wartungsart: ihWahl(e.wartungsart ?? alt.wartungsart, IH.wartungsart, "wartung"), ausloeser,
    intervall, einheit: ihWahl(e.einheit ?? alt.einheit, IH.einheiten, "monat"), terminlogik: ihWahl(e.terminlogik ?? alt.terminlogik, ["starr", "dynamisch"], "dynamisch"),
    naechsteFaelligkeit: ihDatum(e.naechsteFaelligkeit !== undefined ? e.naechsteFaelligkeit : alt.naechsteFaelligkeit),
    naechsterZaehlerstand: e.naechsterZaehlerstand !== undefined ? ihZahl(e.naechsterZaehlerstand) : alt.naechsterZaehlerstand ?? null,
    vorlaufTage: e.vorlaufTage !== undefined ? ihZahl(e.vorlaufTage) ?? 0 : alt.vorlaufTage ?? 14, vorlaufStunden: e.vorlaufStunden !== undefined ? ihZahl(e.vorlaufStunden) : alt.vorlaufStunden ?? null,
    verantwortlich: ihPerson(e.verantwortlich !== undefined ? e.verantwortlich : alt.verantwortlich), beschreibung, sicherheit: ihText(e.sicherheit ?? alt.sicherheit, 2000),
    prioritaet: ihWahl(e.prioritaet ?? alt.prioritaet, IH.prioritaet, "normal"), dauerStunden: e.dauerStunden !== undefined ? ihZahl(e.dauerStunden) : alt.dauerStunden ?? null,
    aktiv: !!(e.aktiv ?? alt.aktiv),
    toleranzVor: e.toleranzVor !== undefined ? ihZahl(e.toleranzVor) : alt.toleranzVor ?? null, toleranzNach: e.toleranzNach !== undefined ? ihZahl(e.toleranzNach) : alt.toleranzNach ?? null,
    pruefgrundlage: ihText(e.pruefgrundlage ?? alt.pruefgrundlage, 300), befaehigung: ihText(e.befaehigung ?? alt.befaehigung, 200), ereignistyp: ihText(e.ereignistyp ?? alt.ereignistyp, 120),
    standardBearbeiter: ihPerson(e.standardBearbeiter !== undefined ? e.standardBearbeiter : alt.standardBearbeiter),
    dokumente: (Array.isArray(e.dokumente ?? alt.dokumente) ? (e.dokumente ?? alt.dokumente) : []).filter(id => (d.dokumente || []).some(x => x.id === id)).slice(0, 20),
    test: !!(e.test ?? alt.test) };
  Object.assign(p, ihZuordnung(e, d, alt));
  if (p.planId && d.plaene.some(x => x.id !== alt.id && x.planId === p.planId)) throw fehler400(`Die Wartungsplan-ID ${p.planId} ist bereits vergeben.`);
  if (p.aktiv) {
    if (!p.verantwortlich) throw fehler400("Für einen aktiven Plan ist ein Verantwortlicher nötig (er erhält die Erinnerungen).");
    if (["kalender", "betriebsstunden"].includes(ausloeser) && !intervall) throw fehler400("Bitte das Intervall eingeben.");
    if (["kalender", "einmalig"].includes(ausloeser) && !p.naechsteFaelligkeit) throw fehler400("Bitte die nächste Fälligkeit eingeben.");
    if (ausloeser === "ereignis" && !p.ereignistyp) throw fehler400("Bitte das auslösende Ereignis beschreiben (z. B. Saisonstart, Umbau, Stillstand).");
    if (ausloeser === "betriebsstunden" && p.naechsterZaehlerstand == null) throw fehler400("Bitte den nächsten Zählerstand (Betriebsstunden) eingeben.");
    if (ausloeser === "betriebsstunden" && !d.anlagen.find(a => a.id === anlage)?.betriebsstunden) throw fehler400("Diese Anlage ist nicht als betriebsstundenrelevant markiert.");
  }
  // modification significative → nouvelle version (reprise dans les ordres suivants)
  const wichtig = ["intervall", "einheit", "terminlogik", "ausloeser", "beschreibung", "anlage"].some(k => alt.id && String(alt[k] ?? "") !== String(p[k] ?? ""));
  p.version = (alt.version || 0) + (alt.id ? (wichtig ? 1 : 0) : 1);
  return p;
}
const ihVerlauf = (a, wer, aktion) => { a.historie = [{ zeit: new Date().toISOString(), wer, aktion }, ...(a.historie || [])].slice(0, 200); };

// champs repris du plan dans l'ordre (historique : le plan peut changer ensuite)
const ihAusPlan = (p, faellig) => ({ bearbeitung: p.bearbeitung ?? null, firma: p.firma ?? null, firmaFrei: p.firmaFrei || "", fristEnde: p.toleranzNach ? ihPlus(faellig, p.toleranzNach, "tag") : null, fruehestens: p.toleranzVor ? ihPlus(faellig, -p.toleranzVor, "tag") : null,
  pruefgrundlage: p.pruefgrundlage || "", befaehigung: p.befaehigung || "", dokumente: p.dokumente || [] });
// ordres en série : calendrier (échéance − anticipation), heures de service (seuil − anticipation), unique ; jamais deux fois le même Serienschlüssel
function ihSerienErzeugen(d) {
  const heute = tagISO(), neu = [];
  for (const p of d.plaene.filter(x => x.aktiv)) {
    const anl = d.anlagen.find(a => a.id === p.anlage);
    if (!anl || anl.status === "ausgemustert") continue;
    let schluessel = null, faellig = null;
    if (p.ausloeser === "ereignis") continue;
    if (p.ausloeser === "betriebsstunden") {
      if (p.naechsterZaehlerstand == null || anl.zaehlerstand == null || anl.zaehlerstand < p.naechsterZaehlerstand - (p.vorlaufStunden || 0)) continue;
      schluessel = `${p.id}|BS|${p.naechsterZaehlerstand}`; faellig = heute;
    } else {
      if (!p.naechsteFaelligkeit || tageZwischen(heute, p.naechsteFaelligkeit) > (p.vorlaufTage || 0)) continue;
      schluessel = `${p.id}|${p.naechsteFaelligkeit}`; faellig = p.naechsteFaelligkeit;
      if (p.ausloeser === "einmalig" && d.auftraege.some(a => a.plan === p.id)) continue;
    }
    if (d.auftraege.some(a => a.serienschluessel === schluessel)) continue;
    const a = { id: crypto.randomUUID(), nummer: ihNr(d, p.demo || anl.demo), titel: `${anl.name}: ${p.titel}`, anlage: anl.id, plan: p.id, art: p.wartungsart === "pruefung" ? "pruefung" : "serienwartung", ...(p.demo || anl.demo ? { demo: true } : {}),
      prioritaet: p.prioritaet, status: "offen", faelligAm: faellig, sollFaelligkeit: faellig, sollZaehlerstand: p.ausloeser === "betriebsstunden" ? p.naechsterZaehlerstand : null,
      verantwortlich: p.verantwortlich || anl.verantwortlich || null, bearbeiter: p.standardBearbeiter || null, beschreibung: p.beschreibung, sicherheit: p.sicherheit || "", terminlogik: p.terminlogik,
      planVersion: p.version, serienschluessel: schluessel, erinnerungen: {}, eskalation: 0, erstellt: new Date().toISOString(), erstelltVon: "System", historie: [], ...ihAusPlan(p, faellig), test: !!(p.test || anl.test) };
    ihVerlauf(a, "System", "automatisch aus dem Wartungsplan erzeugt");
    d.auftraege.push(a); p.erzeugtBis = faellig; neu.push(a);
  }
  return neu;
}

// clôture : preuve complète, puis mise à jour du plan (échéance suivante ou prochain seuil d'heures)
function ihAbschliessen(d, a, w, wer) {
  const fehlt = [];
  const bearbeiter = w.bearbeiter || a.bearbeiter, beginn = ihDatum(w.beginn ?? a.beginn), ende = ihDatum(w.ende ?? a.ende);
  const ergebnis = ihWahl(w.ergebnis, IH.ergebnis, null), befund = ihText(w.befund, 4000), betriebsbereit = ["bereit", "nicht_bereit"].includes(w.betriebsbereit) ? w.betriebsbereit : null;
  if (!bearbeiter) fehlt.push("Bearbeiter"); if (!beginn) fehlt.push("Beginn"); if (!ende) fehlt.push("Ende"); if (!ergebnis) fehlt.push("Ergebnis");
  if (!befund) fehlt.push("Befund / ausgeführte Arbeiten"); if (!betriebsbereit) fehlt.push("Betriebsbereitschaft");
  const plan = d.plaene.find(p => p.id === a.plan), zaehler = w.zaehlerstand !== undefined && w.zaehlerstand !== "" ? ihZahl(w.zaehlerstand) : null;
  if (plan?.ausloeser === "betriebsstunden" && ergebnis !== "nicht_durchgefuehrt" && zaehler == null) fehlt.push("Zählerstand bei Durchführung");
  const pruefung = a.art === "pruefung" || plan?.wartungsart === "pruefung";
  const mangel = pruefung ? ihWahl(w.mangelklasse, ["keiner", "gering", "erheblich", "gefaehrlich"], null) : null;
  if (pruefung && ergebnis !== "nicht_durchgefuehrt" && !mangel) fehlt.push("Mängelklasse");
  const folgeNoetig = ergebnis === "folgemassnahme" || ["gering", "erheblich", "gefaehrlich"].includes(mangel);
  const folge = w.folge || {};
  if (folgeNoetig && (!ihText(folge.titel, 150) || !ihDatum(folge.faelligAm))) fehlt.push("Folgeauftrag (Titel und Frist)");
  if (fehlt.length) throw fehler400(`Zum Abschluss fehlt: ${fehlt.join(", ")}.`);
  if (mangel === "gefaehrlich" && betriebsbereit !== "nicht_bereit") throw fehler400("Bei gefährlichem Mangel ist die Anlage nicht betriebsbereit – bitte so bewerten und die Anlage sichern.");
  if (beginn && ende && ende < beginn) throw fehler400("Das Ende liegt vor dem Beginn.");
  if (ende > tagISO()) throw fehler400("Das Ende liegt in der Zukunft.");
  Object.assign(a, { bearbeiter: ihPerson(bearbeiter), beginn, ende, ergebnis, befund, betriebsbereit, zaehlerstand: zaehler,
    arbeitszeit: w.arbeitszeit !== undefined ? ihZahl(w.arbeitszeit) : a.arbeitszeit ?? null, materialkosten: w.materialkosten !== undefined ? ihZahl(w.materialkosten) : a.materialkosten ?? null,
    fremdkosten: w.fremdkosten !== undefined ? ihZahl(w.fremdkosten) : a.fremdkosten ?? null, nachweis: ihText(w.nachweis ?? a.nachweis, 500), status: "erledigt", abgeschlossenVon: wer, abgeschlossenAm: new Date().toISOString() });
  if (mangel) a.mangelklasse = mangel;
  if (a.fruehestens && ende < a.fruehestens) { a.vorzeitig = true; ihVerlauf(a, wer, `vor dem frühesten zulässigen Termin (${datumDE(a.fruehestens)}) durchgeführt`); }
  ihVerlauf(a, wer, `abgeschlossen: ${ergebnis.replace(/_/g, " ")}${mangel ? ` · Mangel ${mangel}` : ""}${betriebsbereit === "nicht_bereit" ? " · NICHT betriebsbereit" : ""}`);
  if (folgeNoetig && !a.folgeauftrag) {
    const f = { id: crypto.randomUUID(), nummer: ihNr(d, a.demo), titel: ihText(folge.titel, 150), anlage: a.anlage, plan: null, art: "reparatur", ...(a.demo ? { demo: true } : {}),
      prioritaet: mangel === "gefaehrlich" ? "kritisch" : mangel === "erheblich" ? "hoch" : ihWahl(folge.prioritaet, IH.prioritaet, "normal"), status: "offen",
      faelligAm: ihDatum(folge.faelligAm), sollFaelligkeit: ihDatum(folge.faelligAm), verantwortlich: ihPerson(folge.verantwortlich) || a.verantwortlich, bearbeiter: null,
      beschreibung: `${ihText(folge.beschreibung, 4000) || ihText(folge.titel, 150)}\nFolgemaßnahme aus ${a.nummer}${mangel ? ` (Mangelklasse ${mangel})` : ""}: ${befund}`, erinnerungen: {}, eskalation: 0,
      erstellt: new Date().toISOString(), erstelltVon: wer, historie: [], vorgaenger: a.id, test: !!a.test, mangelFrist: mangel ? ihDatum(folge.faelligAm) : null };
    ihVerlauf(f, wer, `Folgeauftrag zu ${a.nummer}`); d.auftraege.push(f); a.folgeauftrag = f.id;
    ihVerlauf(a, wer, `Folgeauftrag ${f.nummer} angelegt (Frist ${datumDE(f.faelligAm)})`);
  }
  const anl = d.anlagen.find(x => x.id === a.anlage);
  if (anl && zaehler != null && (anl.zaehlerstand == null || zaehler > anl.zaehlerstand)) { anl.zaehlerstand = zaehler; anl.zaehlerDatum = ende; }
  const st = a.stoerung && d.stoerungen?.find(x => x.id === a.stoerung);
  if (st && !["behoben", "geschlossen", "storniert"].includes(st.status) && ergebnis !== "nicht_durchgefuehrt") {
    st.reparaturbeginn = st.reparaturbeginn || `${beginn}T00:00:00`;
    if (betriebsbereit === "bereit") { st.status = "behoben"; st.wiederinbetriebnahme = st.wiederinbetriebnahme || `${ende}T${new Date().toTimeString().slice(0, 5)}`; ihAnlageStatusNachStoerung(d, st); }
    ihVerlauf(st, "System", `Auftrag ${a.nummer} abgeschlossen${betriebsbereit === "bereit" ? ": Anlage betriebsbereit" : ": Anlage noch NICHT betriebsbereit"}`);
  }
  let fortgeschrieben = null;
  if (plan && ergebnis !== "nicht_durchgefuehrt" && !a.planFortgeschrieben) {
    plan.letzteDurchfuehrung = ende;
    if (plan.ausloeser === "betriebsstunden") { plan.naechsterZaehlerstand = zaehler + (plan.intervall || 0); fortgeschrieben = `nächster Zählerstand ${plan.naechsterZaehlerstand}`; }
    else if (plan.ausloeser === "ereignis") { fortgeschrieben = "Ereignisplan: wartet auf das nächste Ereignis"; }
    else if (plan.ausloeser === "einmalig") { plan.aktiv = false; fortgeschrieben = "einmaliger Plan erledigt und deaktiviert"; }
    else {
      const basis = plan.terminlogik === "starr" ? (a.sollFaelligkeit || plan.naechsteFaelligkeit) : ende;
      plan.naechsteFaelligkeit = ihPlus(basis, plan.intervall, plan.einheit); fortgeschrieben = `nächste Fälligkeit ${plan.naechsteFaelligkeit}`;
    }
    a.planFortgeschrieben = new Date().toISOString();
    ihVerlauf(a, "System", `Wartungsplan fortgeschrieben: ${fortgeschrieben}`);
  }
  return fortgeschrieben;
}

// rappels 30/7/0 jours et escalade (seuils réglables), une seule fois par niveau ; e-mail au responsable, escalade aussi aux administrateurs
// réglages : paliers 5/14/30 (comme le pilote) ; destinataires par niveau, par défaut direction maintenance, puis + admins, puis + direction
function ihEinstellungen() {
  const c = einstellungenLesen().instandhaltung || {}, b = benutzerLesen().filter(x => x.aktiv !== false);
  const mit = (f) => b.filter(f).map(x => x.login);
  const std = { 1: mit(x => x.ihRolle === "leitung"), 2: mit(x => x.ihRolle === "leitung" || x.rolle === "admin"), 3: mit(x => x.ihRolle === "leitung" || x.rolle === "admin" || x.ihRolle === "gf") };
  const an = c.eskalationAn || {};
  return { eskalationTage: Array.isArray(c.eskalationTage) && c.eskalationTage.length === 3 ? c.eskalationTage : [5, 14, 30],
    eskalationAn: { 1: an[1]?.length ? an[1] : std[1], 2: an[2]?.length ? an[2] : std[2], 3: an[3]?.length ? an[3] : std[3] }, eskalationAnGesetzt: !!c.eskalationAn,
    berichtAn: c.berichtAn?.length ? c.berichtAn : mit(x => x.ihRolle === "leitung" || x.ihRolle === "gf" || x.rolle === "admin") };
}
async function ihErinnern(d) {
  if (!mailer) return 0;
  const heute = tagISO(), cfg = ihEinstellungen(), stufen = cfg.eskalationTage;
  const mailVon = (login) => benutzerLesen().find(b => b.login === login && b.aktiv !== false)?.email;
  let n = 0;
  for (const a of d.auftraege.filter(x => IH_OFFEN.includes(x.status) && x.status !== "entwurf" && x.faelligAm && !x.test && !x.demo)) {
    const t = tageZwischen(heute, a.faelligAm), tf = tageZwischen(heute, ihFrist(a)), anl = d.anlagen.find(x => x.id === a.anlage);
    let stufe = null, eskal = 0;
    if (t >= 8 && t <= 30) stufe = "d30"; else if (t >= 1 && t <= 7) stufe = "d7"; else if (t === 0) stufe = "d0";
    else if (tf < 0) { eskal = stufen.filter(s => -tf >= s).length; if (eskal <= (a.eskalation || 0)) eskal = 0; }   // seul le niveau le plus haut nouvellement atteint
    if (stufe && a.erinnerungen?.[stufe]) stufe = null;
    if (!stufe && !eskal) continue;
    const zusatz = [];
    for (let s = 1; s <= eskal; s++) zusatz.push(...(cfg.eskalationAn[s] || []));
    const an = [mailVon(a.verantwortlich), mailVon(a.bearbeiter), ...zusatz.map(mailVon)].filter(Boolean);
    if (!an.length) continue;
    const titel = stufe ? (t === 0 ? "Wartungsauftrag heute fällig" : `Wartungsauftrag fällig in ${t} Tagen`) : `Eskalation Stufe ${eskal}: Wartungsauftrag ${-tf} Tage überfällig`;
    const html = mailRahmen(titel, `${a.nummer} · ${anl?.name || ""}`, liste([zeile(stufe ? "#E39A2D" : "#CF4B3B", a.titel, `Fällig am ${datumDE(a.faelligAm)} · Status ${a.status.replace(/_/g, " ")} · Priorität ${a.prioritaet}`)]),
      { text: "Auftrag öffnen", url: `${APP_URL}/#instandhaltung/${a.id}` });
    try {
      await mailSenden([...new Set(an)], `${APP_NAME} – ${titel}: ${a.titel}`, html, textVersion(html), "instandhaltung");
      if (stufe) a.erinnerungen = { ...(a.erinnerungen || {}), [stufe]: new Date().toISOString() };
      else { a.eskalation = eskal; a.letzteEskalation = new Date().toISOString(); ihVerlauf(a, "System", `Eskalation Stufe ${eskal} versendet`); }
      n++;
    } catch (err) { console.error("[Instandhaltung] Erinnerung:", err.message); }
  }
  return n;
}
async function ihAutomatik() {
  try {
    const d = ihLesen(), auto = await ihStundenAuto(d), neu = ihSerienErzeugen(d);
    let gesendet = 0;
    const heute = tagISO(), stunde = Number(new Date().toLocaleString("de-DE", { hour: "numeric", hour12: false, timeZone: "Europe/Berlin" }));
    if (d.meta.erinnerungTag !== heute && stunde >= MAIL_STUNDE) { gesendet = await ihErinnern(d) + await ihDokuErinnern(d); d.meta.erinnerungTag = heute; }
    const vormonat = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 15).toISOString().slice(0, 7);
    if (mailer && new Date().getDate() === 1 && stunde >= MAIL_STUNDE && d.meta.berichtMonat !== vormonat) {
      const an = ihEinstellungen().berichtAn.map(l => benutzerLesen().find(b => b.login === l)?.email).filter(Boolean);
      if (an.length) { try { await ihMonatsberichtSenden(d, vormonat, an); d.meta.berichtMonat = vormonat; gesendet++; } catch (err) { console.error("[Instandhaltung] Monatsbericht:", err.message); } }
    }
    if (neu.length || gesendet || auto || d.meta.erinnerungTag === heute) ihSchreiben(d);
    if (neu.length) protokoll({ aktion: "SERIENAUFTRÄGE ERZEUGT", wer: "System", tabelle: "instandhaltung.json", neu: { auftraege: neu.map(a => a.nummer) } });
  } catch (err) { console.error("[Instandhaltung] Automatik:", err.message); }
}
if (process.env.NODE_ENV !== "test") { setTimeout(ihAutomatik, 20 * 1000); setInterval(ihAutomatik, 60 * 60 * 1000); }

const ihKennzahlen = (dAlle) => {
  const d = { ...dAlle, anlagen: ohneTest(dAlle.anlagen), auftraege: ohneTest(dAlle.auftraege), stoerungen: ohneSt(dAlle.stoerungen), plaene: ohneTest(dAlle.plaene) };
  const heute = tagISO(), offen = d.auftraege.filter(a => IH_OFFEN.includes(a.status));
  const erledigt = d.auftraege.filter(a => ["erledigt", "abgenommen"].includes(a.status) && a.ende && a.faelligAm && !a.uebernommen);
  return { offen: offen.length, ueberfaellig: offen.filter(a => a.faelligAm && ihFrist(a) < heute).length, heute: offen.filter(a => a.faelligAm === heute).length,
    naechste7: offen.filter(a => a.faelligAm && a.faelligAm >= heute && tageZwischen(heute, a.faelligAm) <= 7).length,
    termintreue: erledigt.length ? erledigt.filter(a => a.ende <= ihFrist(a)).length / erledigt.length : null,
    ausserBetrieb: d.anlagen.filter(a => a.status === "ausser_betrieb" || a.status === "eingeschraenkt").length,
    offeneStoerungen: ohneSt(d.stoerungen).filter(x => !["behoben", "geschlossen"].includes(x.status)).length, stillstaende: (d.stoerungen || []).filter(x => x.stillstand && !["behoben", "geschlossen", "storniert"].includes(x.status)).length,
    teileUnterMindest: (d.teile || []).filter(t => t.aktiv !== false && (t.bestand || 0) <= (t.mindestbestand || 0)).length,
    ohneAssetId: d.anlagen.filter(a => !a.assetId && a.status !== "ausgemustert").length, ohneVerantwortlich: d.anlagen.filter(a => !a.verantwortlich && a.status !== "ausgemustert").length };
};
const ihAntwort = (req, d) => ({ anlagen: d.anlagen, plaene: d.plaene, firmen: d.firmen || [], auftraege: d.auftraege.map(a => ({ ...a, teilekosten: teileKosten(d, a.id) || null })),
  stoerungen: d.stoerungen, ablesungen: d.ablesungen.slice(-500), teile: d.teile, bewegungen: d.bewegungen.slice(-500), kennzahlen: ihKennzahlen(d), darf: ihHat(req, "stammdaten"), ich: req.benutzer.login, admin: req.benutzer.rolle === "admin",
  rechte: Object.fromEntries(IH_ALLES.map(r => [r, ihHat(req, r)])), rolle: ihRolleVon(req.benutzer), rollenNamen: IH_ROLLEN,
  dokumente: (d.dokumente || []).filter(x => !x.vertraulich || ihHat(req, "vertraulich")),
  personen: benutzerLesen().filter(b => b.aktiv !== false).map(b => ({ login: b.login, name: b.name })), werk: anlagenLesen().map(a => ({ id: a.id, name: a.name, typ: a.typ, seu: a.seu || null })),
  einstellungen: ihEinstellungen(), rollen: req.benutzer.rolle === "admin" ? benutzerLesen().map(b => ({ login: b.login, name: b.name, rolle: b.rolle, ihRolle: b.ihRolle || null, wirksam: ihRolleVon(b), email: !!b.email })) : undefined });
const ihRoute = (fn) => (req, res) => { try { const d = ihLesen(); const r = fn(req, d); ihSchreiben(d); res.json({ ...ihAntwort(req, d), ...(r || {}) }); } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); } };
const ihSchreibrecht = (req) => { if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403); };

app.get("/api/ih", (req, res) => { try { const d = ihLesen(); if (ihSerienErzeugen(d).length) ihSchreiben(d); res.json(ihAntwort(req, d)); } catch (err) { res.status(500).json({ fehler: err.message }); } });
app.post("/api/ih/anlagen", ihRoute((req, d) => {
  ihRecht(req, "stammdaten");
  const a = { id: crypto.randomUUID(), ...anlagePruefen(req.body || {}, {}, d), zaehlerstand: null, zaehlerDatum: null, erstellt: new Date().toISOString() };
  d.anlagen.push(a); protokoll({ aktion: "ANLAGE NEU", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { name: a.name, assetId: a.assetId } });
  return { neu: a.id };
}));
app.put("/api/ih/anlagen/:id", ihRoute((req, d) => {
  ihRecht(req, "stammdaten");
  const a = d.anlagen.find(x => x.id === req.params.id); if (!a) throw fehler400("Anlage nicht gefunden.", 404);
  const alt = { ...a }; Object.assign(a, anlagePruefen(req.body || {}, a, d), { geaendert: new Date().toISOString() });
  if (a.status === "ausgemustert" && alt.status !== "ausgemustert") d.plaene.filter(p => p.anlage === a.id).forEach(p => { p.aktiv = false; });
  protokoll({ aktion: "ANLAGE ÄNDERN", wer: req.benutzer.login, tabelle: "instandhaltung.json", alt: { name: alt.name, status: alt.status }, neu: { name: a.name, status: a.status } });
}));
app.post("/api/ih/plaene", ihRoute((req, d) => {
  ihRecht(req, "plan");
  const p = { id: crypto.randomUUID(), ...planPruefenIH(req.body || {}, {}, d), erstellt: new Date().toISOString(), erstelltVon: req.benutzer.login };
  if (p.aktiv) { ihRecht(req, "planFreigabe"); p.freigabe = { von: req.benutzer.login, name: req.benutzer.name, am: new Date().toISOString(), version: p.version }; }
  d.plaene.push(p); const neu = ihSerienErzeugen(d);
  protokoll({ aktion: "WARTUNGSPLAN NEU", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { titel: p.titel, aktiv: p.aktiv } });
  return { neu: p.id, erzeugt: neu.map(a => a.nummer) };
}));
app.put("/api/ih/plaene/:id", ihRoute((req, d) => {
  ihRecht(req, "plan");
  const p = d.plaene.find(x => x.id === req.params.id); if (!p) throw fehler400("Wartungsplan nicht gefunden.", 404);
  const alt = { ...p }; Object.assign(p, planPruefenIH(req.body || {}, p, d), { geaendert: new Date().toISOString() });
  if (p.aktiv && (!alt.aktiv || p.version !== alt.version || !p.freigabe)) { ihRecht(req, "planFreigabe"); p.freigabe = { von: req.benutzer.login, name: req.benutzer.name, am: new Date().toISOString(), version: p.version }; }
  const neu = ihSerienErzeugen(d);
  protokoll({ aktion: "WARTUNGSPLAN ÄNDERN", wer: req.benutzer.login, tabelle: "instandhaltung.json", alt: { titel: alt.titel, version: alt.version, aktiv: alt.aktiv }, neu: { titel: p.titel, version: p.version, aktiv: p.aktiv } });
  return { erzeugt: neu.map(a => a.nummer) };
}));
app.post("/api/ih/plaene/:id/ereignis", ihRoute((req, d) => {
  ihRecht(req, "auftrag");
  const p = d.plaene.find(x => x.id === req.params.id); if (!p) throw fehler400("Wartungsplan nicht gefunden.", 404);
  if (p.ausloeser !== "ereignis") throw fehler400("Dieser Plan wird nicht durch ein Ereignis ausgelöst.");
  if (!p.aktiv) throw fehler400("Der Plan ist nicht aktiv (freigegeben).");
  const datum = ihDatum(req.body?.datum) || tagISO(), faellig = ihDatum(req.body?.faelligAm) || datum, anl = d.anlagen.find(a => a.id === p.anlage);
  const schluessel = `${p.id}|EV|${datum}`;
  if (d.auftraege.some(a => a.serienschluessel === schluessel)) throw fehler400("Für dieses Ereignis an diesem Tag gibt es bereits einen Auftrag.", 409);
  const a = { id: crypto.randomUUID(), nummer: ihNr(d, p.demo), titel: `${anl?.name}: ${p.titel}`, anlage: p.anlage, plan: p.id, art: p.wartungsart === "pruefung" ? "pruefung" : "serienwartung", ...(p.demo ? { demo: true } : {}),
    prioritaet: p.prioritaet, status: "offen", faelligAm: faellig, sollFaelligkeit: faellig, verantwortlich: p.verantwortlich, bearbeiter: p.standardBearbeiter || null,
    beschreibung: `${p.beschreibung}\nAuslösendes Ereignis: ${p.ereignistyp} am ${datumDE(datum)}${req.body?.notiz ? ` – ${ihText(req.body.notiz, 500)}` : ""}`, sicherheit: p.sicherheit || "",
    terminlogik: p.terminlogik, planVersion: p.version, serienschluessel: schluessel, erinnerungen: {}, eskalation: 0, erstellt: new Date().toISOString(), erstelltVon: req.benutzer.login, historie: [], ...ihAusPlan(p, faellig), test: !!p.test };
  ihVerlauf(a, req.benutzer.name, `durch Ereignis „${p.ereignistyp}“ ausgelöst`); d.auftraege.push(a);
  protokoll({ aktion: "EREIGNIS → AUFTRAG", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { plan: p.titel, auftrag: a.nummer, datum } });
  return { neu: a.id };
}));
app.post("/api/ih/auftraege", ihRoute((req, d) => {
  ihRecht(req, "auftrag");
  const b = req.body || {}, anl = d.anlagen.find(x => x.id === b.anlage);
  if (!anl) throw fehler400("Bitte eine Anlage wählen.");
  const titel = ihText(b.titel, 150), beschreibung = ihText(b.beschreibung, 4000), faelligAm = ihDatum(b.faelligAm);
  if (!titel || !beschreibung || !faelligAm) throw fehler400("Titel, Arbeitsbeschreibung und Fälligkeit sind nötig.");
  const a = { id: crypto.randomUUID(), nummer: ihNr(d, anl.demo), titel, anlage: anl.id, plan: null, art: ihWahl(b.art, IH.auftragsart, "einzelwartung"), ...(anl.demo ? { demo: true } : {}), prioritaet: ihWahl(b.prioritaet, IH.prioritaet, "normal"),
    status: "offen", faelligAm, sollFaelligkeit: faelligAm, verantwortlich: ihPerson(b.verantwortlich || anl.verantwortlich), bearbeiter: ihPerson(b.bearbeiter), beschreibung,
    sicherheit: ihText(b.sicherheit, 2000), erinnerungen: {}, eskalation: 0, erstellt: new Date().toISOString(), erstelltVon: req.benutzer.login, historie: [], test: !!(b.test || anl.test),
    vorgaenger: b.vorgaenger && d.auftraege.some(x => x.id === b.vorgaenger) ? b.vorgaenger : null };
  if (!a.verantwortlich) throw fehler400("Bitte einen Verantwortlichen wählen.");
  Object.assign(a, ihZuordnung(b, d));
  ihVerlauf(a, req.benutzer.name, "Auftrag angelegt"); d.auftraege.push(a);
  protokoll({ aktion: "AUFTRAG NEU", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: a.nummer, titel } });
  return { neu: a.id };
}));
// suivi : planification, début, attente, réaffectation (pas de clôture ici)
app.put("/api/ih/auftraege/:id", ihRoute((req, d) => {
  ihRecht(req, "auftrag");
  const a = d.auftraege.find(x => x.id === req.params.id); if (!a) throw fehler400("Auftrag nicht gefunden.", 404);
  if (!IH_OFFEN.includes(a.status)) throw fehler400("Dieser Auftrag ist abgeschlossen und kann nicht mehr geändert werden.", 409);
  const b = req.body || {}, alt = a.status;
  if (b.status !== undefined) { if (!IH_OFFEN.includes(b.status)) throw fehler400("Abschließen und Stornieren bitte über die eigenen Schaltflächen."); a.status = b.status; }
  if (b.status === "in_bearbeitung" && !a.beginn) a.beginn = tagISO();
  if (b.geplantAm !== undefined) a.geplantAm = ihDatum(b.geplantAm);
  if (b.bearbeiter !== undefined) a.bearbeiter = ihPerson(b.bearbeiter);
  if (b.verantwortlich !== undefined) { a.verantwortlich = ihPerson(b.verantwortlich); if (!a.verantwortlich) throw fehler400("Ein Verantwortlicher ist nötig."); }
  if (b.prioritaet !== undefined) a.prioritaet = ihWahl(b.prioritaet, IH.prioritaet, a.prioritaet);
  if (b.notiz) a.notizen = [{ zeit: new Date().toISOString(), wer: req.benutzer.name, text: ihText(b.notiz, 2000) }, ...(a.notizen || [])];
  if (ihZuordnungGeaendert(b)) Object.assign(a, ihZuordnung(b, d, a));
  ihVerlauf(a, req.benutzer.name, b.status && b.status !== alt ? `Status: ${alt.replace(/_/g, " ")} → ${b.status.replace(/_/g, " ")}` : b.notiz ? "Notiz ergänzt" : "Auftrag aktualisiert");
}));
app.post("/api/ih/auftraege/:id/abschliessen", ihRoute((req, d) => {
  ihRecht(req, "auftrag");
  const a = d.auftraege.find(x => x.id === req.params.id); if (!a) throw fehler400("Auftrag nicht gefunden.", 404);
  if (!IH_OFFEN.includes(a.status)) throw fehler400("Der Auftrag ist bereits abgeschlossen oder storniert.", 409);
  const f = ihAbschliessen(d, a, req.body || {}, req.benutzer.name), neu = ihSerienErzeugen(d);
  protokoll({ aktion: "AUFTRAG ABGESCHLOSSEN", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: a.nummer, ergebnis: a.ergebnis, betriebsbereit: a.betriebsbereit, plan: f } });
  return { fortgeschrieben: f, erzeugt: neu.map(x => x.nummer) };
}));
// réception par une autre personne que l'intervenant (principe des 4 yeux)
app.post("/api/ih/auftraege/:id/abnehmen", ihRoute((req, d) => {
  ihRecht(req, "abnahme");
  const a = d.auftraege.find(x => x.id === req.params.id); if (!a) throw fehler400("Auftrag nicht gefunden.", 404);
  if (a.status !== "erledigt") throw fehler400("Nur erledigte Aufträge können abgenommen werden.");
  if (a.bearbeiter === req.benutzer.login) throw fehler400("Die Abnahme muss eine andere Person als der Bearbeiter durchführen (Vier-Augen-Prinzip).");
  Object.assign(a, { status: "abgenommen", abnahmeVon: req.benutzer.login, abgenommenAm: new Date().toISOString(), abnahmeNotiz: ihText(req.body?.notiz, 1000) });
  ihVerlauf(a, req.benutzer.name, "abgenommen");
  protokoll({ aktion: "AUFTRAG ABGENOMMEN", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: a.nummer } });
}));
app.post("/api/ih/auftraege/:id/stornieren", ihRoute((req, d) => {
  ihRecht(req, "stornieren");
  const a = d.auftraege.find(x => x.id === req.params.id); if (!a) throw fehler400("Auftrag nicht gefunden.", 404);
  if (!IH_OFFEN.includes(a.status)) throw fehler400("Der Auftrag ist bereits abgeschlossen oder storniert.", 409);
  const grund = ihText(req.body?.grund, 1000); if (!grund) throw fehler400("Bitte den Grund für die Stornierung angeben.");
  Object.assign(a, { status: "storniert", stornoGrund: grund, storniertVon: req.benutzer.login, storniertAm: new Date().toISOString() });
  ihVerlauf(a, req.benutzer.name, `storniert: ${grund}`);
  protokoll({ aktion: "AUFTRAG STORNIERT", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: a.nummer, grund } });
}));

// ===== Étape 2 : pannes, heures de service ======================================================
const IH2 = {
  sstatus: ["neu", "bewertet", "auftrag_erstellt", "in_bearbeitung", "behoben", "geschlossen"],
  sart: ["mechanisch", "elektrisch", "hydraulisch", "steuerung", "sicherheit", "sonstiges"],
  ursache: ["verschleiss", "bedienung", "material", "konstruktion", "wartung", "fremdeinwirkung", "unbekannt"],
  auswirkung: ["keine", "einschraenkung", "teilstillstand", "vollstillstand"]
};
const ihZeit = (v) => { if (!v) return null; const t = new Date(v); return isNaN(t) ? null : t.toISOString(); };
// statut de l'installation : arrêt total → hors service, limitation → limitée ; retour automatique quand plus aucune panne ouverte
function ihAnlageStatusNachStoerung(d, st) {
  const anl = d.anlagen.find(a => a.id === st.anlage); if (!anl) return;
  const offen = d.stoerungen.filter(x => x.anlage === anl.id && !["behoben", "geschlossen", "storniert"].includes(x.status));
  if (offen.some(x => x.produktionsauswirkung === "vollstillstand")) { if (anl.status !== "ausgemustert") { anl.statusDurchStoerung = anl.statusDurchStoerung || anl.status; anl.status = "ausser_betrieb"; } }
  else if (offen.some(x => ["teilstillstand", "einschraenkung"].includes(x.produktionsauswirkung))) {
    if (anl.status === "in_betrieb" || (anl.status === "ausser_betrieb" && anl.statusDurchStoerung)) { anl.statusDurchStoerung = anl.statusDurchStoerung || anl.status; anl.status = "eingeschraenkt"; } }
  else if (anl.statusDurchStoerung) { anl.status = anl.statusDurchStoerung === "ausser_betrieb" ? "in_betrieb" : anl.statusDurchStoerung; delete anl.statusDurchStoerung; }
}
// preuve facultative : adresse web ou chemin réseau (partage Windows) ; rien d'autre
// traitement interne ou externe : firme de la Firmenkartei ou nom saisi librement
const IH_BEARBEITUNG = ["intern", "extern"];
function ihZuordnung(b, d, alt = {}) {
  const bearbeitung = b.bearbeitung !== undefined ? (IH_BEARBEITUNG.includes(b.bearbeitung) ? b.bearbeitung : null) : alt.bearbeitung ?? null;
  if (bearbeitung !== "extern") return { bearbeitung, firma: null, firmaFrei: "" };
  const firma = b.firma !== undefined ? (b.firma || null) : alt.firma ?? null;
  if (firma && !(d.firmen || []).some(f => f.id === firma)) throw fehler400("Die gewählte Firma ist nicht (mehr) hinterlegt.");
  const firmaFrei = firma ? "" : ihText(b.firmaFrei !== undefined ? b.firmaFrei : alt.firmaFrei, 150);
  if (!firma && !firmaFrei) throw fehler400("Bitte bei „Extern“ eine Firma wählen oder den Firmennamen eingeben.");
  return { bearbeitung, firma, firmaFrei };
}
const ihZuordnungGeaendert = (b) => ["bearbeitung", "firma", "firmaFrei"].some(k => b[k] !== undefined);
function ihNachweisLink(v) {
  const l = ihText(v, 500); if (!l) return "";
  if (!/^https?:\/\/\S+$/i.test(l) && !/^\\\\[^\\\s]+\\\S+/.test(l)) throw fehler400("Bitte einen gültigen Link angeben (https://… oder \\\\Server\\Ablage\\…).");
  return l;
}
function ihStoerungAnlegen(d, b, wer, werName) {
  const anl = d.anlagen.find(a => a.id === b.anlage); if (!anl) throw fehler400("Bitte eine Anlage wählen.");
  const titel = ihText(b.titel, 150), beschreibung = ihText(b.beschreibung, 4000) || titel;
  if (!titel) throw fehler400("Bitte kurz beschreiben, was passiert ist.");
  const auswirkung = ihWahl(b.produktionsauswirkung, IH2.auswirkung, b.stillstand ? "vollstillstand" : "keine");
  const st = { id: crypto.randomUUID(), nummer: ihNr(d, anl.demo, "STO"), titel, anlage: anl.id, test: !!anl.test, ...(anl.demo ? { demo: true } : {}), gemeldetAm: ihZeit(b.gemeldetAm) || new Date().toISOString(), gemeldetVon: werName, gemeldetLogin: wer,
    prioritaet: ihWahl(b.prioritaet, IH.prioritaet, auswirkung === "vollstillstand" ? "hoch" : "normal"), stillstand: auswirkung === "vollstillstand" || !!b.stillstand, produktionsauswirkung: auswirkung,
    stoerungsart: ihWahl(b.stoerungsart, IH2.sart, "sonstiges"), beschreibung, sofortmassnahme: ihText(b.sofortmassnahme, 2000), status: "neu",
    ausfallBeginn: auswirkung !== "keine" ? (ihZeit(b.ausfallBeginn) || new Date().toISOString()) : null, historie: [], anhaenge: [], nachweisLink: ihNachweisLink(b.nachweisLink) };
  // panne récurrente : même installation, même type, dans les 90 derniers jours
  const vorher = d.stoerungen.filter(x => x.status !== "storniert" && x.anlage === anl.id && x.stoerungsart === st.stoerungsart && st.stoerungsart !== "sonstiges" && (Date.now() - new Date(x.gemeldetAm)) < 90 * 86400000);
  if (vorher.length) { st.wiederholstoerung = true; st.wiederholungVon = vorher.map(x => x.nummer); }
  ihVerlauf(st, werName, "gemeldet");
  d.stoerungen.push(st); ihAnlageStatusNachStoerung(d, st);
  if (st.stillstand && mailer && !anl.demo) {
    const html = mailRahmen("Störung: Stillstand", `${anl.name}, gemeldet von ${werName} am ${new Date(st.gemeldetAm).toLocaleString("de-DE")}`,
      liste([zeile("#CF4B3B", `${st.nummer}: ${titel}`, `${beschreibung}${st.wiederholstoerung ? ` · Wiederholstörung (zuvor ${st.wiederholungVon.join(", ")})` : ""}`)]), { text: "Störung öffnen", url: `${APP_URL}/#instandhaltung/stoerung/${st.id}` });
    const an = [...new Set([...abonnenten("kritisch"), ...[anl.verantwortlich, anl.stellvertretung].map(l => benutzerLesen().find(x => x.login === l)?.email).filter(Boolean)])];
    if (an.length) mailSenden(an, `${APP_NAME} – Stillstand: ${anl.name} (${titel})`, html, textVersion(html), "kritisch").catch(() => {});
  }
  return st;
}
function ihAblesung(d, b, wer) {
  const anl = d.anlagen.find(a => a.id === b.anlage); if (!anl) throw fehler400("Bitte eine Anlage wählen.");
  if (!anl.betriebsstunden) throw fehler400("Für diese Anlage werden keine Betriebsstunden erfasst (im Kataster „Betriebsstunden relevant“ einschalten).");
  const stand = Number(b.stand), zeit = ihZeit(b.zeit) || new Date().toISOString();
  if (!Number.isFinite(stand) || stand < 0) throw fehler400("Bitte einen gültigen Zählerstand eingeben.");
  if (new Date(zeit) > Date.now() + 5 * 60000) throw fehler400("Der Ablesezeitpunkt liegt in der Zukunft.");
  const letzte = d.ablesungen.filter(x => x.anlage === anl.id && x.plausibel).sort((x, y) => y.zeit.localeCompare(x.zeit))[0];
  if (letzte && zeit <= letzte.zeit && b.quelle !== "automatisch") throw fehler400(`Es gibt bereits eine neuere Ablesung (${new Date(letzte.zeit).toLocaleString("de-DE")}).`);
  const wechsel = !!b.wechsel, bemerkung = ihText(b.bemerkung, 500);
  if (letzte && stand < letzte.stand && !wechsel) throw fehler400(`Der Stand ist kleiner als die letzte Ablesung (${letzte.stand} h). Bei Zählertausch „Zählerwechsel“ wählen und begründen.`);
  if (wechsel && !bemerkung) throw fehler400("Bitte den Zählerwechsel in der Bemerkung erläutern.");
  const x = { id: crypto.randomUUID(), anlage: anl.id, zeit, stand, wer, quelle: ihWahl(b.quelle, ["manuell", "telematik", "werkstatt", "automatisch"], "manuell"), plausibel: true, wechsel, bemerkung };
  d.ablesungen.push(x);
  if (wechsel || anl.zaehlerstand == null || stand >= anl.zaehlerstand) { anl.zaehlerstand = stand; anl.zaehlerDatum = zeit.slice(0, 10); }
  return x;
}
// heures automatiques : somme des heures mensuelles ME de la base depuis un mois de départ, plus un relevé de base
async function ihStundenAuto(d) {
  let n = 0;
  for (const anl of d.anlagen.filter(a => a.betriebsstunden && a.stundenAuto?.quelle === "paletten" && a.stundenAuto.ab && PALETTEN_MASCHINEN[a.stundenAuto.maschine])) {
    try {
      const l = await palettenLaufstunden(anl.stundenAuto.maschine, anl.stundenAuto.ab), stand = Math.floor((Number(anl.stundenAuto.basis) || 0) + l.stunden);
      if (anl.zaehlerstand == null || stand > anl.zaehlerstand) { ihAblesung(d, { anlage: anl.id, stand, quelle: "automatisch", bemerkung: `Laufzeit laut Palettenprotokoll (${l.name})` }, "System"); n++; }
    } catch (err) { console.warn(`[Instandhaltung] Laufstunden ${anl.name}:`, err.message); }
  }
  for (const anl of d.anlagen.filter(a => a.betriebsstunden && a.stundenAuto?.quelle === "ME" && a.stundenAuto.ab)) {
    try {
      const [jab, mab] = anl.stundenAuto.ab.split("-").map(Number), heute = new Date();
      let summe = 0;
      for (let j = jab; j <= heute.getFullYear(); j++) for (const r of (await energie(j)).aktuell) if (j > jab || r.Monat >= mab) summe += Number(r.ME_Stunden) || 0;
      const stand = Math.round((Number(anl.stundenAuto.basis) || 0) + summe);
      if (anl.zaehlerstand == null || stand > anl.zaehlerstand) { ihAblesung(d, { anlage: anl.id, stand, quelle: "automatisch", bemerkung: "aus den Betriebsstunden der Anlagendaten" }, "System"); n++; }
    } catch (err) { console.warn(`[Instandhaltung] Betriebsstunden ${anl.name}:`, err.message); }
  }
  return n;
}

// ===== Documents de l'installation (métadonnées, validité, confidentialité) =====
const IH_DOKU = path.join(DATEN, "ih-dokumente");
const IH_DOKARTEN = ["betriebsanleitung", "wartungsanleitung", "schaltplan", "pruefprotokoll", "gefaehrdungsbeurteilung", "betriebsanweisung", "foto", "rechnung", "sonstiges"];
function dokMetaPruefen(m, alt = {}) {
  return { art: ihWahl(m.art ?? alt.art, IH_DOKARTEN, "sonstiges"), datum: ihDatum(m.datum ?? alt.datum), gueltigBis: ihDatum(m.gueltigBis !== undefined ? m.gueltigBis : alt.gueltigBis),
    status: ihWahl(m.status ?? alt.status, ["entwurf", "freigegeben", "ungueltig"], "freigegeben"), vertraulich: !!(m.vertraulich ?? alt.vertraulich), bemerkung: ihText(m.bemerkung ?? alt.bemerkung, 500) };
}
async function ihDokuErinnern(d) {
  if (!mailer) return 0;
  const heute = tagISO(); let n = 0;
  for (const x of (d.dokumente || []).filter(x => x.status === "freigegeben" && x.gueltigBis && tageZwischen(heute, x.gueltigBis) <= 30 && x.erinnert !== x.gueltigBis)) {
    const anl = d.anlagen.find(a => a.id === x.anlage); if (!anl || anl.test || x.demo) continue;
    const an = [...new Set([anl.verantwortlich, ...ihEinstellungen().eskalationAn[1]].map(l => benutzerLesen().find(b => b.login === l)?.email).filter(Boolean))];
    if (!an.length) continue;
    const abgelaufen = x.gueltigBis < heute;
    const html = mailRahmen(abgelaufen ? "Dokument abgelaufen" : "Dokument läuft ab", `${anl.name}`, liste([zeile(abgelaufen ? "#CF4B3B" : "#E39A2D", x.name, `${x.art} · gültig bis ${datumDE(x.gueltigBis)}`)]), { text: "Anlage öffnen", url: `${APP_URL}/#instandhaltung/anlage/${anl.id}` });
    try { await mailSenden(an, `${APP_NAME} – ${abgelaufen ? "abgelaufen" : "läuft ab"}: ${x.name} (${anl.name})`, html, textVersion(html), "instandhaltung"); x.erinnert = x.gueltigBis; n++; } catch { /* nächster Lauf */ }
  }
  return n;
}
app.post("/api/ih/anlagen/:id/dokumente", express.raw({ type: () => true, limit: "25mb" }), (req, res) => {
  try {
    ihRecht(req, "dokumente");
    const d = ihLesen(), anl = d.anlagen.find(a => a.id === req.params.id); if (!anl) throw fehler400("Anlage nicht gefunden.", 404);
    let name = "", meta = {};
    try { name = decodeURIComponent(String(req.headers["x-dateiname"] || "")); meta = JSON.parse(decodeURIComponent(String(req.headers["x-meta"] || "%7B%7D"))); } catch { /* en-têtes illisibles */ }
    name = path.basename(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim().slice(0, 150);
    const endung = path.extname(name).toLowerCase();
    if (!name || !DOKU_ENDUNGEN.includes(endung)) throw fehler400(`Dateityp nicht erlaubt. Erlaubt: ${DOKU_ENDUNGEN.join(" ")}`);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw fehler400("Die Datei ist leer.");
    const x = { id: crypto.randomUUID(), anlage: anl.id, name, datei: `${crypto.randomUUID()}${endung}`, groesse: req.body.length, zeit: new Date().toISOString(), wer: req.benutzer.name, ...dokMetaPruefen(meta) };
    if (x.vertraulich) ihRecht(req, "vertraulich");
    fs.mkdirSync(path.join(IH_DOKU, anl.id), { recursive: true }); fs.writeFileSync(path.join(IH_DOKU, anl.id, x.datei), req.body);
    d.dokumente = [...(d.dokumente || []), x]; ihSchreiben(d);
    protokoll({ aktion: "ANLAGENDOKUMENT NEU", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { anlage: anl.name, name, art: x.art, gueltigBis: x.gueltigBis } });
    res.json(ihAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/ih/dokumente/:id", (req, res) => {
  try {
    const d = ihLesen(), x = (d.dokumente || []).find(y => y.id === req.params.id); if (!x) throw fehler400("Dokument nicht gefunden.", 404);
    if (x.vertraulich) ihRecht(req, "vertraulich");
    const datei = path.join(IH_DOKU, x.anlage, x.datei); if (!fs.existsSync(datei)) throw fehler400("Datei nicht gefunden.", 404);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", `${DOKU_INLINE.includes(path.extname(x.datei).toLowerCase()) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(x.name)}`);
    res.sendFile(datei);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/ih/dokumente/:id", ihRoute((req, d) => {                   // pas de suppression : statut « ungültig »
  ihRecht(req, "dokumente");
  const x = (d.dokumente || []).find(y => y.id === req.params.id); if (!x) throw fehler400("Dokument nicht gefunden.", 404);
  if (x.vertraulich || req.body?.vertraulich) ihRecht(req, "vertraulich");
  const alt = { ...x }; Object.assign(x, dokMetaPruefen(req.body || {}, x)); if (x.gueltigBis !== alt.gueltigBis) delete x.erinnert;
  protokoll({ aktion: "ANLAGENDOKUMENT ÄNDERN", wer: req.benutzer.login, tabelle: "instandhaltung.json", alt: { status: alt.status, gueltigBis: alt.gueltigBis }, neu: { name: x.name, status: x.status, gueltigBis: x.gueltigBis } });
}));

// ===== C : contrôle de la qualité des données =====
function ihDatenqualitaet(dAlle) {
  const d = { ...dAlle, anlagen: ohneTest(dAlle.anlagen), plaene: ohneTest(dAlle.plaene), auftraege: ohneTest(dAlle.auftraege), stoerungen: ohneSt(dAlle.stoerungen) };
  const heute = tagISO(), l = [], add = (schwere, bereich, text, typ, id) => l.push({ schwere, bereich, text, ref: typ ? { typ, id } : null });
  const aktiv = d.anlagen.filter(a => a.status !== "ausgemustert");
  for (const a of aktiv) {
    if (!a.assetId) add("warnung", "Anlagen", `${a.name}: keine Asset-ID`, "anlage", a.id);
    if (!a.verantwortlich) add("warnung", "Anlagen", `${a.name}: kein Verantwortlicher`, "anlage", a.id);
    if (a.kritikalitaet === "A" && !a.kritBegruendung) add("hinweis", "Anlagen", `${a.name}: Kritikalität A ohne Begründung`, "anlage", a.id);
    if (a.betriebsstunden && (!a.zaehlerDatum || tageZwischen(a.zaehlerDatum, heute) > 30) && !a.stundenAuto) add("warnung", "Betriebsstunden", `${a.name}: seit über 30 Tagen keine Ablesung`, "anlage", a.id);
  }
  const doppelt = (feld, name) => { const m = new Map(); for (const a of aktiv) { const k = String(a[feld] || "").trim().toLowerCase(); if (!k) continue; m.set(k, [...(m.get(k) || []), a]); }
    for (const [k, v] of m) if (v.length > 1) add("fehler", "Anlagen", `${name} „${v[0][feld]}“ ${v.length}-mal vergeben: ${v.map(x => x.name).join(", ")}`, "anlage", v[0].id); };
  doppelt("seriennummer", "Seriennummer"); doppelt("name", "Anlagenname");
  for (const p of d.plaene.filter(x => x.aktiv)) {
    if (!p.verantwortlich) add("fehler", "Wartungspläne", `${p.titel}: aktiv ohne Verantwortlichen (keine Erinnerungen)`, "plan", p.id);
    if (!p.freigabe) add("hinweis", "Wartungspläne", `${p.titel}: aktiv, aber nicht formal freigegeben`, "plan", p.id);
    if (p.ausloeser === "kalender" && p.naechsteFaelligkeit && tageZwischen(p.naechsteFaelligkeit, heute) > 30 && !d.auftraege.some(a => a.plan === p.id && IH_OFFEN.includes(a.status)))
      add("warnung", "Wartungspläne", `${p.titel}: Fälligkeit ${datumDE(p.naechsteFaelligkeit)} seit über 30 Tagen überschritten, kein offener Auftrag`, "plan", p.id);
    const anl = d.anlagen.find(a => a.id === p.anlage); if (anl?.status === "ausgemustert") add("fehler", "Wartungspläne", `${p.titel}: aktiv für ausgemusterte Anlage`, "plan", p.id);
  }
  for (const a of d.auftraege.filter(x => IH_OFFEN.includes(x.status))) {
    if (!a.bearbeiter && a.faelligAm && tageZwischen(heute, a.faelligAm) <= 7) add("hinweis", "Aufträge", `${a.nummer}: fällig ${datumDE(a.faelligAm)}, noch kein Bearbeiter`, "auftrag", a.id);
    if (!a.verantwortlich) add("fehler", "Aufträge", `${a.nummer}: kein Verantwortlicher`, "auftrag", a.id);
  }
  for (const x of d.stoerungen) {
    if (x.status === "neu" && tageZwischen(String(x.gemeldetAm).slice(0, 10), heute) > 7) add("warnung", "Störungen", `${x.nummer}: seit über 7 Tagen nicht bewertet`, "stoerung", x.id);
    if (x.status === "behoben" && x.wiederinbetriebnahme && tageZwischen(String(x.wiederinbetriebnahme).slice(0, 10), heute) > 14) add("hinweis", "Störungen", `${x.nummer}: behoben, aber nicht geschlossen (Ursache dokumentieren)`, "stoerung", x.id);
  }
  for (const x of (d.dokumente || []).filter(y => y.status === "freigegeben" && y.gueltigBis && y.gueltigBis < heute)) add("warnung", "Dokumente", `${x.name}: seit ${datumDE(x.gueltigBis)} abgelaufen`, "anlage", x.anlage);
  for (const t of (d.teile || []).filter(y => y.aktiv !== false)) { if (!t.lagerort) add("hinweis", "Ersatzteile", `${t.bezeichnung}: kein Lagerort`, "teil", t.id); if (t.preis == null) add("hinweis", "Ersatzteile", `${t.bezeichnung}: kein Preis (Kosten unvollständig)`, "teil", t.id); }
  const rang = { fehler: 0, warnung: 1, hinweis: 2 };
  return l.sort((x, y) => rang[x.schwere] - rang[y.schwere]);
}
app.get("/api/ih/qualitaet", (req, res) => { try { res.json(ihDatenqualitaet(ihLesen())); } catch (err) { res.status(500).json({ fehler: err.message }); } });

// ===== C : rapport mensuel Instandhaltung (comme le flux 07 du pilote) =====
function ihMonatsdaten(dAlle, monat) {
  const d = { ...dAlle, anlagen: ohneTest(dAlle.anlagen), auftraege: ohneTest(dAlle.auftraege), stoerungen: ohneSt(dAlle.stoerungen) };
  const im = (x) => String(x || "").startsWith(monat), heute = tagISO(), name = (id) => d.anlagen.find(a => a.id === id)?.name || "–";
  const faellig = d.auftraege.filter(a => im(a.faelligAm) && !["entwurf", "storniert"].includes(a.status));
  const erledigt = d.auftraege.filter(a => ["erledigt", "abgenommen"].includes(a.status) && im(a.ende) && !a.uebernommen);
  const ueber = d.auftraege.filter(a => IH_OFFEN.includes(a.status) && a.faelligAm && ihFrist(a) < heute);
  const st = d.stoerungen.filter(x => im(x.gemeldetAm));
  const stillH = st.reduce((s, x) => s + (x.stillstand ? stunden(x.ausfallBeginn || x.gemeldetAm, x.wiederinbetriebnahme || new Date().toISOString()) || 0 : 0), 0);
  const kosten = erledigt.reduce((s, a) => s + (a.materialkosten || 0) + (a.fremdkosten || 0) + teileKosten(d, a.id), 0);
  return { monat, erstellt: new Date().toISOString(), faellig: faellig.length, erledigt: erledigt.length, fristgerecht: erledigt.filter(a => a.faelligAm && a.ende <= ihFrist(a)).length,
    ueberfaellig: ueber.length, stoerungen: st.length, stillstandH: stillH, wiederholungen: st.filter(x => x.wiederholstoerung).length, kosten,
    arbeitszeit: erledigt.reduce((s, a) => s + (a.arbeitszeit || 0), 0), teileUnterMindest: (d.teile || []).filter(t => t.aktiv !== false && (t.bestand || 0) <= (t.mindestbestand || 0)).length,
    listeUeber: ueber.sort((a, b) => ihFrist(a).localeCompare(ihFrist(b))).slice(0, 40).map(a => ({ nummer: a.nummer, titel: a.titel, anlage: name(a.anlage), faellig: a.faelligAm, tage: tageZwischen(ihFrist(a), heute), verantwortlich: benutzerLesen().find(b => b.login === a.verantwortlich)?.name || "–" })),
    listeErledigt: erledigt.sort((a, b) => a.ende.localeCompare(b.ende)).slice(0, 60).map(a => ({ nummer: a.nummer, titel: a.titel, anlage: name(a.anlage), ende: a.ende, ergebnis: a.ergebnis, fristgerecht: a.faelligAm ? a.ende <= ihFrist(a) : null, kosten: (a.materialkosten || 0) + (a.fremdkosten || 0) + teileKosten(d, a.id) })),
    listeStoerungen: st.slice(0, 40).map(x => ({ nummer: x.nummer, titel: x.titel, anlage: name(x.anlage), gemeldet: x.gemeldetAm, auswirkung: x.produktionsauswirkung, status: x.status, wiederholung: !!x.wiederholstoerung })),
    qualitaet: ihDatenqualitaet(dAlle).filter(x => x.schwere !== "hinweis").length };
}
async function ihMonatsberichtSenden(dAlle, monat, an) {
  const ohneDemo = (l) => (l || []).filter(x => !x.demo), d = { ...dAlle, anlagen: ohneDemo(dAlle.anlagen), auftraege: ohneDemo(dAlle.auftraege), stoerungen: ohneDemo(dAlle.stoerungen), teile: ohneDemo(dAlle.teile) };
  const m = ihMonatsdaten(d, monat), [j, mo] = monat.split("-").map(Number);
  const tab = (kopf, zeilen) => `<table role="presentation" width="100%" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:12.5px">
    <tr>${kopf.map(k => `<th align="left" style="background:#1F2B35;color:#fff">${esc(k)}</th>`).join("")}</tr>${zeilen.map((z, i) => `<tr style="background:${i % 2 ? "#F7F9FA" : "#fff"}">${z.map(v => `<td style="border-bottom:1px solid #E3E8EE">${esc(v)}</td>`).join("")}</tr>`).join("")}</table>`;
  const html = mailRahmen(`Instandhaltung – Monatsbericht ${MONATE[mo - 1]} ${j}`, `Erstellt am ${new Date().toLocaleString("de-DE")}`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      ${kachel("Im Monat fällig", String(m.faellig), `${m.erledigt} erledigt`)}
      ${kachel("Termintreue", m.erledigt ? prozent(m.fristgerecht / m.erledigt) : "–", `${m.fristgerecht} fristgerecht`)}
      ${kachel("Überfällig (heute)", String(m.ueberfaellig), "nach Toleranz", m.ueberfaellig ? "#CF4B3B" : undefined)}
      ${kachel("Störungen", String(m.stoerungen), `${dez(m.stillstandH, 1)} h Stillstand`)}</tr></table>
    <p>Instandhaltungskosten: <b>${zahlDE(m.kosten)} €</b> · Arbeitszeit ${dez(m.arbeitszeit, 1)} h · ${m.wiederholungen} Wiederholstörungen · ${m.teileUnterMindest} Ersatzteile unter Mindestbestand · ${m.qualitaet} offene Datenqualitäts-Punkte</p>
    ${m.listeUeber.length ? `<h3 style="font-size:15px">Überfällige Aufträge</h3>${tab(["Nummer", "Auftrag", "Fällig", "Tage über Frist", "Verantwortlich"], m.listeUeber.map(x => [x.nummer, x.titel, datumDE(x.faellig), String(x.tage), x.verantwortlich]))}` : ""}
    ${m.listeStoerungen.length ? `<h3 style="font-size:15px">Störungen im Monat</h3>${tab(["Nummer", "Störung", "Anlage", "Auswirkung", "Status"], m.listeStoerungen.map(x => [x.nummer, x.titel, x.anlage, x.auswirkung, x.status]))}` : ""}`,
    { text: "Instandhaltung öffnen", url: `${APP_URL}/#instandhaltung` });
  await mailSenden(an, `${APP_NAME} – Instandhaltung Monatsbericht ${MONATE[mo - 1]} ${j}`, html, textVersion(html), "monat");
}
app.get("/api/ih/bericht", (req, res) => {
  try { const monat = /^\d{4}-\d{2}$/.test(req.query.monat || "") ? req.query.monat : new Date(new Date().getFullYear(), new Date().getMonth() - 1, 15).toISOString().slice(0, 7); res.json(ihMonatsdaten(ihLesen(), monat)); }
  catch (err) { res.status(500).json({ fehler: err.message }); }
});

// ===== Étape 3 : pièces de rechange ============================================================
const IH3 = { einheiten: ["stueck", "liter", "kilogramm", "satz", "meter"], arten: ["zugang", "verbrauch", "rueckgabe", "korrektur_plus", "korrektur_minus"] };
function teilPruefen(e, alt = {}, d) {
  const g = (k, max = 120) => ihText(e[k] ?? alt[k], max);
  const artikelnummer = g("artikelnummer", 60), bezeichnung = g("bezeichnung", 160);
  if (!artikelnummer || !bezeichnung) throw fehler400("Artikelnummer und Bezeichnung sind nötig.");
  if (d.teile.some(t => t.id !== alt.id && t.artikelnummer.toLowerCase() === artikelnummer.toLowerCase())) throw fehler400(`Die Artikelnummer ${artikelnummer} gibt es bereits.`);
  const z = (k) => (e[k] !== undefined ? ihZahl(e[k]) : alt[k] ?? null);
  return { artikelnummer, bezeichnung, hersteller: g("hersteller"), lagerort: g("lagerort", 60), einheit: ihWahl(e.einheit ?? alt.einheit, IH3.einheiten, "stueck"),
    mindestbestand: z("mindestbestand") ?? 0, bestellmenge: z("bestellmenge"), lieferant: g("lieferant"), lieferzeitTage: z("lieferzeitTage"), preis: z("preis"),
    anlagen: (Array.isArray(e.anlagen ?? alt.anlagen) ? (e.anlagen ?? alt.anlagen) : []).filter(id => d.anlagen.some(a => a.id === id)), aktiv: (e.aktiv ?? alt.aktiv) !== false };
}
function ihBuchen(d, b, wer) {
  const t = d.teile.find(x => x.id === b.teil); if (!t) throw fehler400("Ersatzteil nicht gefunden.");
  const art = ihWahl(b.art, IH3.arten, null), menge = Number(b.menge);
  if (!art) throw fehler400("Bitte die Bewegungsart wählen.");
  if (!(menge > 0)) throw fehler400("Die Menge muss größer als 0 sein (das Vorzeichen ergibt sich aus der Bewegungsart).");
  const faktor = ["zugang", "rueckgabe", "korrektur_plus"].includes(art) ? 1 : -1, neu = Math.round(((t.bestand || 0) + faktor * menge) * 1000) / 1000;
  if (neu < 0) throw fehler400(`Nicht genug Bestand: vorhanden ${t.bestand || 0}, Entnahme ${menge}.`);
  const beleg = ihText(b.beleg, 500);
  if (art.startsWith("korrektur") && !beleg) throw fehler400("Bitte die Korrektur begründen.");
  const auftrag = b.auftrag ? d.auftraege.find(a => a.id === b.auftrag) : null;
  if (b.auftrag && !auftrag) throw fehler400("Auftrag nicht gefunden.");
  const x = { id: crypto.randomUUID(), nummer: ihNummer(d, undefined, "BW"), teil: t.id, art, menge, zeit: new Date().toISOString(), auftrag: auftrag?.id || null, wer, beleg, preis: t.preis ?? null };
  d.bewegungen.push(x); t.bestand = neu;
  if (auftrag) ihVerlauf(auftrag, wer, `Material: ${menge} × ${t.bezeichnung} (${art.replace(/_/g, " ")})`);
  // stock minimum : une seule alerte jusqu'au réapprovisionnement
  if (neu <= (t.mindestbestand || 0) && !t.meldung) {
    t.meldung = new Date().toISOString();
    if (mailer) {
      const an = [...new Set([...abonnenten("kritisch"), ...benutzerLesen().filter(u => u.rolle === "admin" && u.email && u.aktiv !== false).map(u => u.email)])];
      const html = mailRahmen("Ersatzteil unter Mindestbestand", `${t.artikelnummer} · ${t.bezeichnung}`, liste([zeile("#E39A2D", `Bestand ${neu} (Mindestbestand ${t.mindestbestand})`,
        `${t.lieferant ? `Lieferant ${t.lieferant}` : "kein Lieferant hinterlegt"}${t.bestellmenge ? ` · Bestellmenge ${t.bestellmenge}` : ""}${t.lieferzeitTage ? ` · Lieferzeit ${t.lieferzeitTage} Tage` : ""}`)]), { text: "Ersatzteile öffnen", url: `${APP_URL}/#instandhaltung` });
      if (an.length) mailSenden(an, `${APP_NAME} – Mindestbestand erreicht: ${t.bezeichnung}`, html, textVersion(html), "kritisch").catch(() => {});
    }
  }
  if (neu > (t.mindestbestand || 0)) delete t.meldung;
  return x;
}
const teileKosten = (d, auftragId) => d.bewegungen.filter(x => x.auftrag === auftragId).reduce((s, x) => s + (x.art === "verbrauch" ? 1 : x.art === "rueckgabe" ? -1 : 0) * x.menge * (x.preis || 0), 0);

// ===== Étape 4 : pilotage =====================================================================
const stunden = (a, b) => (a && b ? Math.max(0, (new Date(b) - new Date(a)) / 3600000) : null);
function ihAuswertung(dAlle, jahr) {
  const d = { ...dAlle, anlagen: ohneTest(dAlle.anlagen), auftraege: ohneTest(dAlle.auftraege), stoerungen: ohneSt(dAlle.stoerungen) };
  const imJahr = (x) => String(x || "").startsWith(String(jahr)), heute = tagISO();
  const erledigt = d.auftraege.filter(a => ["erledigt", "abgenommen"].includes(a.status) && imJahr(a.ende));
  const offen = d.auftraege.filter(a => IH_OFFEN.includes(a.status));
  const ueber = offen.filter(a => a.faelligAm && ihFrist(a) < heute);
  const kosten = (a) => (a.materialkosten || 0) + (a.fremdkosten || 0) + teileKosten(d, a.id);
  const monate = Array.from({ length: 12 }, (_, i) => ({ monat: i + 1, kosten: 0, erledigt: 0, fristgerecht: 0, stoerungen: 0, stillstandH: 0 }));
  for (const a of erledigt) { const m = monate[Number(a.ende.slice(5, 7)) - 1]; m.kosten += kosten(a); m.erledigt++; if (a.faelligAm && a.ende <= ihFrist(a)) m.fristgerecht++; }
  const stJahr = d.stoerungen.filter(x => imJahr(x.gemeldetAm));
  const proAnlage = new Map();
  for (const x of stJahr) {
    const m = monate[Number(String(x.gemeldetAm).slice(5, 7)) - 1]; m.stoerungen++;
    const h = x.stillstand ? stunden(x.ausfallBeginn || x.gemeldetAm, x.wiederinbetriebnahme || (["behoben", "geschlossen", "storniert"].includes(x.status) ? null : new Date().toISOString())) : 0;
    m.stillstandH += h || 0;
    const e = proAnlage.get(x.anlage) || { anlage: x.anlage, stoerungen: 0, stillstandH: 0, wiederholung: 0, kosten: 0 };
    e.stoerungen++; e.stillstandH += h || 0; if (x.wiederholstoerung) e.wiederholung++; proAnlage.set(x.anlage, e);
  }
  for (const a of erledigt) { const e = proAnlage.get(a.anlage) || { anlage: a.anlage, stoerungen: 0, stillstandH: 0, wiederholung: 0, kosten: 0 }; e.kosten += kosten(a); proAnlage.set(a.anlage, e); }
  const behoben = stJahr.filter(x => x.wiederinbetriebnahme && x.stillstand);
  const mttr = behoben.length ? behoben.reduce((s, x) => s + stunden(x.ausfallBeginn || x.gemeldetAm, x.wiederinbetriebnahme), 0) / behoben.length : null;
  const reaktion = stJahr.filter(x => x.reaktionsbeginn);
  const planIst = erledigt.filter(a => a.plan && a.arbeitszeit != null).map(a => ({ plan: d.plaene.find(p => p.id === a.plan)?.dauerStunden, ist: a.arbeitszeit })).filter(x => x.plan);
  return { jahr, erledigt: erledigt.length, termintreue: erledigt.filter(a => a.faelligAm).length ? erledigt.filter(a => a.faelligAm && a.ende <= ihFrist(a)).length / erledigt.filter(a => a.faelligAm).length : null,
    offen: offen.length, ueberfaellig: ueber.length, ueberfaelligAlterTage: ueber.length ? Math.round(ueber.reduce((s, a) => s + tageZwischen(ihFrist(a), heute), 0) / ueber.length) : 0,
    stoerungen: stJahr.length, offeneStoerungen: d.stoerungen.filter(x => !["behoben", "geschlossen", "storniert"].includes(x.status)).length, wiederholstoerungen: stJahr.filter(x => x.wiederholstoerung).length,
    stillstandH: monate.reduce((s, m) => s + m.stillstandH, 0), mttrH: mttr, reaktionH: reaktion.length ? reaktion.reduce((s, x) => s + stunden(x.gemeldetAm, x.reaktionsbeginn), 0) / reaktion.length : null,
    kosten: monate.reduce((s, m) => s + m.kosten, 0), arbeitszeitPlan: planIst.reduce((s, x) => s + x.plan, 0), arbeitszeitIst: planIst.reduce((s, x) => s + x.ist, 0),
    teileUnterMindest: d.teile.filter(t => t.aktiv !== false && (t.bestand || 0) <= (t.mindestbestand || 0)).length,
    monate, proAnlage: [...proAnlage.values()].sort((a, b) => b.stillstandH - a.stillstandH || b.stoerungen - a.stoerungen) };
}

// compatibilité : les anciennes pages (cockpit, Werksplan 3D, Hallenmonitor, saisie mobile, ISO) lisent le module au format d'avant
function wartungKompat() {
  const d = ihLesen(), werk = (id) => d.anlagen.find(a => a.id === id)?.werkId || id;
  const alteEinheit = { tag: ["tage", 1], woche: ["wochen", 1], monat: ["monate", 1], jahr: ["monate", 12] };
  const plaene = d.plaene.filter(p => p.aktiv && p.ausloeser !== "betriebsstunden" && p.naechsteFaelligkeit).map(p => {
    const [e, f] = alteEinheit[p.einheit] || ["monate", 1], n = (p.intervall || 1) * f;
    return { id: p.id, anlage: werk(p.anlage), titel: p.titel, intervall: n, einheit: e, naechste: p.naechsteFaelligkeit,
      letzte: ihPlus(p.naechsteFaelligkeit, -n, e === "tage" ? "tag" : e === "wochen" ? "woche" : "monat"), verantwortlich: benutzerLesen().find(b => b.login === p.verantwortlich)?.name || null, beschreibung: p.beschreibung, historie: [] };
  });
  const stoerungen = d.stoerungen.filter(x => x.status !== "storniert").sort((a, b) => String(b.gemeldetAm).localeCompare(String(a.gemeldetAm))).map(x => ({ id: x.id, anlage: werk(x.anlage), titel: x.titel, stufe: x.stillstand ? "stillstand" : "eingeschraenkt",
    beschreibung: x.beschreibung, beginn: x.ausfallBeginn || x.gemeldetAm, ende: ["behoben", "geschlossen", "storniert"].includes(x.status) ? (x.wiederinbetriebnahme || x.geschlossenAm || x.gemeldetAm) : null,
    ursache: x.ursache || null, behebung: x.korrekturmassnahme || null, gemeldetVon: x.gemeldetVon, nummer: x.nummer, status: x.status }));
  return { plaene, stoerungen };
}
const IH_ALT = "Wartungspläne werden jetzt im Modul „Instandhaltung“ gepflegt.";

// ---------------------------------------------------------------------
// Firmenkartei (entreprises externes) : fiches, factures (fichier ou lien), vorgänge liés
// ---------------------------------------------------------------------
const ihFirmaRecht = (req) => { if (!ihHat(req, "stammdaten") && !ihHat(req, "teileStamm")) throw fehler400("Keine Berechtigung: Firmen pflegen Instandhaltungsleitung und Einkauf.", 403); };
function ihFirmaPruefen(b, d, alt = {}) {
  const w = (k, max) => ihText(b[k] !== undefined ? b[k] : alt[k], max);
  const name = w("name", 150); if (!name) throw fehler400("Bitte den Firmennamen eingeben.");
  if ((d.firmen || []).some(f => f.id !== alt.id && f.name.trim().toLowerCase() === name.toLowerCase())) throw fehler400(`Die Firma „${name}“ ist bereits hinterlegt.`);
  const email = w("email", 150); if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fehler400("Die E-Mail-Adresse ist ungültig.");
  const emailAp = w("emailAp", 150); if (emailAp && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAp)) throw fehler400("Die E-Mail-Adresse des Ansprechpartners ist ungültig.");
  const webseite = w("webseite", 300); if (webseite && !/^https?:\/\/\S+$/i.test(webseite)) throw fehler400("Die Webseite muss mit http:// oder https:// beginnen.");
  return { name, kundennummer: w("kundennummer", 60), kategorie: w("kategorie", 150), ansprechpartner: w("ansprechpartner", 150), telefon: w("telefon", 60), mobil: w("mobil", 60), telefonAp: w("telefonAp", 60),
    email, emailAp, adresse: w("adresse", 400), webseite, leistungen: w("leistungen", 2000), vertrag: w("vertrag", 1000), notizen: w("notizen", 4000) };
}
app.post("/api/ih/firmen", ihRoute((req, d) => {
  ihFirmaRecht(req); d.firmen = d.firmen || [];
  const f = { id: crypto.randomUUID(), ...ihFirmaPruefen(req.body || {}, d), aktiv: true, rechnungen: [], erstellt: new Date().toISOString(), erstelltVon: req.benutzer.login };
  d.firmen.push(f);
  // vorgänge déjà saisis avec ce nom (saisie libre) : reliés à la nouvelle fiche
  let verknuepft = 0;
  if (req.body?.verknuepfen) for (const x of [...d.stoerungen, ...d.auftraege, ...d.plaene])
    if (x.bearbeitung === "extern" && !x.firma && String(x.firmaFrei || "").trim().toLowerCase() === f.name.toLowerCase()) { x.firma = f.id; x.firmaFrei = ""; verknuepft++; }
  protokoll({ aktion: "FIRMA NEU", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { name: f.name, kundennummer: f.kundennummer, verknuepft } });
  return { neu: f.id, verknuepft };
}));
app.put("/api/ih/firmen/:id", ihRoute((req, d) => {
  ihFirmaRecht(req);
  const f = (d.firmen || []).find(x => x.id === req.params.id); if (!f) throw fehler400("Firma nicht gefunden.", 404);
  const alt = { name: f.name, aktiv: f.aktiv };
  Object.assign(f, ihFirmaPruefen(req.body || {}, d, f));
  if (req.body?.aktiv !== undefined) f.aktiv = !!req.body.aktiv;
  f.geaendert = new Date().toISOString();
  protokoll({ aktion: f.aktiv === alt.aktiv ? "FIRMA GEÄNDERT" : f.aktiv ? "FIRMA REAKTIVIERT" : "FIRMA ARCHIVIERT", wer: req.benutzer.login, tabelle: "instandhaltung.json", alt, neu: { name: f.name, aktiv: f.aktiv } });
}));
// suppression d'une fiche saisie par erreur : seulement sans vorgang lié et sans facture (sinon archiver)
app.delete("/api/ih/firmen/:id", ihRoute((req, d) => {
  ihFirmaRecht(req);
  const f = (d.firmen || []).find(x => x.id === req.params.id); if (!f) throw fehler400("Firma nicht gefunden.", 404);
  const verknuepft = [...d.stoerungen, ...d.auftraege, ...d.plaene].filter(x => x.firma === f.id).length;
  if (verknuepft) throw fehler400(`„${f.name}“ ist mit ${verknuepft} ${verknuepft === 1 ? "Vorgang" : "Vorgängen"} verknüpft und kann nicht gelöscht werden – bitte archivieren.`, 409);
  if ((f.rechnungen || []).length) throw fehler400(`„${f.name}“ hat ${f.rechnungen.length} ${f.rechnungen.length === 1 ? "Rechnung" : "Rechnungen"} – bitte zuerst die Rechnungen entfernen oder die Firma archivieren.`, 409);
  d.firmen = d.firmen.filter(x => x.id !== f.id);
  fs.rmSync(path.join(IH_DOKU, "firmen", f.id), { recursive: true, force: true });
  protokoll({ aktion: "FIRMA GELÖSCHT", wer: req.benutzer.login, tabelle: "instandhaltung.json", alt: f });
  return { geloescht: f.name };
}));
app.post("/api/ih/firmen/:id/rechnungen", ihRoute((req, d) => {
  ihFirmaRecht(req);
  const f = (d.firmen || []).find(x => x.id === req.params.id); if (!f) throw fehler400("Firma nicht gefunden.", 404);
  const b = req.body || {}, nummer = ihText(b.nummer, 60), link = ihNachweisLink(b.link);
  const betrag = b.betrag === "" || b.betrag == null ? null : Number(b.betrag);
  if (betrag != null && (!Number.isFinite(betrag) || Math.abs(betrag) > 1e9)) throw fehler400("Ungültiger Betrag.");
  if (!nummer && !link && !b.mitDatei) throw fehler400("Bitte mindestens die Rechnungsnummer, einen Link oder eine Datei angeben.");
  const r = { id: crypto.randomUUID(), nummer, datum: ihDatum(b.datum), betrag, link, vorgang: ihText(b.vorgang, 40).toUpperCase(), notiz: ihText(b.notiz, 500), datei: null,
    erstellt: new Date().toISOString(), wer: req.benutzer.name };
  f.rechnungen = [r, ...(f.rechnungen || [])].slice(0, 2000);
  protokoll({ aktion: "RECHNUNG ERFASST", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { firma: f.name, nummer, betrag, vorgang: r.vorgang } });
  return { neuRechnung: r.id };
}));
const FIRMA_ENDUNGEN = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
app.post("/api/ih/firmen/:id/rechnungen/:rid/datei", express.raw({ type: () => true, limit: "20mb" }), (req, res) => {
  try {
    ihFirmaRecht(req);
    const d = ihLesen(), f = (d.firmen || []).find(x => x.id === req.params.id), r = f?.rechnungen?.find(x => x.id === req.params.rid);
    if (!r) throw fehler400("Rechnung nicht gefunden.", 404);
    let name = ""; try { name = decodeURIComponent(String(req.headers["x-dateiname"] || "")); } catch { /* sans nom */ }
    name = path.basename(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim().slice(0, 150) || "rechnung.pdf";
    const endung = path.extname(name).toLowerCase();
    if (!FIRMA_ENDUNGEN[endung]) throw fehler400("Bitte eine PDF-Datei oder ein Bild (JPG, PNG, WEBP) wählen.");
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw fehler400("Die Datei ist leer.");
    const ordner = path.join(IH_DOKU, "firmen", f.id); fs.mkdirSync(ordner, { recursive: true });
    if (r.datei?.datei) fs.rmSync(path.join(ordner, r.datei.datei), { force: true });
    r.datei = { name, datei: `${crypto.randomUUID()}${endung}`, groesse: req.body.length, sha256: crypto.createHash("sha256").update(req.body).digest("hex") };
    fs.writeFileSync(path.join(ordner, r.datei.datei), req.body); ihSchreiben(d);
    protokoll({ aktion: "RECHNUNG DATEI", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { firma: f.name, nummer: r.nummer, datei: name } });
    res.json(ihAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/ih/firmen/:id/rechnungen/:rid/datei", (req, res) => {
  try {
    const d = ihLesen(), f = (d.firmen || []).find(x => x.id === req.params.id), r = f?.rechnungen?.find(x => x.id === req.params.rid);
    if (!r?.datei) throw fehler400("Datei nicht gefunden.", 404);
    const datei = path.join(IH_DOKU, "firmen", f.id, r.datei.datei); if (!fs.existsSync(datei)) throw fehler400("Datei nicht gefunden.", 404);
    const typ = FIRMA_ENDUNGEN[path.extname(r.datei.datei).toLowerCase()] || "application/octet-stream";
    res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Content-Type", typ);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(r.datei.name)}`);
    res.sendFile(datei);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/ih/firmen/:id/rechnungen/:rid", ihRoute((req, d) => {
  ihFirmaRecht(req);
  const f = (d.firmen || []).find(x => x.id === req.params.id), r = f?.rechnungen?.find(x => x.id === req.params.rid);
  if (!r) throw fehler400("Rechnung nicht gefunden.", 404);
  if (r.datei?.datei) fs.rmSync(path.join(IH_DOKU, "firmen", f.id, r.datei.datei), { force: true });
  f.rechnungen = f.rechnungen.filter(x => x.id !== r.id);
  protokoll({ aktion: "RECHNUNG ENTFERNT", wer: req.benutzer.login, tabelle: "instandhaltung.json", alt: { firma: f.name, nummer: r.nummer, betrag: r.betrag, datei: r.datei?.name || null } });
}));
app.post("/api/ih/stoerungen", ihRoute((req, d) => {                    // signaler une panne : tous sauf le rôle audit (lecture seule)
  ihRecht(req, "stoerungMelden");
  if (!IH.prioritaet.includes(req.body?.prioritaet)) throw fehler400("Bitte die Priorität wählen (Niedrig, Normal, Hoch oder Kritisch).");
  if (!IH2.auswirkung.includes(req.body?.produktionsauswirkung)) throw fehler400("Bitte die Auswirkung auf die Produktion wählen.");
  const zuordnung = ihZuordnung(req.body || {}, d);
  const st = ihStoerungAnlegen(d, req.body || {}, req.benutzer.login, req.benutzer.name);
  Object.assign(st, zuordnung);
  protokoll({ aktion: "STÖRUNG GEMELDET", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: st.nummer, titel: st.titel, stillstand: st.stillstand } });
  return { neu: st.id };
}));
const ST_ENDUNGEN = [".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".gif", ".pdf"], ST_BILD = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".pdf": "application/pdf" };
app.post("/api/ih/stoerungen/:id/anhang", express.raw({ type: () => true, limit: "15mb" }), (req, res) => {
  try {
    ihRecht(req, "stoerungMelden");
    const d = ihLesen(), st = d.stoerungen.find(x => x.id === req.params.id); if (!st) throw fehler400("Störung nicht gefunden.", 404);
    if (st.gemeldetLogin !== req.benutzer.login && !ihHat(req, "stoerungBewerten")) throw fehler400("Nachweise kann nur die meldende Person oder die Instandhaltung ergänzen.", 403);
    if ((st.anhaenge || []).length >= 6) throw fehler400("Höchstens 6 Fotos oder Dateien je Störung.");
    let name = ""; try { name = decodeURIComponent(String(req.headers["x-dateiname"] || "")); } catch { /* en-tête illisible */ }
    name = path.basename(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim().slice(0, 150) || "foto.jpg";
    const endung = path.extname(name).toLowerCase();
    if (!ST_ENDUNGEN.includes(endung)) throw fehler400("Bitte ein Foto (JPG, PNG, WEBP, HEIC) oder eine PDF-Datei wählen.");
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw fehler400("Die Datei ist leer.");
    const x = { id: crypto.randomUUID(), name, datei: `${crypto.randomUUID()}${endung}`, groesse: req.body.length, zeit: new Date().toISOString(), wer: req.benutzer.name };
    const ordner = path.join(IH_DOKU, "stoerungen", st.id); fs.mkdirSync(ordner, { recursive: true }); fs.writeFileSync(path.join(ordner, x.datei), req.body);
    st.anhaenge = [...(st.anhaenge || []), x]; ihVerlauf(st, req.benutzer.name, `Nachweis hinzugefügt: ${name}`); ihSchreiben(d);
    protokoll({ aktion: "STÖRUNG NACHWEIS", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: st.nummer, datei: name } });
    res.json(ihAntwort(req, d));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/ih/stoerungen/:id/anhang/:aid", (req, res) => {
  try {
    const d = ihLesen(), st = d.stoerungen.find(x => x.id === req.params.id), x = st?.anhaenge?.find(y => y.id === req.params.aid);
    if (!x) throw fehler400("Datei nicht gefunden.", 404);
    const datei = path.join(IH_DOKU, "stoerungen", st.id, x.datei); if (!fs.existsSync(datei)) throw fehler400("Datei nicht gefunden.", 404);
    const endung = path.extname(x.datei).toLowerCase();
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (ST_BILD[endung]) res.setHeader("Content-Type", ST_BILD[endung]);
    res.setHeader("Content-Disposition", `${ST_BILD[endung] ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(x.name)}`);
    res.sendFile(datei);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/ih/stoerungen/:id", ihRoute((req, d) => {
  ihRecht(req, "stoerungBewerten");
  const st = d.stoerungen.find(x => x.id === req.params.id); if (!st) throw fehler400("Störung nicht gefunden.", 404);
  if (st.status === "geschlossen" || st.status === "storniert") throw fehler400(`Die Störung ist ${st.status === "storniert" ? "storniert" : "geschlossen"}.`, 409);
  const b = req.body || {}, alt = st.status;
  for (const k of ["titel", "beschreibung", "sofortmassnahme", "ursache", "korrekturmassnahme", "fehlerbaugruppe"]) if (b[k] !== undefined) st[k] = ihText(b[k], 4000);
  if (b.nachweisLink !== undefined) st.nachweisLink = ihNachweisLink(b.nachweisLink);
  if (b.prioritaet !== undefined) st.prioritaet = ihWahl(b.prioritaet, IH.prioritaet, st.prioritaet);
  if (b.stoerungsart !== undefined) st.stoerungsart = ihWahl(b.stoerungsart, IH2.sart, st.stoerungsart);
  if (b.ursachenkategorie !== undefined) st.ursachenkategorie = ihWahl(b.ursachenkategorie, IH2.ursache, null);
  if (b.produktionsauswirkung !== undefined) { st.produktionsauswirkung = ihWahl(b.produktionsauswirkung, IH2.auswirkung, st.produktionsauswirkung); st.stillstand = st.produktionsauswirkung === "vollstillstand"; }
  for (const k of ["reaktionsbeginn", "reparaturbeginn", "wiederinbetriebnahme", "ausfallBeginn"]) if (b[k] !== undefined) st[k] = ihZeit(b[k]);
  if (b.status !== undefined) { if (!["neu", "bewertet", "in_bearbeitung", "behoben"].includes(b.status)) throw fehler400("Ungültiger Status (Schließen über die eigene Schaltfläche)."); st.status = b.status; }
  if (ihZuordnungGeaendert(b)) Object.assign(st, ihZuordnung(b, d, st));
  if (st.status === "bewertet" && !st.reaktionsbeginn) st.reaktionsbeginn = new Date().toISOString();
  if (st.status === "behoben" && !st.wiederinbetriebnahme && st.produktionsauswirkung !== "keine") st.wiederinbetriebnahme = new Date().toISOString();
  ihAnlageStatusNachStoerung(d, st);
  ihVerlauf(st, req.benutzer.name, b.status && b.status !== alt ? `Status: ${alt} → ${b.status}` : "aktualisiert");
}));
app.post("/api/ih/stoerungen/:id/auftrag", ihRoute((req, d) => {
  ihRecht(req, "stoerungBewerten");
  const st = d.stoerungen.find(x => x.id === req.params.id); if (!st) throw fehler400("Störung nicht gefunden.", 404);
  if (st.auftrag && d.auftraege.some(a => a.id === st.auftrag)) throw fehler400("Für diese Störung gibt es bereits einen Auftrag.", 409);
  const b = req.body || {}, anl = d.anlagen.find(a => a.id === st.anlage), faelligAm = ihDatum(b.faelligAm) || tagISO();
  const a = { id: crypto.randomUUID(), nummer: ihNr(d, st.demo), titel: `${anl?.name}: ${st.titel}`, anlage: st.anlage, plan: null, stoerung: st.id, art: "stoerungsbeseitigung", ...(st.demo ? { demo: true } : {}),
    prioritaet: ihWahl(b.prioritaet, IH.prioritaet, st.prioritaet), status: "offen", faelligAm, sollFaelligkeit: faelligAm, verantwortlich: ihPerson(b.verantwortlich || anl?.verantwortlich),
    bearbeiter: ihPerson(b.bearbeiter), beschreibung: `${st.beschreibung}${st.sofortmassnahme ? `\nSofortmaßnahme: ${st.sofortmassnahme}` : ""}`, erinnerungen: {}, eskalation: 0, erstellt: new Date().toISOString(), erstelltVon: req.benutzer.login, historie: [] };
  Object.assign(a, { bearbeitung: st.bearbeitung ?? null, firma: st.firma ?? null, firmaFrei: st.firmaFrei || "" });
  if (!a.verantwortlich) throw fehler400("Bitte einen Verantwortlichen für den Auftrag wählen.");
  ihVerlauf(a, req.benutzer.name, `aus Störung ${st.nummer} erzeugt`); d.auftraege.push(a);
  st.auftrag = a.id; st.status = "auftrag_erstellt"; st.reaktionsbeginn = st.reaktionsbeginn || new Date().toISOString();
  ihVerlauf(st, req.benutzer.name, `Auftrag ${a.nummer} erstellt`);
  protokoll({ aktion: "STÖRUNG → AUFTRAG", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { stoerung: st.nummer, auftrag: a.nummer } });
  return { neu: a.id };
}));
app.post("/api/ih/stoerungen/:id/stornieren", ihRoute((req, d) => {
  ihRecht(req, "stornieren");
  const st = d.stoerungen.find(x => x.id === req.params.id); if (!st) throw fehler400("Störung nicht gefunden.", 404);
  if (st.status === "storniert") throw fehler400("Die Störung ist bereits storniert.", 409);
  const grund = ihText(req.body?.grund, 500); if (!grund) throw fehler400("Bitte den Grund für die Stornierung angeben.");
  const alt = st.status, au = st.auftrag && d.auftraege.find(a => a.id === st.auftrag);
  let auftragInfo = null;
  if (au && ["entwurf", "offen", "eingeplant"].includes(au.status)) {                // ordre pas encore commencé : annulé avec le même motif
    Object.assign(au, { status: "storniert", stornoGrund: `Störung ${st.nummer} storniert: ${grund}`, storniertVon: req.benutzer.login, storniertAm: new Date().toISOString() });
    ihVerlauf(au, req.benutzer.name, `storniert mit der Störung ${st.nummer}`); auftragInfo = `Auftrag ${au.nummer} ebenfalls storniert`;
  } else if (au && IH_OFFEN.includes(au.status)) auftragInfo = `Auftrag ${au.nummer} ist bereits in Arbeit und bleibt bestehen`;
  Object.assign(st, { status: "storniert", stornoGrund: grund, storniertVon: req.benutzer.login, storniertAm: new Date().toISOString(), statusVorStorno: alt });
  ihAnlageStatusNachStoerung(d, st);
  ihVerlauf(st, req.benutzer.name, `storniert: ${grund}${auftragInfo ? ` (${auftragInfo})` : ""}`);
  protokoll({ aktion: "STÖRUNG STORNIERT", wer: req.benutzer.login, tabelle: "instandhaltung.json", alt: { status: alt }, neu: { nummer: st.nummer, grund, auftrag: auftragInfo } });
  return { hinweis: auftragInfo };
}));
app.delete("/api/ih/stoerungen/:id", ihRoute((req, d) => {
  nurAdmin(req);
  const st = d.stoerungen.find(x => x.id === req.params.id); if (!st) throw fehler400("Störung nicht gefunden.", 404);
  if (st.status !== "storniert") throw fehler400("Nur stornierte Störungen können gelöscht werden. Bitte zuerst stornieren.", 409);
  const au = st.auftrag && d.auftraege.find(a => a.id === st.auftrag);
  if (au && au.status !== "storniert") throw fehler400(`Der Auftrag ${au.nummer} zu dieser Störung ist nicht storniert. Bitte zuerst den Auftrag stornieren.`, 409);
  if (au && d.bewegungen.some(b => b.auftrag === au.id)) throw fehler400(`Auf den Auftrag ${au.nummer} wurde Material gebucht; die Störung bleibt als Nachweis erhalten.`, 409);
  d.stoerungen = d.stoerungen.filter(x => x.id !== st.id);
  if (au) d.auftraege = d.auftraege.filter(a => a.id !== au.id);
  try { fs.rmSync(path.join(IH_DOKU, "stoerungen", st.id), { recursive: true, force: true }); } catch { /* pas de photos */ }
  protokoll({ aktion: "STÖRUNG GELÖSCHT", wer: req.benutzer.login, tabelle: "instandhaltung.json",
    alt: { nummer: st.nummer, titel: st.titel, anlage: d.anlagen.find(a => a.id === st.anlage)?.name, gemeldet: st.gemeldetAm, gemeldetVon: st.gemeldetVon, stornoGrund: st.stornoGrund, auftrag: au?.nummer || null, fotos: (st.anhaenge || []).length } });
}));
app.post("/api/ih/stoerungen/:id/schliessen", ihRoute((req, d) => {
  ihRecht(req, "stoerungBewerten");
  const st = d.stoerungen.find(x => x.id === req.params.id); if (!st) throw fehler400("Störung nicht gefunden.", 404);
  const b = req.body || {}, fehlt = [];
  const ursache = ihText(b.ursache ?? st.ursache, 2000), kat = ihWahl(b.ursachenkategorie ?? st.ursachenkategorie, IH2.ursache, null), korrektur = ihText(b.korrekturmassnahme ?? st.korrekturmassnahme, 2000);
  const wieder = ihZeit(b.wiederinbetriebnahme ?? st.wiederinbetriebnahme);
  if (!ursache) fehlt.push("Ursache"); if (!kat) fehlt.push("Ursachenkategorie"); if (!korrektur) fehlt.push("Korrekturmaßnahme");
  if (st.produktionsauswirkung !== "keine" && !wieder) fehlt.push("Wiederinbetriebnahme");
  const offenerAuftrag = st.auftrag && d.auftraege.find(a => a.id === st.auftrag && IH_OFFEN.includes(a.status));
  if (offenerAuftrag) fehlt.push(`Abschluss des Auftrags ${offenerAuftrag.nummer}`);
  if (fehlt.length) throw fehler400(`Zum Schließen fehlt: ${fehlt.join(", ")}.`);
  Object.assign(st, { ursache, ursachenkategorie: kat, korrekturmassnahme: korrektur, wiederinbetriebnahme: wieder, status: "geschlossen", geschlossenAm: new Date().toISOString(), geschlossenVon: req.benutzer.login });
  ihAnlageStatusNachStoerung(d, st); ihVerlauf(st, req.benutzer.name, "geschlossen");
  protokoll({ aktion: "STÖRUNG GESCHLOSSEN", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: st.nummer, ursache: kat } });
}));
app.post("/api/ih/ablesungen", ihRoute((req, d) => {                     // relever un compteur : production, atelier, direction
  ihRecht(req, "ablesung");
  const x = ihAblesung(d, req.body || {}, req.benutzer.name), neu = ihSerienErzeugen(d);
  protokoll({ aktion: "BETRIEBSSTUNDEN", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { anlage: d.anlagen.find(a => a.id === x.anlage)?.name, stand: x.stand, wechsel: x.wechsel } });
  return { erzeugt: neu.map(a => a.nummer) };
}));
app.put("/api/ih/anlagen/:id/stunden-auto", ihRoute((req, d) => {
  ihRecht(req, "stammdaten");
  const a = d.anlagen.find(x => x.id === req.params.id); if (!a) throw fehler400("Anlage nicht gefunden.", 404);
  const b = req.body || {};
  if (!b.aktiv) { delete a.stundenAuto; return; }
  if (!/^\d{4}-\d{2}$/.test(b.ab || "")) throw fehler400("Bitte den Startmonat (JJJJ-MM) angeben.");
  const paletten = b.quelle === "paletten";
  if (paletten && !PALETTEN_MASCHINEN[Number(b.maschine)]) throw fehler400("Bitte die Maschine im Palettenprotokoll wählen.");
  a.stundenAuto = { quelle: paletten ? "paletten" : "ME", ...(paletten ? { maschine: Number(b.maschine) } : {}), ab: b.ab, basis: ihZahl(b.basis) || 0 }; a.betriebsstunden = true;
  protokoll({ aktion: "BETRIEBSSTUNDEN AUTOMATISCH", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { anlage: a.name, ...a.stundenAuto } });
  // premier calcul tout de suite (sinon au prochain passage automatique) ; les ordres par heures sont créés ensuite
  setImmediate(async () => { try { const d2 = ihLesen(); if (await ihStundenAuto(d2)) { ihSerienErzeugen(d2); ihSchreiben(d2); } } catch (err) { console.warn("[Instandhaltung] Laufstunden:", err.message); } });
}));
app.post("/api/ih/teile", ihRoute((req, d) => {
  ihRecht(req, "teileStamm");
  const t = { id: crypto.randomUUID(), ...teilPruefen(req.body || {}, {}, d), bestand: 0, erstellt: new Date().toISOString() };
  d.teile.push(t); const anf = ihZahl(req.body?.anfangsbestand);
  if (anf) ihBuchen(d, { teil: t.id, art: "korrektur_plus", menge: anf, beleg: "Anfangsbestand" }, req.benutzer.name);
  protokoll({ aktion: "ERSATZTEIL NEU", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { artikelnummer: t.artikelnummer, bezeichnung: t.bezeichnung } });
  return { neu: t.id };
}));
app.put("/api/ih/teile/:id", ihRoute((req, d) => {
  ihRecht(req, "teileStamm");
  const t = d.teile.find(x => x.id === req.params.id); if (!t) throw fehler400("Ersatzteil nicht gefunden.", 404);
  Object.assign(t, teilPruefen(req.body || {}, t, d), { geaendert: new Date().toISOString() });
  protokoll({ aktion: "ERSATZTEIL ÄNDERN", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { artikelnummer: t.artikelnummer } });
}));
app.post("/api/ih/bewegungen", ihRoute((req, d) => {
  ihRecht(req, "buchen");
  const x = ihBuchen(d, req.body || {}, req.benutzer.name), t = d.teile.find(y => y.id === x.teil);
  protokoll({ aktion: "LAGERBEWEGUNG", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { nummer: x.nummer, teil: t.artikelnummer, art: x.art, menge: x.menge, bestand: t.bestand } });
}));
app.get("/api/ih/auswertung", (req, res) => { try { res.json(ihAuswertung(ihLesen(), parseInt(req.query.jahr, 10) || new Date().getFullYear())); } catch (err) { res.status(500).json({ fehler: err.message }); } });

// ===== Import des listes SharePoint (export CSV) ==============================================
// colonnes reconnues par leur nom (allemand, comme dans le concept du client) ; valeurs « Auswahl » converties ; personnes reconnues par e-mail ou nom
const imNorm = (t) => String(t ?? "").toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/[^a-z0-9]/g, "");
const imSpalte = (z, ...namen) => { for (const n of namen) { const k = Object.keys(z).find(x => imNorm(x) === imNorm(n)); if (k !== undefined && String(z[k] ?? "").trim() !== "") return String(z[k]).trim(); } return null; };
function imDatum(v) {
  if (!v) return null; v = String(v).trim();
  let m = v.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ ,]+(\d{1,2}):(\d{2}))?/); if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}${m[4] ? `T${m[4].padStart(2, "0")}:${m[5]}` : ""}`;
  m = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/); if (m) return `${m[1]}-${m[2]}-${m[3]}${m[4] ? `T${m[4]}:${m[5]}` : ""}`;
  m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,]+(\d{1,2}):(\d{2}))?/); if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}${m[4] ? `T${m[4].padStart(2, "0")}:${m[5]}` : ""}`;
  return null;
}
const imZahl = (v) => { if (v == null || v === "") return null; const n = Number(String(v).replace(/[€\s]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".")); return Number.isFinite(n) ? n : null; };
const imJa = (v) => /^(ja|yes|true|1|wahr)$/i.test(String(v ?? "").trim());
const imWahl = (v, tabelle) => { if (!v) return null; const n = imNorm(v); for (const [muster, wert] of tabelle) if (n.startsWith(imNorm(muster)) || n === imNorm(muster)) return wert; return null; };
function ihImport(d, art, zeilen, wer) {
  const personen = benutzerLesen(), warn = [], fehler = [];
  let neu = 0, geaendert = 0;
  const person = (v, nr, feld) => { if (!v) return null; const n = String(v).split(/[;,]/)[0].trim().toLowerCase();
    const b = personen.find(x => (x.email || "").toLowerCase() === n || x.name.toLowerCase() === n || x.login === n); if (!b) warn.push(`Zeile ${nr}: Person „${v}“ (${feld}) ist kein Benutzer der Software – bitte zuordnen.`); return b?.login || null; };
  const anlage = (v, nr) => { if (!v) return null; const n = imNorm(v); const a = d.anlagen.find(x => imNorm(x.assetId) === n || imNorm(x.name) === n) || d.anlagen.find(x => n.includes(imNorm(x.assetId)) && x.assetId);
    if (!a) fehler.push(`Zeile ${nr}: Anlage „${v}“ nicht gefunden (zuerst die Anlagenliste importieren).`); return a?.id || null; };
  const zaehler = (prefix, nummer) => { const m = String(nummer || "").match(new RegExp(`^${prefix}-(\\d{4})-(\\d+)$`)); if (m) { const k = `${prefix}-${m[1]}`; d.nummern[k] = Math.max(d.nummern[k] || 0, Number(m[2])); } };
  zeilen.slice(0, 5000).forEach((z, i) => {
    const nr = i + 2;
    try {
      if (art === "anlagen") {
        const name = imSpalte(z, "Anlagenname", "Titel", "Name"); if (!name) throw new Error("Anlagenname fehlt");
        const assetId = (imSpalte(z, "Asset-ID", "AssetID") || "").toUpperCase();
        let a = d.anlagen.find(x => (assetId && x.assetId === assetId) || (!assetId && x.name === name)) || d.anlagen.find(x => !x.assetId && x.name.toLowerCase() === name.toLowerCase());
        const werte = { name, assetId: assetId || a?.assetId || "",
          gruppe: imWahl(imSpalte(z, "Anlagengruppe", "Anlagengruppen"), [["stationaer", "stationaer"], ["mobil", "mobil"], ["fahrzeug", "fahrzeug"], ["gebaeude", "gebaeude"], ["sicherheit", "sicherheit"]]) || a?.gruppe || "sonstiges",
          bereich: imSpalte(z, "Bereich/Standort", "Bereich", "Standort") || a?.bereich || "", hersteller: imSpalte(z, "Hersteller") || a?.hersteller || "", modell: imSpalte(z, "Typ/Modell", "Typ", "Modell") || a?.modell || "",
          seriennummer: imSpalte(z, "Seriennummer") || a?.seriennummer || "", baujahr: imZahl(imSpalte(z, "Baujahr")) ?? a?.baujahr ?? null, inbetriebnahme: imDatum(imSpalte(z, "Inbetriebnahmedatum", "Inbetriebnahme"))?.slice(0, 10) || a?.inbetriebnahme || null,
          kritikalitaet: (imSpalte(z, "Kritikalität") || a?.kritikalitaet || "B").trim().charAt(0).toUpperCase(), kritBegruendung: imSpalte(z, "Kritikalitätsbegründung") || a?.kritBegruendung || "",
          status: imWahl(imSpalte(z, "Status"), [["in betrieb", "in_betrieb"], ["eingeschr", "eingeschraenkt"], ["ausser", "ausser_betrieb"], ["ausgemustert", "ausgemustert"]]) || a?.status || "in_betrieb",
          verantwortlich: person(imSpalte(z, "Verantwortlicher", "Verantwortlich"), nr, "Verantwortlicher") || a?.verantwortlich || null, stellvertretung: person(imSpalte(z, "Stellvertretung"), nr, "Stellvertretung") || a?.stellvertretung || null,
          kostenstelle: imSpalte(z, "Kostenstelle") || a?.kostenstelle || "", betriebsstunden: imSpalte(z, "Betriebsstunden relevant") != null ? imJa(imSpalte(z, "Betriebsstunden relevant")) : !!a?.betriebsstunden,
          garantieende: imDatum(imSpalte(z, "Garantieende"))?.slice(0, 10) || a?.garantieende || null, servicepartner: imSpalte(z, "Servicepartner") || a?.servicepartner || "", bemerkung: imSpalte(z, "Bemerkung") || a?.bemerkung || "" };
        if (!["A", "B", "C"].includes(werte.kritikalitaet)) werte.kritikalitaet = "B";
        if (assetId && d.anlagen.some(x => x !== a && x.assetId === assetId)) throw new Error(`Asset-ID ${assetId} doppelt`);
        const stand = imZahl(imSpalte(z, "Aktueller Zählerstand"));
        if (a) { Object.assign(a, werte); geaendert++; } else { a = { id: crypto.randomUUID(), ...werte, zaehlerstand: null, zaehlerDatum: null, werkId: null, erstellt: new Date().toISOString(), importiert: "SharePoint" }; d.anlagen.push(a); neu++; }
        if (stand != null && (a.zaehlerstand == null || stand > a.zaehlerstand)) { a.zaehlerstand = stand; a.zaehlerDatum = imDatum(imSpalte(z, "Zählerstand abgelesen am"))?.slice(0, 10) || tagISO(); }
      } else if (art === "plaene") {
        const titel = imSpalte(z, "Wartungsplan-Bezeichnung", "Titel"); if (!titel) throw new Error("Bezeichnung fehlt");
        const anl = anlage(imSpalte(z, "Anlage", "Asset-ID"), nr); if (!anl) return;
        const planId = (imSpalte(z, "Wartungsplan-ID") || "").toUpperCase(), einheitRoh = imSpalte(z, "Intervalleinheit");
        const ausloeser = imWahl(imSpalte(z, "Auslösertyp"), [["kalender", "kalender"], ["betriebsstunden", "betriebsstunden"], ["einmalig", "einmalig"], ["ereignis", "einmalig"]]) || (/betriebsstunden/i.test(einheitRoh || "") ? "betriebsstunden" : "kalender");
        const verantwortlich = person(imSpalte(z, "Verantwortlicher"), nr, "Verantwortlicher");
        const werte = { titel, planId, anlage: anl, ausloeser, wartungsart: imWahl(imSpalte(z, "Wartungsart"), [...IH.wartungsart.map(x => [x, x]), ["prue", "pruefung"], ["sicherheit", "sicherheitskontrolle"]]) || "wartung",
          intervall: imZahl(imSpalte(z, "Intervallwert", "Intervall")), einheit: imWahl(einheitRoh, [["tag", "tag"], ["woche", "woche"], ["monat", "monat"], ["jahr", "jahr"]]) || "monat",
          terminlogik: /starr/i.test(imSpalte(z, "Terminlogik") || "") ? "starr" : "dynamisch", naechsteFaelligkeit: imDatum(imSpalte(z, "Nächste Fälligkeit"))?.slice(0, 10) || null,
          naechsterZaehlerstand: imZahl(imSpalte(z, "Nächster Zählerstand")), vorlaufTage: imZahl(imSpalte(z, "Vorlauf Tage")) ?? 14, vorlaufStunden: imZahl(imSpalte(z, "Vorlauf Betriebsstunden")),
          verantwortlich, beschreibung: imSpalte(z, "Arbeitsbeschreibung") || titel, sicherheit: imSpalte(z, "Sicherheits-/Freigabehinweis", "Sicherheitshinweis") || "",
          prioritaet: imWahl(imSpalte(z, "Priorität"), IH.prioritaet.map(x => [x, x])) || "normal", dauerStunden: imZahl(imSpalte(z, "Geschätzte Dauer Stunden")),
          letzteDurchfuehrung: imDatum(imSpalte(z, "Letzte Durchführung"))?.slice(0, 10) || null, version: imZahl(imSpalte(z, "Planversion")) || 1 };
        werte.aktiv = imJa(imSpalte(z, "Aktiv")) && !!verantwortlich && (ausloeser === "betriebsstunden" ? werte.naechsterZaehlerstand != null : !!werte.naechsteFaelligkeit);
        if (imJa(imSpalte(z, "Aktiv")) && !werte.aktiv) warn.push(`Zeile ${nr}: Plan „${titel}“ inaktiv übernommen (Verantwortlicher oder Fälligkeit fehlt) – bitte prüfen und aktivieren.`);
        const p = d.plaene.find(x => (planId && x.planId === planId) || (!planId && x.titel === titel && x.anlage === anl));
        if (p) { Object.assign(p, werte); geaendert++; } else { d.plaene.push({ id: crypto.randomUUID(), ...werte, erstellt: new Date().toISOString(), importiert: "SharePoint" }); neu++; }
      } else if (art === "auftraege") {
        const nummer = imSpalte(z, "Auftragsnummer"), titel = imSpalte(z, "Auftragstitel", "Titel"); if (!titel) throw new Error("Titel fehlt");
        const anl = anlage(imSpalte(z, "Anlage"), nr); if (!anl) return;
        const planRef = imSpalte(z, "Wartungsplan"), plan = planRef ? d.plaene.find(x => imNorm(x.planId) === imNorm(planRef) || imNorm(x.titel) === imNorm(planRef)) : null;
        const status = imWahl(imSpalte(z, "Status"), [["entwurf", "entwurf"], ["offen", "offen"], ["eingeplant", "eingeplant"], ["in bearbeitung", "in_bearbeitung"], ["wartet auf material", "wartet_material"], ["wartet auf fremd", "wartet_fremdfirma"], ["erledigt", "erledigt"], ["abgenommen", "abgenommen"], ["storniert", "storniert"]]) || "offen";
        const bb = imSpalte(z, "Betriebsbereitschaft Bewertung", "Anlage betriebsbereit");
        const werte = { titel, anlage: anl, plan: plan?.id || null, art: imWahl(imSpalte(z, "Auftragsart"), [["serien", "serienwartung"], ["einzel", "einzelwartung"], ["reparatur", "reparatur"], ["pruefung", "pruefung"], ["stoerung", "stoerungsbeseitigung"]]) || (plan ? "serienwartung" : "einzelwartung"),
          prioritaet: imWahl(imSpalte(z, "Priorität"), IH.prioritaet.map(x => [x, x])) || "normal", status, faelligAm: imDatum(imSpalte(z, "Fällig am"))?.slice(0, 10) || null,
          sollFaelligkeit: imDatum(imSpalte(z, "Soll-Fälligkeit"))?.slice(0, 10) || imDatum(imSpalte(z, "Fällig am"))?.slice(0, 10) || null, geplantAm: imDatum(imSpalte(z, "Geplant am"))?.slice(0, 10) || null,
          verantwortlich: person(imSpalte(z, "Verantwortlicher"), nr, "Verantwortlicher"), bearbeiter: person(imSpalte(z, "Bearbeiter"), nr, "Bearbeiter"), beschreibung: imSpalte(z, "Arbeitsbeschreibung") || titel,
          beginn: imDatum(imSpalte(z, "Beginn"))?.slice(0, 10) || null, ende: imDatum(imSpalte(z, "Ende"))?.slice(0, 10) || null,
          ergebnis: imWahl(imSpalte(z, "Ergebnis"), [["ohne befund", "ohne_befund"], ["mangel behoben", "mangel_behoben"], ["folgemass", "folgemassnahme"], ["nicht durch", "nicht_durchgefuehrt"]]),
          befund: imSpalte(z, "Befund / ausgeführte Arbeiten", "Befund") || "", betriebsbereit: bb == null ? null : /nicht/i.test(bb) || /^nein$/i.test(bb) ? "nicht_bereit" : "bereit",
          zaehlerstand: imZahl(imSpalte(z, "Zählerstand bei Durchführung")), arbeitszeit: imZahl(imSpalte(z, "Arbeitszeit Stunden")), materialkosten: imZahl(imSpalte(z, "Materialkosten")), fremdkosten: imZahl(imSpalte(z, "Fremdleistungskosten")),
          serienschluessel: imSpalte(z, "Serienschlüssel"), planFortgeschrieben: ["erledigt", "abgenommen"].includes(status) ? "SharePoint" : undefined };
        let a = nummer && d.auftraege.find(x => x.nummer === nummer);
        if (a) { Object.assign(a, werte); geaendert++; } else { a = { id: crypto.randomUUID(), nummer: nummer || ihNummer(d), ...werte, erinnerungen: {}, eskalation: 0, erstellt: new Date().toISOString(), erstelltVon: wer, importiert: "SharePoint", historie: [] }; ihVerlauf(a, wer, "aus SharePoint importiert"); d.auftraege.push(a); neu++; }
        zaehler("WA", a.nummer);
      } else if (art === "stoerungen") {
        const nummer = imSpalte(z, "Störungsnummer"), titel = imSpalte(z, "Störungstitel", "Titel"); if (!titel) throw new Error("Titel fehlt");
        const anl = anlage(imSpalte(z, "Anlage"), nr); if (!anl) return;
        const auswirkung = imWahl(imSpalte(z, "Produktionsauswirkung"), [["keine", "keine"], ["einschr", "einschraenkung"], ["teil", "teilstillstand"], ["voll", "vollstillstand"]]) || (imJa(imSpalte(z, "Anlagenstillstand")) ? "vollstillstand" : "keine");
        const auftragNr = imSpalte(z, "Wartungsauftrag"), auftrag = auftragNr ? d.auftraege.find(x => x.nummer === auftragNr) : null;
        const werte = { titel, anlage: anl, gemeldetAm: imDatum(imSpalte(z, "Gemeldet am")) || new Date().toISOString(), gemeldetVon: imSpalte(z, "Gemeldet von") || "", prioritaet: imWahl(imSpalte(z, "Priorität"), IH.prioritaet.map(x => [x, x])) || "normal",
          stillstand: auswirkung === "vollstillstand", produktionsauswirkung: auswirkung, stoerungsart: imWahl(imSpalte(z, "Störungsart"), IH2.sart.map(x => [x, x])) || "sonstiges",
          beschreibung: imSpalte(z, "Beschreibung / Symptom", "Beschreibung") || titel, sofortmassnahme: imSpalte(z, "Sofortmaßnahme") || "",
          status: imWahl(imSpalte(z, "Status"), [["neu", "neu"], ["bewertet", "bewertet"], ["auftrag", "auftrag_erstellt"], ["in bearbeitung", "in_bearbeitung"], ["behoben", "behoben"], ["geschlossen", "geschlossen"]]) || "neu",
          auftrag: auftrag?.id || null, ursache: imSpalte(z, "Ursache") || "", korrekturmassnahme: imSpalte(z, "Korrekturmaßnahme") || "",
          ursachenkategorie: imWahl(imSpalte(z, "Ursachenkategorie"), [["verschleiss", "verschleiss"], ["bedienung", "bedienung"], ["material", "material"], ["konstruktion", "konstruktion"], ["wartung", "wartung"], ["fremd", "fremdeinwirkung"], ["unbekannt", "unbekannt"]]),
          ausfallBeginn: imDatum(imSpalte(z, "Ausfallbeginn")), wiederinbetriebnahme: imDatum(imSpalte(z, "Wiederinbetriebnahme", "Ausfallende")), reaktionsbeginn: imDatum(imSpalte(z, "Reaktionsbeginn")),
          reparaturbeginn: imDatum(imSpalte(z, "Reparaturbeginn")), wiederholstoerung: imJa(imSpalte(z, "Wiederholstörung")) };
        if (auftrag) auftrag.stoerung = auftrag.stoerung || "__";
        let st = nummer && d.stoerungen.find(x => x.nummer === nummer);
        if (st) { Object.assign(st, werte); geaendert++; } else { st = { id: crypto.randomUUID(), nummer: nummer || ihNummer(d, undefined, "STO"), ...werte, historie: [], importiert: "SharePoint" }; ihVerlauf(st, wer, "aus SharePoint importiert"); d.stoerungen.push(st); neu++; }
        if (auftrag) auftrag.stoerung = st.id;
        zaehler("STO", st.nummer);
      } else if (art === "ablesungen") {
        const anl = anlage(imSpalte(z, "Anlage"), nr); if (!anl) return;
        const stand = imZahl(imSpalte(z, "Zählerstand")), zeit = imDatum(imSpalte(z, "Ablesedatum"));
        if (stand == null || !zeit) throw new Error("Zählerstand oder Ablesedatum fehlt");
        const zeitIso = new Date(zeit.length > 10 ? zeit : `${zeit}T12:00`).toISOString();
        if (d.ablesungen.some(x => x.anlage === anl && x.zeit === zeitIso && x.stand === stand)) return;
        const a = d.anlagen.find(x => x.id === anl); a.betriebsstunden = true;
        d.ablesungen.push({ id: crypto.randomUUID(), anlage: anl, zeit: zeitIso, stand, wer: imSpalte(z, "Erfasst von") || "Import", quelle: "manuell", plausibel: imSpalte(z, "Plausibel") == null ? true : imJa(imSpalte(z, "Plausibel")), bemerkung: imSpalte(z, "Bemerkung") || "", importiert: "SharePoint" });
        const letzte = d.ablesungen.filter(x => x.anlage === anl && x.plausibel).sort((x, y) => y.zeit.localeCompare(x.zeit))[0];
        a.zaehlerstand = letzte.stand; a.zaehlerDatum = letzte.zeit.slice(0, 10); neu++;
      } else if (art === "teile") {
        const artikelnummer = imSpalte(z, "Artikelnummer"), bezeichnung = imSpalte(z, "Ersatzteilbezeichnung", "Titel", "Bezeichnung");
        if (!artikelnummer || !bezeichnung) throw new Error("Artikelnummer oder Bezeichnung fehlt");
        const werte = { artikelnummer, bezeichnung, hersteller: imSpalte(z, "Hersteller") || "", lagerort: imSpalte(z, "Lagerort") || "",
          einheit: imWahl(imSpalte(z, "Einheit"), [["stueck", "stueck"], ["liter", "liter"], ["kilo", "kilogramm"], ["satz", "satz"], ["meter", "meter"]]) || "stueck",
          mindestbestand: imZahl(imSpalte(z, "Mindestbestand")) ?? 0, bestand: imZahl(imSpalte(z, "Aktueller Bestand")) ?? 0, bestellmenge: imZahl(imSpalte(z, "Bestellmenge")), lieferant: imSpalte(z, "Lieferant") || "",
          lieferzeitTage: imZahl(imSpalte(z, "Lieferzeit Tage")), preis: imZahl(imSpalte(z, "Preis je Einheit")), aktiv: imSpalte(z, "Aktiv") == null ? true : imJa(imSpalte(z, "Aktiv")), anlagen: [] };
        const t = d.teile.find(x => x.artikelnummer.toLowerCase() === artikelnummer.toLowerCase());
        if (t) { Object.assign(t, werte); geaendert++; } else { d.teile.push({ id: crypto.randomUUID(), ...werte, erstellt: new Date().toISOString(), importiert: "SharePoint" }); neu++; }
      } else throw new Error("Unbekannte Liste");
    } catch (err) { fehler.push(`Zeile ${nr}: ${err.message}`); }
  });
  return { neu, geaendert, fehler: fehler.slice(0, 100), warnungen: [...new Set(warn)].slice(0, 100), zeilen: zeilen.length };
}
app.post("/api/ih/import", (req, res) => {
  try {
    nurAdmin(req);
    const art = String(req.body?.art || ""), zeilen = Array.isArray(req.body?.zeilen) ? req.body.zeilen : [];
    if (!zeilen.length) throw fehler400("Die Datei enthält keine Zeilen.");
    const d = ihLesen(), probe = JSON.parse(JSON.stringify(d)), ergebnis = ihImport(probe, art, zeilen, req.benutzer.name);
    if (req.body?.uebernehmen) {
      if (ergebnis.fehler.length && !req.body?.trotzFehlern) throw fehler400(`Import abgebrochen: ${ergebnis.fehler.length} fehlerhafte Zeilen.`);
      sichern("vorimport"); ihSchreiben(probe);
      protokoll({ aktion: "IMPORT SHAREPOINT", wer: req.benutzer.login, tabelle: "instandhaltung.json", neu: { liste: art, neu: ergebnis.neu, geaendert: ergebnis.geaendert, fehler: ergebnis.fehler.length } });
    }
    res.json({ ...ergebnis, uebernommen: !!req.body?.uebernehmen });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

app.put("/api/ih/rollen", (req, res) => {
  try {
    nurAdmin(req);
    const liste = benutzerLesen(), b = liste.find(x => x.login === req.body?.login);
    if (!b) throw fehler400("Benutzer nicht gefunden.", 404);
    const rolle = req.body?.rolle || null;
    if (rolle && !IH_ROLLEN[rolle]) throw fehler400("Unbekannte Rolle.");
    const alt = b.ihRolle || null; b.ihRolle = rolle; benutzerSchreiben(liste);
    protokoll({ aktion: "INSTANDHALTUNGSROLLE", wer: req.benutzer.login, tabelle: "benutzer.json", schluessel: { login: b.login }, alt: { ihRolle: alt }, neu: { ihRolle: rolle } });
    res.json({ login: b.login, ihRolle: rolle });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// ===== Production × Énergie × Instandhaltung : disponibilité, perte de production, EnPI et arrêts =====
// installation de production (P1, P2, UB, ME) ← installations du cadastre reliées par le Werksplan (élément avec seu)
const IH_SEU = [{ key: "P1", name: "Presse I", v: "P1_Verbrauch", m: "P1_Verarbeitung", w: "P1_Wert" }, { key: "P2", name: "Presse II", v: "P2_Verbrauch", m: "P2_Verarbeitung", w: "P2_Wert" },
  { key: "UB", name: "UBC-Aufbereitung", v: "UB_Verbrauch", m: "UB_Verarbeitung", w: "UB_Wert" }, { key: "ME", name: "ME", v: "ME_Verbrauch", m: null, h: "ME_Stunden", w: "ME_Wert" }];
function ihProduktionsEinstellungen() {
  const c = einstellungenLesen().instandhaltung || {}, bz = c.betriebszeit || {};
  return { betriebszeit: Object.fromEntries(IH_SEU.map(a => [a.key, { schichten: Number(bz[a.key]?.schichten) || 2, tage: Number(bz[a.key]?.tage) || 5, stundenJeSchicht: Number(bz[a.key]?.stundenJeSchicht) || 8 }])),
    wertJeTonne: c.wertJeTonne != null && c.wertJeTonne !== "" ? Number(c.wertJeTonne) : null };
}
// heures de fonctionnement prévues dans un intervalle (jours ouvrés selon 5/6/7 jours par semaine)
function sollStunden(von, bis, bz) {
  let h = 0; const d = new Date(von); d.setHours(0, 0, 0, 0);
  while (d < bis) { const wt = d.getDay(), arbeit = bz.tage >= 7 || (bz.tage === 6 ? wt !== 0 : wt !== 0 && wt !== 6);
    if (arbeit) { const tagEnde = new Date(d); tagEnde.setDate(tagEnde.getDate() + 1); const anteil = Math.max(0, Math.min(tagEnde, bis) - Math.max(d, von)) / 86400000; h += anteil * bz.schichten * bz.stundenJeSchicht; }
    d.setDate(d.getDate() + 1); }
  return h;
}
async function ihProduktion(jahr) {
  const d = ihLesen(), cfg = ihProduktionsEinstellungen(), werk = anlagenLesen(), jetzt = new Date();
  let rows = [], dbFehler = null;
  try { rows = (await energie(jahr)).aktuell || []; } catch (err) { dbFehler = err.message; }
  const ergebnis = IH_SEU.map(a => {
    const werkIds = werk.filter(w => w.seu === a.key).map(w => w.id);
    const assets = d.anlagen.filter(x => !x.test && (werkIds.includes(x.werkId) || new RegExp(`^${a.name}$`, "i").test(x.name)));
    const ids = new Set(assets.map(x => x.id)), bz = cfg.betriebszeit[a.key];
    const st = d.stoerungen.filter(x => ids.has(x.anlage) && !x.test && x.status !== "storniert" && x.produktionsauswirkung !== "keine");
    const monate = Array.from({ length: 12 }, (_, i) => {
      const von = new Date(jahr, i, 1), bisVoll = new Date(jahr, i + 1, 1), bis = bisVoll > jetzt ? jetzt : bisVoll;
      if (von > jetzt) return { monat: i + 1, zukunft: true };
      const r = rows.find(x => Number(x.Monat) === i + 1) || {};
      // seules les heures d'arrêt pendant le temps de fonctionnement prévu comptent (un arrêt le week-end ne coûte pas de production)
      const ueberlappung = (x) => { const a0 = new Date(Math.max(new Date(x.ausfallBeginn || x.gemeldetAm), von)), a1 = new Date(Math.min(x.wiederinbetriebnahme ? new Date(x.wiederinbetriebnahme) : jetzt, bis));
        return a1 > a0 ? sollStunden(a0, a1, bz) : 0; };
      const stillH = st.filter(x => x.produktionsauswirkung === "vollstillstand").reduce((s2, x) => s2 + ueberlappung(x), 0);
      const teilH = st.filter(x => ["teilstillstand", "einschraenkung"].includes(x.produktionsauswirkung)).reduce((s2, x) => s2 + ueberlappung(x), 0);
      const sollH = sollStunden(von, bis, bz), verbrauch = Number(r[a.v]) || 0, menge = a.m ? Number(r[a.m]) || 0 : null, enpi = Number(r[a.w]) || null;
      const laufH = Math.max(0, sollH - stillH);
      const ihKosten = d.auftraege.filter(x => ids.has(x.anlage) && !x.test && ["erledigt", "abgenommen"].includes(x.status) && String(x.ende || "").startsWith(`${jahr}-${String(i + 1).padStart(2, "0")}`))
        .reduce((s2, x) => s2 + (x.materialkosten || 0) + (x.fremdkosten || 0) + teileKosten(d, x.id), 0);
      return { monat: i + 1, verbrauch, menge, enpi, stillH: Math.round(stillH * 10) / 10, teilH: Math.round(teilH * 10) / 10, sollH: Math.round(sollH), laufH,
        verfuegbarkeit: sollH > 0 ? Math.max(0, Math.min(1, 1 - stillH / sollH)) : null, leistung: menge && laufH > 0 ? menge / laufH : null, ihKosten, stoerungen: st.filter(x => ueberlappung(x) > 0).length };
    });
    // perte de production : heures d'arrêt × rendement moyen de l'année (t/h), plus robuste qu'un seul mois
    const mitDaten = monate.filter(m => m.leistung), leistung = mitDaten.length ? mitDaten.reduce((s2, m) => s2 + m.menge, 0) / mitDaten.reduce((s2, m) => s2 + m.laufH, 0) : null;
    for (const m of monate) if (!m.zukunft) { m.ausfallT = leistung && a.m ? Math.round(m.stillH * leistung * 10) / 10 : null; m.ausfallEuro = m.ausfallT != null && cfg.wertJeTonne ? Math.round(m.ausfallT * cfg.wertJeTonne) : null; delete m.laufH; }
    const v = monate.filter(m => !m.zukunft), sum = (k) => v.reduce((s2, m) => s2 + (m[k] || 0), 0);
    const sollSumme = sum("sollH"), stillSumme = sum("stillH"), mengeSumme = a.m ? sum("menge") : null;
    return { key: a.key, name: a.name, anlagen: assets.map(x => ({ id: x.id, name: x.name, assetId: x.assetId })), betriebszeit: bz, leistungTproH: leistung ? Math.round(leistung * 100) / 100 : null, monate,
      summe: { verbrauch: sum("verbrauch"), menge: mengeSumme, betriebsstunden: a.h ? rows.reduce((s2, r) => s2 + (Number(r[a.h]) || 0), 0) : null, enpi: mengeSumme ? sum("verbrauch") / mengeSumme : null, stillH: Math.round(stillSumme * 10) / 10, teilH: Math.round(sum("teilH") * 10) / 10,
        verfuegbarkeit: sollSumme ? 1 - stillSumme / sollSumme : null, ausfallT: a.m && leistung ? Math.round(stillSumme * leistung * 10) / 10 : null,
        ausfallEuro: a.m && leistung && cfg.wertJeTonne ? Math.round(stillSumme * leistung * cfg.wertJeTonne) : null, ihKosten: sum("ihKosten"), ihKostenJeT: mengeSumme ? sum("ihKosten") / mengeSumme : null, stoerungen: st.filter(x => String(x.gemeldetAm).startsWith(String(jahr))).length } };
  });
  return { jahr, anlagen: ergebnis, einstellungen: cfg, dbFehler };
}
app.get("/api/ih/produktion", async (req, res) => {
  try { res.json(await ihProduktion(parseInt(req.query.jahr, 10) || new Date().getFullYear())); } catch (err) { res.status(500).json({ fehler: err.message }); }
});
app.put("/api/ih/produktion-einstellungen", (req, res) => {
  try {
    nurAdmin(req);
    const b = req.body || {}, bz = {};
    for (const a of IH_SEU) { const x = b.betriebszeit?.[a.key] || {}; const schichten = Number(x.schichten), tage = Number(x.tage), std = Number(x.stundenJeSchicht || 8);
      if (![1, 2, 3].includes(schichten) || ![5, 6, 7].includes(tage) || !(std > 0 && std <= 12)) throw fehler400(`Betriebszeit ${a.name}: 1–3 Schichten, 5/6/7 Tage, bis 12 h je Schicht.`); bz[a.key] = { schichten, tage, stundenJeSchicht: std }; }
    const wert = b.wertJeTonne === "" || b.wertJeTonne == null ? null : Number(b.wertJeTonne);
    if (wert != null && !(wert >= 0)) throw fehler400("Bitte einen gültigen Wert je Tonne eingeben.");
    const alle = einstellungenLesen(); alle.instandhaltung = { ...(alle.instandhaltung || {}), betriebszeit: bz, wertJeTonne: wert }; einstellungenSchreiben(alle);
    protokoll({ aktion: "BETRIEBSZEITEN", wer: req.benutzer.login, tabelle: "einstellungen.json", neu: { betriebszeit: bz, wertJeTonne: wert } });
    res.json(ihProduktionsEinstellungen());
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

app.put("/api/ih/einstellungen", (req, res) => {
  try {
    nurAdmin(req);
    const t = (Array.isArray(req.body?.eskalationTage) ? req.body.eskalationTage : []).map(Number).filter(x => Number.isInteger(x) && x >= 1 && x <= 365).sort((a, b) => a - b).slice(0, 3);
    if (t.length !== 3 || new Set(t).size !== 3) throw fehler400("Bitte drei verschiedene Eskalationsstufen (Tage nach Fristende) angeben.");
    const logins = new Set(benutzerLesen().map(b => b.login)), liste = (x) => (Array.isArray(x) ? x : []).map(String).filter(l => logins.has(l));
    const an = req.body?.eskalationAn || {};
    const neu = { eskalationTage: t, eskalationAn: { 1: liste(an[1]), 2: liste(an[2]), 3: liste(an[3]) }, berichtAn: liste(req.body?.berichtAn) };
    const alle = einstellungenLesen(); alle.instandhaltung = { ...(alle.instandhaltung || {}), ...neu }; einstellungenSchreiben(alle);
    protokoll({ aktion: "INSTANDHALTUNG EINSTELLUNGEN", wer: req.benutzer.login, tabelle: "einstellungen.json", neu });
    res.json(neu);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// --- Plan d'actions ---
app.get("/api/massnahmen", route((req) => ({ liste: massnahmenLesen(), schutz: false, darf: darfSchreiben(req) })));
app.post("/api/massnahmen", (req, res) => {
  if (!darfPlanen(req, res)) return;
  try {
    const liste = massnahmenLesen();
    const jetzt = new Date().toISOString();
    const neu = { id: crypto.randomUUID(), ...massnahmePruefen(req.body), erstellt: jetzt, geaendert: jetzt };
    massnahmenSchreiben([...liste, neu]);
    protokoll({ aktion: "MASSNAHME NEU", wer: req.benutzer.login, tabelle: "massnahmen.json", neu });
    res.json(neu);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/massnahmen/:id", (req, res) => {
  if (!darfPlanen(req, res)) return;
  try {
    const liste = massnahmenLesen();
    const i = liste.findIndex(x => x.id === req.params.id);
    if (i < 0) return res.status(404).json({ fehler: "Maßnahme nicht gefunden." });
    const alt = liste[i];
    liste[i] = { ...alt, ...massnahmePruefen({ ...alt, ...req.body }), geaendert: new Date().toISOString() };
    massnahmenSchreiben(liste);
    protokoll({ aktion: "MASSNAHME ÄNDERN", wer: req.benutzer.login, tabelle: "massnahmen.json", alt, neu: liste[i] });
    res.json(liste[i]);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/massnahmen/:id", (req, res) => {
  if (!darfPlanen(req, res)) return;
  try {
    const liste = massnahmenLesen();
    const alt = liste.find(x => x.id === req.params.id);
    if (!alt) return res.status(404).json({ fehler: "Maßnahme nicht gefunden." });
    massnahmenSchreiben(liste.filter(x => x.id !== req.params.id));
    protokoll({ aktion: "MASSNAHME LÖSCHEN", wer: req.benutzer.login, tabelle: "massnahmen.json", alt });
    res.json({ geloescht: 1 });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/massnahmen/pruefen", (req, res) => { if (darfPlanen(req, res)) res.json({ ok: true }); });

// --- Commentaire mensuel (rédigé par Claude, relu et enregistré par une personne) ---
// Les chiffres sont calculés par l'interface et envoyés ici ; Claude ne fait que rédiger.
// Commentaires enregistrés dans kommentare.json : { "2026-10": { text, quelle, modell, wer, zeit } }
const KOMMENTAR_DATEI = path.join(DATEN, "kommentare.json");
function kommentareLesen() {
  try { return JSON.parse(fs.readFileSync(KOMMENTAR_DATEI, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return {}; throw new Error(`kommentare.json ist beschädigt: ${err.message}`); }
}
function kommentareSchreiben(alle) {
  const tmp = KOMMENTAR_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(alle, null, 2), "utf8");
  fs.renameSync(tmp, KOMMENTAR_DATEI);
}
const KOMMENTAR_PROMPT = `Du bist Energie- und Produktionscontroller der Firma ${FIRMA} (${APP_UNTERTITEL}) und schreibst den Monatskommentar
für die Geschäftsführung. Du bekommst die Kennzahlen als JSON; sie sind bereits berechnet.

Regeln:
- Verwende NUR Zahlen aus den Daten. Erfinde keine Zahlen, Ursachen oder Ereignisse. Wo die Daten eine Ursache nicht zeigen, sag das.
- Deutsch, sachlich, klar; deutsches Zahlenformat (1.234.567 und 12,3 %). Einheiten sind nicht hinterlegt: keine Einheiten erfinden.
- Ein sinkender EnPI ist eine Verbesserung. Positive normalisierte Einsparung = weniger Verbrauch als erwartet.
- Keine Tabellen- oder Spaltennamen der Datenbank nennen.
- Länge 150 bis 250 Wörter. Keine Überschriften, keine Tabellen. **Fett** nur für 2 bis 4 Schlüsselzahlen.
- Aufbau: ein Absatz Produktion, ein Absatz Energie (EnPI, Einsparung, Prognose zum Jahresziel), ein Absatz Auffälligkeiten und Maßnahmen,
  dann die Zeile "Empfehlungen:" mit 1 bis 3 Punkten, jeweils mit "- " am Zeilenanfang.`;

app.get("/api/kommentare", route((req) => {
  const alle = kommentareLesen(), jahr = parseInt(req.query.jahr, 10);
  return Number.isInteger(jahr) ? Object.fromEntries(Object.entries(alle).filter(([k]) => k.startsWith(`${jahr}-`))) : alle;
}));
app.post("/api/kommentar/entwurf", async (req, res) => {
  if (!claude) return res.status(503).json({ fehler: "Der KI-Dienst ist nicht eingerichtet." });
  const { jahr, monat, daten } = req.body || {};
  const text = JSON.stringify(daten ?? null);
  if (!Number.isInteger(jahr) || !Number.isInteger(monat) || monat < 1 || monat > 12 || !daten) return res.status(400).json({ fehler: "Jahr, Monat und Daten fehlen." });
  if (text.length > 60000) return res.status(400).json({ fehler: "Zu viele Daten für einen Kommentar." });
  try {
    const a = await kiAufruf({
      model: MODELL, max_tokens: 1200, system: KOMMENTAR_PROMPT,
      messages: [{ role: "user", content: `Monatskommentar für ${MONATSNAMEN[monat - 1]} ${jahr}. Daten:\n${text}` }]
    });
    res.json({ text: a.content.filter(b => b.type === "text").map(b => b.text).join("\n").trim(), modell: MODELL });
  } catch (err) {
    console.error("[Kommentar]", err.message);
    const keinGuthaben = /credit balance/i.test(err.message);
    if (err.status === 401 || keinGuthaben) return res.status(503).json({ fehler: keinGuthaben
      ? "Der KI-Dienst ist derzeit nicht verfügbar."
      : "Der KI-Dienst ist derzeit nicht verfügbar." });
    res.status(502).json({ fehler: "Der KI-Dienst ist gerade nicht erreichbar. Bitte später erneut versuchen." });
  }
});
app.put("/api/kommentare/:schluessel", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(req.params.schluessel)) throw fehler400("Ungültiger Monat.");
    const text = String(req.body?.text ?? "").trim();
    if (!text) throw fehler400("Der Kommentar ist leer.");
    if (text.length > 8000) throw fehler400("Der Kommentar ist zu lang (max. 8.000 Zeichen).");
    const alle = kommentareLesen(), alt = alle[req.params.schluessel] ?? null;
    alle[req.params.schluessel] = { text, quelle: ["ki", "regel", "manuell"].includes(req.body?.quelle) ? req.body.quelle : "manuell",
      modell: req.body?.modell ?? null, wer: req.benutzer.name, login: req.benutzer.login, zeit: new Date().toISOString() };
    kommentareSchreiben(alle);
    protokoll({ aktion: alt ? "KOMMENTAR ÄNDERN" : "KOMMENTAR NEU", wer: req.benutzer.login, tabelle: "kommentare.json", schluessel: { monat: req.params.schluessel } });
    res.json(alle[req.params.schluessel]);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/kommentare/:schluessel", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const alle = kommentareLesen();
    if (!alle[req.params.schluessel]) throw fehler400("Kommentar nicht gefunden.", 404);
    delete alle[req.params.schluessel];
    kommentareSchreiben(alle);
    protokoll({ aktion: "KOMMENTAR LÖSCHEN", wer: req.benutzer.login, tabelle: "kommentare.json", schluessel: { monat: req.params.schluessel } });
    res.json({ geloescht: 1 });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// ---------------------------------------------------------------------
// Réglages énergie communs à tous (année de référence, objectif, CO₂, prix)
// Avant : dans chaque navigateur. Maintenant : einstellungen.json (aussi utilisé pour les e-mails).
// ---------------------------------------------------------------------
const EINSTELLUNGEN_DATEI = path.join(DATEN, "einstellungen.json");
function einstellungenLesen() {
  try { return JSON.parse(fs.readFileSync(EINSTELLUNGEN_DATEI, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return {}; throw new Error(`einstellungen.json ist beschädigt: ${err.message}`); }
}
function einstellungenSchreiben(e) {
  const tmp = EINSTELLUNGEN_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(e, null, 2), "utf8");
  fs.renameSync(tmp, EINSTELLUNGEN_DATEI);
}
app.get("/api/einstellungen", route(() => einstellungenLesen()));
// ⑩ facteurs d'émission (kg CO₂ par unité) par énergie, communs à tous les utilisateurs
app.put("/api/einstellungen/co2", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const roh = req.body?.faktoren || {}, faktoren = {};
    for (const [k, v] of Object.entries(roh).slice(0, 40)) {
      if (v == null || v === "") continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw fehler400(`Ungültiger CO₂-Faktor für ${k}.`);
      faktoren[String(k).slice(0, 60)] = n;
    }
    const alle = einstellungenLesen(), alt = alle.co2 ?? null;
    alle.co2 = { faktoren };
    einstellungenSchreiben(alle);
    protokoll({ aktion: "EINSTELLUNGEN CO2", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: alle.co2 });
    res.json(alle.co2);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// ⑧ correction météo : degrés-jours de chauffage (VDI 3807, 20/15) à partir d'une température extérieure trouvée dans la base
async function witterung(jahr) {
  const { reihen } = await lastQuellen();
  const kandidaten = reihen.filter(r => r.art === "messwert" && (r.einheit === "°C" || /temp/i.test(r.wert)));
  const r = kandidaten.find(x => /au(ss|ß)en|outdoor|aussen/i.test(x.wert)) || kandidaten.find(x => /au(ss|ß)en|outdoor|wetter|klima/i.test(`${x.tabelle} ${x.wert}`));
  if (!r) return { reihe: null };
  const heute = new Date().toLocaleDateString("sv-SE");
  const hgt = async (j) => {
    const bis = `${j}-12-31` < heute ? `${j}-12-31` : heute;
    if (bis < `${j}-01-01` || `${j}-12-31` < r.von.slice(0, 10)) return Array(12).fill(null);
    const d = await lastDaten(r.id, r.gruppenWerte?.[0] ?? null, `${j}-01-01`, bis);
    const tage = new Map();
    for (const x of d.punkte) if (x.p != null) { const k = x.t.slice(0, 10), t = tage.get(k) || [0, 0]; t[0] += x.p; t[1]++; tage.set(k, t); }
    const m = Array(12).fill(null), n = Array(12).fill(0);
    for (const [k, [s, c]] of tage) { const i = Number(k.slice(5, 7)) - 1, tm = s / c; n[i]++; m[i] = (m[i] || 0) + (tm < 15 ? 20 - tm : 0); }
    return m.map((v, i) => (n[i] >= 20 ? v : null));          // mois avec au moins 20 jours de mesure
  };
  const [aktuell, vorjahr] = await Promise.all([hgt(jahr), hgt(jahr - 1)]);
  return { reihe: lesbarServer(r.wert), aktuell, vorjahr };
}
const lesbarServer = (t) => String(t).replace(/_/g, " ").replace(/([a-zäöü])([A-ZÄÖÜ])/g, "$1 $2");
app.get("/api/witterung", route((req) => witterung(jahrAus(req))));

// ⑤ Spitzenlast-Überwachung : seuil (kW) et prix de la puissance par série de mesures, enregistrés pour tous
//   Toutes les 5 minutes : dernière valeur ≥ 90 % du seuil → pré-alerte, ≥ seuil → alerte (e-mail « kritisch », au plus 1 par heure et par série)
app.put("/api/einstellungen/spitzen/:id", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const id = String(req.params.id).replace(/[^a-f0-9]/gi, "").slice(0, 20);
    const zahlOderNull = (v) => (v == null || v === "" ? null : Number(v));
    const e = { grenze: zahlOderNull(req.body?.grenze), preis: zahlOderNull(req.body?.preis), gruppe: req.body?.gruppe == null ? null : String(req.body.gruppe).slice(0, 200), alarm: !!req.body?.alarm };
    if (e.grenze != null && (!Number.isFinite(e.grenze) || e.grenze <= 0)) throw fehler400("Bitte einen gültigen Grenzwert eingeben.");
    if (e.preis != null && (!Number.isFinite(e.preis) || e.preis < 0)) throw fehler400("Ungültiger Leistungspreis.");
    if (e.alarm && e.grenze == null) throw fehler400("Für die Warnung bitte einen Grenzwert eingeben.");
    const alle = einstellungenLesen();
    alle.spitzen = { ...(alle.spitzen || {}), [id]: e };
    einstellungenSchreiben(alle);
    protokoll({ aktion: "SPITZENLAST-GRENZE", wer: req.benutzer.login, tabelle: "einstellungen.json", neu: { id, ...e } });
    spitzenPruefen().catch(() => {});
    res.json(alle.spitzen);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

const spitzenStatus = new Map(), spitzenLetzteMail = new Map();
async function spitzenPruefen() {
  const cfg = einstellungenLesen().spitzen || {};
  const aktiv = Object.entries(cfg).filter(([, c]) => c.alarm && c.grenze);
  for (const id of [...spitzenStatus.keys()]) if (!aktiv.some(([x]) => x === id)) spitzenStatus.delete(id);
  if (!aktiv.length) return;
  const { reihen } = await lastQuellen();
  const heute = new Date(), tag = (d) => d.toLocaleDateString("sv-SE");
  for (const [id, c] of aktiv) {
    const r = reihen.find(x => x.id === id);
    if (!r) continue;
    try {
      const d = await lastDaten(id, c.gruppe, tag(new Date(heute - 86400000)), tag(heute));
      const letzter = [...d.punkte].reverse().find(x => x.p != null);
      if (!letzter) continue;
      const alterMin = (Date.now() - new Date(letzter.t.replace(" ", "T"))) / 60000;
      const einheit = r.art === "leistung" ? r.einheit : ({ kWh: "kW", MWh: "MW", Wh: "W" }[r.einheit] || r.einheit);
      const status = alterMin > 120 ? "veraltet" : letzter.p >= c.grenze ? "ueber" : letzter.p >= 0.9 * c.grenze ? "nahe" : "ok";
      const name = `${lesbarServer(r.wert)}${c.gruppe ? ` (${c.gruppe})` : ""}`;
      spitzenStatus.set(id, { id, name, status, wert: letzter.p, zeit: letzter.t, grenze: c.grenze, einheit });
      if ((status === "ueber" || status === "nahe") && mailer) {
        const schluessel = `${id}-${status}`, zuletzt = spitzenLetzteMail.get(schluessel) || 0;
        const an = abonnenten("kritisch");
        if (an.length && Date.now() - zuletzt > 60 * 60000) {
          spitzenLetzteMail.set(schluessel, Date.now());
          const titel = status === "ueber" ? `Grenzwert überschritten: ${name}` : `Vorwarnung Lastspitze: ${name}`;
          const html = mailRahmen(titel, `Messwert ${letzter.t.slice(8, 10)}.${letzter.t.slice(5, 7)}. ${letzter.t.slice(11)} Uhr`,
            `<p style="font-size:15px">Aktuelle Leistung <b>${zahlDE(letzter.p)} ${esc(einheit)}</b>, Grenzwert <b>${zahlDE(c.grenze)} ${esc(einheit)}</b> (${prozent(letzter.p / c.grenze)}).</p>
             <p>${status === "ueber" ? "Der Grenzwert ist überschritten: bitte nicht dringende Verbraucher sofort abschalten oder verschieben." : "Die Leistung liegt über 90 % des Grenzwerts: bitte zusätzliche Verbraucher jetzt nicht zuschalten."}</p>
             ${c.preis ? `<p style="color:#5F6B76;font-size:13px">Jedes ${esc(einheit)} über der bisherigen Jahresspitze kostet etwa ${zahlDE(c.preis)} € Leistungspreis pro Jahr.</p>` : ""}`,
            { text: "Lastgang öffnen", url: `${APP_URL}/#last` });
          await mailSenden(an, `${APP_NAME} – ${titel}`, html, textVersion(html), "kritisch").catch(() => {});
        }
      }
    } catch (err) { console.error("[Spitzenlast]", err.message); }
  }
}
app.get("/api/spitzen/status", route(() => [...spitzenStatus.values()]));
if (process.env.NODE_ENV !== "test") {
  setTimeout(() => spitzenPruefen().catch(() => {}), 90 * 1000);
  setInterval(() => spitzenPruefen().catch(() => {}), 5 * 60 * 1000);
}
app.put("/api/einstellungen/energie", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const z = (v, max) => { if (v == null || v === "") return null; const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > max) throw fehler400("Ungültiger Wert."); return n; };
    const neu = { basisJahr: req.body?.basisJahr ? parseInt(req.body.basisJahr, 10) : null, ziel: z(req.body?.ziel, 50), co2: z(req.body?.co2, 100), preis: z(req.body?.preis, 1000) };
    const alle = einstellungenLesen(), alt = alle.energie ?? null;
    alle.energie = neu;
    einstellungenSchreiben(alle);
    protokoll({ aktion: "EINSTELLUNGEN ENERGIE", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu });
    res.json(neu);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// ---------------------------------------------------------------------
// 5f. Energiekosten : calculés DIRECTEMENT à partir des tables de la base, sans aucun réglage
//   1. toutes les tables avec une colonne de temps (Jahr + Monat, ou une date) et des colonnes de consommation / coûts sont analysées
//   2. le porteur d'énergie (Strom, Erdgas, Gas, Wasser …) est reconnu dans le nom des colonnes ou de la table,
//      ou dans une colonne texte « Energieträger / Medium / Art » (regroupement par ses valeurs)
//   3. coûts = colonne(s) de coûts ; sinon consommation × colonne de prix ; Strom des SEU (SEUWerte) × prix des réglages énergie
//   4. si plusieurs tables donnent le même porteur, une seule est comptée (vrais coûts d'abord, puis le plus de mois)
//   Colonnes ignorées : CO₂, parts, quotas, facteurs, relevés de compteur, plan/budget/prévision.
//   Lecture seule ; tous les noms viennent d'INFORMATION_SCHEMA.
// ---------------------------------------------------------------------
const SEU_VERBRAUCH = ["P1_Verbrauch", "P2_Verbrauch", "UB_Verbrauch", "ME_Verbrauch"];
const K_KOSTEN = /kosten|betrag|euro|€|rechnung/i;
const K_PREIS = /preis|tarif|je_?kwh|pro_?kwh|eur_?kwh|ct_?kwh/i;
const K_AUSSCHLUSS = /co2|co₂|emission|anteil|prozent|quote|faktor|z(ae|ä)hlerstand|stand$|ziel|plan|budget|prognose/i;
const K_GRUPPE = /^((energie)?tr(ae|ä)ger|medium|medien|energieart|energiequelle|energietyp|sorte|art)$/i;
const K_TRAEGER = [["Erdgas", /erdgas/i], ["Fernwärme", /fernw(ae|ä)rme/i], ["Gas", /gas(?!se)/i], ["Strom", /strom|elektr|wirkarbeit/i],
  ["Wasser", /wasser/i], ["Diesel", /diesel/i], ["Heizöl", /heiz(oe|ö)l/i], ["Druckluft", /druckluft/i], ["Stickstoff", /stickstoff/i], ["Propan", /propan/i]];
const traegerAus = (t) => K_TRAEGER.find(([, re]) => re.test(String(t ?? "")))?.[0] ?? null;
const einheitAus = (t) => { t = String(t ?? ""); return /mwh/i.test(t) ? "MWh" : /kwh/i.test(t) ? "kWh" : /m3|m³|kubik|cbm/i.test(t) ? "m³" : /liter|_l$/i.test(t) ? "l" : ""; };
const gesamtOderAlle = (cols) => { const g = cols.find(c => /gesamt|summe|total/i.test(c)); return g ? [g] : cols; };

// analyse de la structure (gardée 5 minutes)
let kostenQuellenCache = null;
async function kostenQuellen() {
  if (kostenQuellenCache && Date.now() - kostenQuellenCache.t < 5 * 60000) return kostenQuellenCache.d;
  const r = await (await pool()).request().query(`
    SELECT c.TABLE_SCHEMA AS [schema], c.TABLE_NAME AS tabelle, c.COLUMN_NAME AS spalte, c.DATA_TYPE AS typ, t.TABLE_TYPE AS art
    FROM INFORMATION_SCHEMA.COLUMNS c
    JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
    ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`);
  const proTabelle = new Map();
  for (const z of r.recordset) {
    const key = `${z.schema}.${z.tabelle}`;
    if (!proTabelle.has(key)) proTabelle.set(key, { schema: z.schema, table: z.tabelle, tabelle: key, view: z.art === "VIEW", spalten: [] });
    proTabelle.get(key).spalten.push({ spalte: z.spalte, typ: z.typ });
  }
  const quellen = [], ignoriert = [];
  let seu = false;
  for (const t of proTabelle.values()) {
    if (/^seuwerte$/i.test(t.table)) { seu = true; continue; }
    if (VERBRAUCH_AUSSCHLUSS.test(t.table)) continue;
    const zeit = zeitSpalten(t.spalten), a = zeitAusdruck(zeit);
    const zeitNamen = new Set([zeit?.jahr, zeit?.monat, zeit?.datum].filter(Boolean));
    const zahlen = t.spalten.filter(s => ZAHL_TYPEN.includes(s.typ) && !zeitNamen.has(s.spalte) && !istKennung(s.spalte) && !K_AUSSCHLUSS.test(s.spalte)).map(s => s.spalte);
    const kosten = zahlen.filter(c => K_KOSTEN.test(c) && !K_PREIS.test(c));
    const preise = zahlen.filter(c => K_PREIS.test(c) && !K_KOSTEN.test(c));
    const verbr = zahlen.filter(c => !K_KOSTEN.test(c) && !K_PREIS.test(c) && istVerbrauchSpalte(c));
    if (!kosten.length && !verbr.length) continue;
    if (!a?.monat) { ignoriert.push({ tabelle: t.tabelle, grund: "keine Monats- oder Datumsspalte" }); continue; }
    const basis = { tabelle: t.tabelle, schema: t.schema, table: t.table, view: t.view, a };
    const gruppe = t.spalten.find(s => /char/i.test(s.typ) && K_GRUPPE.test(s.spalte));
    if (gruppe) {
      quellen.push({ ...basis, gruppe: gruppe.spalte, verbrauch: gesamtOderAlle(verbr), kosten: gesamtOderAlle(kosten), preis: kosten.length ? null : preise[0] ?? null });
      continue;
    }
    const namen = [...new Set([...verbr, ...kosten].map(traegerAus).filter(Boolean))];
    if (namen.length > 1) {
      for (const n of namen) {
        const v = verbr.filter(c => traegerAus(c) === n), k = kosten.filter(c => traegerAus(c) === n);
        quellen.push({ ...basis, name: n, verbrauch: gesamtOderAlle(v), kosten: gesamtOderAlle(k), preis: k.length ? null : preise.find(c => traegerAus(c) === n) ?? null });
      }
    } else {
      const name = namen[0] || traegerAus(t.table);
      if (name || /energie|verbrauch|medien|z(ae|ä)hler/i.test(t.table)) {
        quellen.push({ ...basis, name: name || t.table, verbrauch: gesamtOderAlle(verbr), kosten: gesamtOderAlle(kosten), preis: kosten.length ? null : preise[0] ?? null });
      } else {
        ignoriert.push({ tabelle: t.tabelle, grund: `kein Energieträger erkennbar (Spalten ${[...kosten, ...verbr].slice(0, 4).join(", ")})` });
      }
    }
  }
  const d = { quellen, ignoriert, seu };
  kostenQuellenCache = { t: Date.now(), d };
  return d;
}

// sommes par mois (année et année précédente) d'une source
async function quelleMonate(q, jahr) {
  const summe = (cols) => (cols.length ? cols.map(c => `ISNULL(SUM(CAST(${qi(c)} AS float)), 0)`).join(" + ") : "NULL");
  const anzahl = (cols) => (cols.length ? cols.map(c => `COUNT(${qi(c)})`).join(" + ") : "0");
  const zeile = (cols) => cols.map(c => `ISNULL(CAST(${qi(c)} AS float), 0)`).join(" + ");
  const mitPreis = !q.kosten.length && q.preis && q.verbrauch.length;
  const k = q.kosten.length ? summe(q.kosten) : mitPreis ? `ISNULL(SUM(CAST(${qi(q.preis)} AS float) * (${zeile(q.verbrauch)})), 0)` : "NULL";
  const nk = q.kosten.length ? anzahl(q.kosten) : mitPreis ? `COUNT(${qi(q.preis)})` : "0";
  const g = q.gruppe ? `LTRIM(RTRIM(CAST(${qi(q.gruppe)} AS nvarchar(100))))` : null;
  return nurLesen(async (tx) => {
    const req = new sql.Request(tx);
    req.input("j", sql.Int, jahr);
    return (await req.query(`SELECT ${q.a.jahr} AS j, ${q.a.monat} AS m${g ? `, ${g} AS g` : ""},
      ${summe(q.verbrauch)} AS v, ${anzahl(q.verbrauch)} AS nv, ${k} AS k, ${nk} AS nk
      FROM ${qi(q.schema)}.${qi(q.table)} WHERE ${q.a.jahr} IN (@j, @j - 1)${g ? ` AND ${qi(q.gruppe)} IS NOT NULL` : ""}
      GROUP BY ${q.a.jahr}, ${q.a.monat}${g ? `, ${g}` : ""}`)).recordset;
  });
}

async function kostenDaten(jahr) {
  const { quellen, ignoriert, seu } = await kostenQuellen();
  const energiePreis = einstellungenLesen().energie?.preis ?? null;
  const leer = () => Array.from({ length: 12 }, () => null);
  const kandidaten = [], probleme = [...ignoriert];
  const neu = (name, quelle, preisQuelle, einheit) => ({ name, quelle, preisQuelle, einheit, aktuell: leer(), vorjahr: leer() });
  const eintragen = (t, j, m, v, k) => {
    const z = j === jahr ? t.aktuell : j === jahr - 1 ? t.vorjahr : null;
    if (!z || !(m >= 1 && m <= 12)) return;
    const alt = z[m - 1] || { verbrauch: null, kosten: null };
    z[m - 1] = { verbrauch: v == null ? alt.verbrauch : (alt.verbrauch || 0) + v, kosten: k == null ? alt.kosten : (alt.kosten || 0) + k };
  };

  await Promise.all(quellen.map(async (q) => {
    try {
      const rows = await quelleMonate(q, jahr);
      const pq = q.kosten.length ? "spalte" : q.preis && q.verbrauch.length ? "preisspalte" : null;
      const info = { tabelle: q.tabelle, verbrauch: q.verbrauch, kosten: q.kosten, preis: q.preis, gruppe: q.gruppe ?? null, view: q.view };
      const einheit = einheitAus(q.verbrauch.join(" ")) || einheitAus(q.tabelle);
      const proName = new Map();
      for (const r of rows) {
        const name = q.gruppe ? (traegerAus(r.g) || String(r.g)) : q.name;
        if (!name) continue;
        if (!proName.has(name)) proName.set(name, neu(name, { ...info, wert: q.gruppe ? r.g : null }, pq, einheit || einheitAus(r.g)));
        eintragen(proName.get(name), Number(r.j), Number(r.m), Number(r.nv) ? Number(r.v) : null, Number(r.nk) ? Number(r.k) : null);
      }
      kandidaten.push(...proName.values());
    } catch (err) { probleme.push({ tabelle: q.tabelle, grund: err.message }); }
  }));

  // Strom des installations SEU (pas de colonne de coûts dans SEUWerte : prix des réglages énergie)
  if (seu) {
    try {
      const d = await energie(jahr);
      const t = neu("Strom", { tabelle: "dbo.SEUWerte", verbrauch: SEU_VERBRAUCH, kosten: [], preis: null, gruppe: null, seu: true }, energiePreis != null ? "einstellung" : null, "kWh");
      for (const r of [...d.aktuell, ...d.vorjahr]) {
        const v = SEU_VERBRAUCH.reduce((s, c) => s + (Number(r[c]) || 0), 0);
        eintragen(t, r.Jahr, r.Monat, v, energiePreis != null ? v * energiePreis : null);
      }
      t.preisVerwendet = energiePreis;
      kandidaten.push(t);
    } catch (err) { probleme.push({ tabelle: "dbo.SEUWerte", grund: err.message }); }
  }

  // un seul porteur par nom : vrais coûts > prix × consommation > prix des réglages, puis le plus de mois, puis table plutôt que vue
  const rang = { spalte: 3, preisspalte: 2, einstellung: 1 };
  const punkte = (t) => [rang[t.preisQuelle] || 0, t.aktuell.filter(x => x?.kosten != null).length, t.aktuell.filter(x => x?.verbrauch != null).length, t.quelle.view ? 0 : 1];
  const besser = (a, b) => { const pa = punkte(a), pb = punkte(b); for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i]; return false; };
  const gewaehlt = new Map(), doppelt = [];
  for (const t of kandidaten) {
    const key = t.name.toLowerCase(), alt = gewaehlt.get(key);
    if (!alt) gewaehlt.set(key, t);
    else if (besser(t, alt)) { doppelt.push(alt); gewaehlt.set(key, t); }
    else doppelt.push(t);
  }
  const summeKosten = (t) => t.aktuell.reduce((s, x) => s + (x?.kosten || 0), 0);
  const traeger = [...gewaehlt.values()].filter(t => t.aktuell.some(Boolean) || t.vorjahr.some(Boolean))
    .sort((a, b) => summeKosten(b) - summeKosten(a) || a.name.localeCompare(b.name, "de"))
    .map((t, i) => ({ ...t, id: `t${i}` }));

  // production (€ par tonne) ; unité de ProduktionMonat estimée : grande moyenne mensuelle → kg
  const p = await produktion(jahr).catch(() => ({ aktuell: [], vorjahr: [] }));
  const proMonat = (rows) => Array.from({ length: 12 }, (_, i) => rows.find(r => r.Monat === i + 1)?.gesamt ?? null);
  const werte = [...p.aktuell, ...p.vorjahr].map(r => Number(r.gesamt)).filter(x => x > 0);
  const mengeEinheit = werte.length && werte.reduce((s, x) => s + x, 0) / werte.length < 200000 ? "t" : "kg";

  return { jahr, mengeEinheit, energiePreis, traeger,
           doppelt: doppelt.map(t => ({ name: t.name, quelle: t.quelle })), ignoriert: probleme,
           produktion: { aktuell: proMonat(p.aktuell), vorjahr: proMonat(p.vorjahr) } };
}

app.get("/api/kosten", route((req) => kostenDaten(jahrAus(req))));

// ---------------------------------------------------------------------
// 5g. Lastgang-Analyse : recherche AUTOMATIQUE de séries de mesures (15 min, 1 h …) dans toute la base
//   1. tables avec une colonne date-heure (datetime, datetime2 …) et des colonnes numériques
//   2. trame mesurée sur les 400 dernières valeurs (médiane des écarts) : retenue si ≤ 1 heure
//   3. type de chaque colonne d'après son nom : puissance (kW), énergie par intervalle (kWh), relevé de compteur (cumulé), autre mesure (V, A, °C …)
//   4. colonne de regroupement éventuelle (compteur, point de mesure, appareil …) : choix dans l'interface
//   Résultat gardé 30 minutes ; lecture seule ; noms issus d'INFORMATION_SCHEMA, valeurs en paramètres.
// ---------------------------------------------------------------------
const ZEIT_TYPEN_FEIN = ["datetime", "datetime2", "smalldatetime", "datetimeoffset"];
const R_ZEITNAME = /zeit|time|datum|date|stamp|^ts$|_ts$/i;
const R_ZAEHLERSTAND = /z(ae|ä)hlerstand|z(ae|ä)hlwerk|counter|stand$/i;
const R_ARBEIT = /kwh|mwh|wh$|arbeit|verbrauch|energie|m3|m³/i;
// quantités de production (poids, pièces, palettes) : jamais une mesure d'énergie, pas une série de Lastgang
const R_PRODUKTIONSMENGE = /menge|gewicht|tonnen|tonne$|(^|_)kg(_|$)|stueck|stück|palette|bruttogewicht|nettogewicht|tara/i;
const R_LEISTUNG = /leistung|power|(^|_)p(_|$)|kw$|_kw|kw_|watt/i;
const R_GRUPPE_LAST = /z(ae|ä)hler|messstelle|messpunkt|ger(ae|ä)t|device|meter|kanal|channel|anlage|signal|datenpunkt|bezeichnung|name/i;
const R_KEIN_MESSWERT = /jahr|monat|woche|stunde$|minute|quartal|status|flag|qualit|(^|_)id$|nr$|nummer|index|anzahl|count|^tag$/i;

function messArt(spalte) {
  if (R_ZAEHLERSTAND.test(spalte)) return { art: "zaehler", einheit: /mwh/i.test(spalte) ? "MWh" : /m3|m³/i.test(spalte) ? "m³" : "kWh" };
  if (R_ARBEIT.test(spalte)) return { art: "arbeit", einheit: /mwh/i.test(spalte) ? "MWh" : /m3|m³/i.test(spalte) ? "m³" : /(^|_)wh/i.test(spalte) ? "Wh" : "kWh" };
  if (R_LEISTUNG.test(spalte)) return { art: "leistung", einheit: /mw/i.test(spalte) ? "MW" : /watt/i.test(spalte) && !/kw/i.test(spalte) ? "W" : "kW" };
  const e = /spannung|volt/i.test(spalte) ? "V" : /strom|ampere/i.test(spalte) ? "A" : /frequenz|hz/i.test(spalte) ? "Hz" : /temp/i.test(spalte) ? "°C" : /druck|bar/i.test(spalte) ? "bar" : "";
  return { art: "messwert", einheit: e };
}
const dauerText = (sek) => (sek < 120 ? `${Math.round(sek)} s` : sek < 7200 ? `${Math.round(sek / 60)} min` : sek < 172800 ? `${Math.round(sek / 3600)} h` : `${Math.round(sek / 86400)} Tage`);

let lastQuellenCache = null, lastSuche = null;
async function lastQuellen(neu = false) {
  if (!neu && lastQuellenCache && Date.now() - lastQuellenCache.t < 30 * 60000) return lastQuellenCache.d;
  if (lastSuche) return lastSuche;
  lastSuche = (async () => {
    const p = await pool();
    const spaltenR = await p.request().query(`
      SELECT c.TABLE_SCHEMA AS [schema], c.TABLE_NAME AS tabelle, c.COLUMN_NAME AS spalte, c.DATA_TYPE AS typ
      FROM INFORMATION_SCHEMA.COLUMNS c
      JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
      ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`);
    const zeilenR = await p.request().query(`
      SELECT SCHEMA_NAME(o.schema_id) AS s, o.name AS t, SUM(pt.rows) AS n
      FROM sys.objects o JOIN sys.partitions pt ON pt.object_id = o.object_id AND pt.index_id IN (0, 1)
      WHERE o.type = 'U' GROUP BY o.schema_id, o.name`);
    const anzahlVon = new Map(zeilenR.recordset.map(z => [`${z.s}.${z.t}`, Number(z.n)]));
    const proTabelle = new Map();
    for (const z of spaltenR.recordset) {
      const key = `${z.schema}.${z.tabelle}`;
      if (!proTabelle.has(key)) proTabelle.set(key, { schema: z.schema, table: z.tabelle, tabelle: key, spalten: [] });
      proTabelle.get(key).spalten.push({ spalte: z.spalte, typ: z.typ });
    }
    const reihen = [], geprueft = [];
    for (const t of proTabelle.values()) {
      const zeitSp = t.spalten.filter(s => ZEIT_TYPEN_FEIN.includes(s.typ));
      if (!zeitSp.length) continue;
      const zeit = zeitSp.find(s => R_ZEITNAME.test(s.spalte)) || zeitSp[0];
      const n = anzahlVon.get(t.tabelle);
      if (n != null && n < 96) { geprueft.push({ tabelle: t.tabelle, grund: `nur ${n} Zeilen` }); continue; }
      const werte = t.spalten.filter(s => ZAHL_TYPEN.includes(s.typ) && !istKennung(s.spalte) && !R_KEIN_MESSWERT.test(s.spalte) && !R_PRODUKTIONSMENGE.test(s.spalte));
      if (!werte.length) { geprueft.push({ tabelle: t.tabelle, grund: "keine Messwert-Spalten" }); continue; }
      const gruppe = t.spalten.find(s => /char/i.test(s.typ) && R_GRUPPE_LAST.test(s.spalte))
        || t.spalten.find(s => ["int", "bigint", "smallint"].includes(s.typ) && istKennung(s.spalte) && R_GRUPPE_LAST.test(s.spalte));
      try {
        const ziel = `${qi(t.schema)}.${qi(t.table)}`, z = qi(zeit.spalte);
        const info = await nurLesen(async (tx) => {
          let gWerte = [];
          if (gruppe) {
            const g = qi(gruppe.spalte);
            gWerte = (await new sql.Request(tx).query(`SELECT TOP (200) LTRIM(RTRIM(CAST(x.g AS nvarchar(200)))) AS g, COUNT_BIG(*) AS n
              FROM (SELECT TOP (20000) ${g} AS g FROM ${ziel} WHERE ${z} IS NOT NULL ORDER BY ${z} DESC) x
              WHERE x.g IS NOT NULL GROUP BY LTRIM(RTRIM(CAST(x.g AS nvarchar(200)))) ORDER BY n DESC`)).recordset.map(r => r.g);
          }
          const req = new sql.Request(tx);
          let w = `${z} IS NOT NULL`;
          if (gruppe && gWerte.length) { req.input("g", sql.NVarChar(200), gWerte[0]); w += ` AND LTRIM(RTRIM(CAST(${qi(gruppe.spalte)} AS nvarchar(200)))) = @g`; }
          const probe = (await req.query(`SELECT TOP (400) DATEDIFF(SECOND, '2000-01-01', ${z}) AS s FROM ${ziel} WHERE ${w} ORDER BY ${z} DESC`)).recordset.map(r => Number(r.s));
          const grenzen = (await new sql.Request(tx).query(`SELECT CONVERT(varchar(19), MIN(${z}), 120) AS von, CONVERT(varchar(19), MAX(${z}), 120) AS bis FROM ${ziel}`)).recordset[0];
          return { gWerte, probe, ...grenzen };
        });
        const abstaende = info.probe.slice(0, -1).map((s, i) => s - info.probe[i + 1]).filter(d => d > 0).sort((a, b) => a - b);
        if (abstaende.length < 10) { geprueft.push({ tabelle: t.tabelle, grund: "zu wenige Zeitpunkte" }); continue; }
        const raster = abstaende[Math.floor(abstaende.length / 2)];
        if (raster > 3600 * 1.05) { geprueft.push({ tabelle: t.tabelle, grund: `Zeitraster ${dauerText(raster)}: zu grob (höchstens 1 Stunde)` }); continue; }
        for (const s of werte) {
          reihen.push({ id: crypto.createHash("md5").update(`${t.tabelle}|${s.spalte}`).digest("hex").slice(0, 12),
            tabelle: t.tabelle, schema: t.schema, table: t.table, zeit: zeit.spalte, wert: s.spalte, ...messArt(s.spalte),
            gruppe: gruppe && info.gWerte.length ? gruppe.spalte : null, gruppenWerte: gruppe ? info.gWerte : [],
            aufloesung: raster, von: info.von, bis: info.bis, zeilen: n ?? null });
        }
        geprueft.push({ tabelle: t.tabelle, grund: `gefunden: Raster ${dauerText(raster)}, ${werte.length} Messwert-Spalten` });
      } catch (err) { geprueft.push({ tabelle: t.tabelle, grund: `nicht lesbar: ${err.message}` }); }
    }
    const rang = { arbeit: 0, leistung: 1, zaehler: 2, messwert: 3 };
    reihen.sort((a, b) => rang[a.art] - rang[b.art] || a.tabelle.localeCompare(b.tabelle) || a.wert.localeCompare(b.wert));
    const d = { zeit: new Date().toISOString(), reihen, geprueft };
    lastQuellenCache = { t: Date.now(), d };
    return d;
  })().finally(() => { lastSuche = null; });
  return lastSuche;
}

// valeurs d'une série pour une période : agrégées sur 15 min (≤ 62 jours) ou 1 heure
async function lastDaten(id, gruppeWert, von, bis) {
  const { reihen } = await lastQuellen();
  const r = reihen.find(x => x.id === id);
  if (!r) throw fehler400("Messreihe nicht gefunden. Bitte die Seite neu laden.", 404);
  const tag = /^\d{4}-\d{2}-\d{2}$/;
  if (!tag.test(von || "") || !tag.test(bis || "")) throw fehler400("Ungültiger Zeitraum.");
  const tage = Math.round((new Date(`${bis}T12:00:00`) - new Date(`${von}T12:00:00`)) / 86400000) + 1;
  if (tage < 1 || tage > 366) throw fehler400("Der Zeitraum muss zwischen 1 und 366 Tagen liegen.");
  const raster = r.aufloesung > 900 * 1.05 || tage > 62 ? 60 : 15;                 // minutes
  const z = qi(r.zeit), v = qi(r.wert);
  const bucket = `DATEADD(minute, (DATEDIFF(minute, '2000-01-01', ${z}) / ${raster}) * ${raster}, CAST('2000-01-01' AS datetime2))`;
  const agg = r.art === "arbeit" ? `SUM(CAST(${v} AS float))` : r.art === "zaehler" ? `MAX(CAST(${v} AS float))` : `AVG(CAST(${v} AS float))`;
  const zeilen = await nurLesen(async (tx) => {
    const req = new sql.Request(tx);
    req.input("von", sql.VarChar(10), von).input("bis", sql.VarChar(10), bis);
    let w = `${z} >= CAST(@von AS datetime2) AND ${z} < DATEADD(day, 1, CAST(@bis AS datetime2))`;
    if (r.gruppe && gruppeWert != null && gruppeWert !== "") {
      req.input("g", sql.NVarChar(200), String(gruppeWert));
      w += ` AND LTRIM(RTRIM(CAST(${qi(r.gruppe)} AS nvarchar(200)))) = @g`;
    }
    return (await req.query(`SELECT CONVERT(varchar(16), ${bucket}, 120) AS t, ${agg} AS w, MIN(CAST(${v} AS float)) AS mi, MAX(CAST(${v} AS float)) AS ma
      FROM ${qi(r.schema)}.${qi(r.table)} WHERE ${w} GROUP BY ${bucket} ORDER BY ${bucket}`)).recordset;
  });
  const h = raster / 60;
  let vorher = null;
  const punkte = zeilen.map(x => {
    const wert = x.w == null ? null : Number(x.w);
    let p = null, e = null;
    if (r.art === "arbeit") { e = wert; p = wert == null ? null : wert / h; }
    else if (r.art === "leistung") { p = wert; e = wert == null ? null : wert * h; }
    else if (r.art === "zaehler") { if (wert != null && vorher != null && wert >= vorher) { e = wert - vorher; p = e / h; } if (wert != null) vorher = wert; }
    else p = wert;
    return { t: x.t, p, e, mi: x.mi == null ? null : Number(x.mi), ma: x.ma == null ? null : Number(x.ma) };
  });
  const { gruppenWerte, ...reihe } = r;
  return { reihe, gruppe: gruppeWert ?? null, von, bis, raster, punkte };
}

const LAST_VORSCHLAG_AUS = /gel(ö|oe)scht|l(ö|oe)schen|(^|_)test|tmp|temp|backup|sicherung|_alt$|_old|kopie|copy/i;
app.get("/api/last/quellen", route(async (req) => {
  const roh = await lastQuellen(req.query.neu === "1"), aus = einstellungenLesen().lastAusgeblendet || { tabellen: [], reihen: [] };
  const versteckt = (x) => aus.tabellen.includes(x.tabelle) || aus.reihen.includes(x.id);
  if (req.query.alle === "1" && req.benutzer.rolle === "admin")
    return { ...roh, reihen: roh.reihen.map(x => ({ ...x, ausgeblendet: versteckt(x), vorschlag: LAST_VORSCHLAG_AUS.test(x.table || x.tabelle) })) };
  const d = { ...roh, reihen: roh.reihen.filter(x => !versteckt(x)), ausgeblendet: roh.reihen.filter(versteckt).length };
  return req.benutzer.rolle === "admin" ? d : { zeit: d.zeit, ausgeblendet: d.ausgeblendet, reihen: d.reihen.map(({ schema, table, tabelle, ...x }) => ({ ...x, tabelle: tabelle.replace(/^dbo\./, "") })) };
}));
app.get("/api/last/daten", route((req) => lastDaten(String(req.query.id || ""), req.query.gruppe, String(req.query.von || ""), String(req.query.bis || ""))));

// ---------------------------------------------------------------------
// Horaires réels de production : dbo.TagesberichtProduktion (une ligne par palette, JT_PALETTENLOG)
// ---------------------------------------------------------------------
const BETRIEB_CACHE = new Map();
const WT_NAMEN = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
// ID_MASCHINE de JT_PALETTENLOG (indiqué par MRS) ; MENGE en kg
const PALETTEN_MASCHINEN = { 1000: "Dosenpresse", 1001: "Presse I", 1002: "Presse II" };
const maschinenName = (id) => PALETTEN_MASCHINEN[id] || `Maschine ${id}`;
async function betriebszeiten(von, bis) {
  const schluessel = `${von}|${bis}`, c = BETRIEB_CACHE.get(schluessel);
  if (c && Date.now() - c.zeit < 600000) return c.wert;
  const r = await (await pool()).request().input("von", sql.VarChar(10), von).input("bis", sql.VarChar(10), bis).query(`
    SELECT CONVERT(varchar(10), TIMESTAMP_PALETTE_END, 23) AS Tag, DATEPART(hour, TIMESTAMP_PALETTE_END) AS Std, ID_MASCHINE AS Maschine,
           COUNT(*) AS Paletten, SUM(TRY_CONVERT(float, MENGE)) AS Menge
    FROM dbo.TagesberichtProduktion
    WHERE TIMESTAMP_PALETTE_END >= CONVERT(datetime2, @von) AND TIMESTAMP_PALETTE_END < DATEADD(day, 1, CONVERT(datetime2, @bis))
    GROUP BY CONVERT(varchar(10), TIMESTAMP_PALETTE_END, 23), DATEPART(hour, TIMESTAMP_PALETTE_END), ID_MASCHINE`);
  const wert = betriebAuswerten(r.recordset.map(x => ({ tag: x.Tag, std: x.Std, maschine: x.Maschine, paletten: x.Paletten, menge: x.Menge })), von, bis);
  BETRIEB_CACHE.set(schluessel, { zeit: Date.now(), wert });
  return wert;
}
// schéma habituel : une heure d'un jour de semaine est « en production » si des palettes y sont produites au moins un jour sur deux
function betriebAuswerten(stunden, von, bis, mitMaschinen = true) {
  const aktiv = new Set(stunden.map(x => `${x.tag} ${String(x.std).padStart(2, "0")}`));
  const tageJeWt = Array(7).fill(0);
  for (let d = new Date(`${von}T12:00:00`); d <= new Date(`${bis}T12:00:00`); d.setDate(d.getDate() + 1)) tageJeWt[d.getDay()]++;
  const zaehl = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const k of aktiv) { const wt = new Date(`${k.slice(0, 10)}T12:00:00`).getDay(); zaehl[wt][Number(k.slice(11, 13))]++; }
  const muster = [1, 2, 3, 4, 5, 6, 0].map(wt => {
    const stundenAn = zaehl[wt].map((n, h) => (tageJeWt[wt] && n / tageJeWt[wt] >= 0.5 ? h : null)).filter(h => h != null);
    const bereiche = []; for (const h of stundenAn) { const b = bereiche[bereiche.length - 1]; if (b && b[1] === h) b[1] = h + 1; else bereiche.push([h, h + 1]); }
    return { wt, name: WT_NAMEN[wt], tage: tageJeWt[wt], stunden: stundenAn, text: bereiche.length ? bereiche.map(([a, b]) => `${String(a).padStart(2, "0")}:00–${String(b).padStart(2, "0")}:00`).join(", ") : "keine Produktion" };
  });
  // résumé lisible : jours consécutifs avec le même horaire regroupés (« Mo–Fr 06:00–23:00 »)
  const zusammen = []; for (const m of muster) { const z = zusammen[zusammen.length - 1]; if (z && z.text === m.text) z.bis = m.name; else zusammen.push({ von: m.name, bis: m.name, text: m.text }); }
  const maschinen = [...new Set(stunden.map(x => x.maschine))].sort((a, b) => a - b);
  const zusammenfassung = zusammen.map(z => `${z.von === z.bis ? z.von : `${z.von}–${z.bis}`} ${z.text}`).join(" · ");
  const kg = stunden.reduce((x, y) => x + (y.menge || 0), 0);
  const ergebnis = { quelle: "Palettenprotokoll", von, bis, paletten: stunden.reduce((x, y) => x + (y.paletten || 0), 0), tonnen: kg / 1000, maschinen, aktiv: [...aktiv].sort(), muster, zusammenfassung };
  // horaire et palettes de chaque machine
  // détail heure par heure : [« AAAA-MM-JJ HH », machine, palettes, kg]
  if (mitMaschinen) ergebnis.zeilen = stunden.map(x => [`${x.tag} ${String(x.std).padStart(2, "0")}`, x.maschine, x.paletten || 0, Math.round(x.menge || 0)]);
  if (mitMaschinen) ergebnis.jeMaschine = maschinen.map(id => {
    const teil = betriebAuswerten(stunden.filter(x => x.maschine === id), von, bis, false);
    return { id, name: maschinenName(id), paletten: teil.paletten, tonnen: teil.tonnen, zusammenfassung: teil.zusammenfassung, stunden: teil.aktiv.length };
  });
  return ergebnis;
}
app.get("/api/produktion/betriebszeiten", route(async (req) => {
  const tag = /^\d{4}-\d{2}-\d{2}$/, von = String(req.query.von || ""), bis = String(req.query.bis || "");
  if (!tag.test(von) || !tag.test(bis) || bis < von) throw fehler400("Ungültiger Zeitraum.");
  if ((Date.parse(bis) - Date.parse(von)) / 86400000 > 400) throw fehler400("Höchstens ein Jahr auf einmal.");
  return betriebszeiten(von, bis);
}));
// ---------------------------------------------------------------------
// Stillstände : arrêts détectés automatiquement dans le protocole des palettes (dbo.TagesberichtProduktion)
// Un arrêt = une période sans palette en cours sur une machine, pendant ses heures habituelles de production
// (schéma jour de semaine × heure des 8 semaines précédentes, comme pour les horaires), au moins N minutes.
// Les causes saisies par les équipes sont dans daten/stillstaende.json.
// ---------------------------------------------------------------------
const STILL_DATEI = path.join(DATEN, "stillstaende.json");
const STILL_GRUENDE = ["ruesten", "material", "stoerung", "wartung", "personal", "logistik", "geplant", "sonstiges"];
const STILL_CACHE = new Map();
function stillLesen() {
  try { return JSON.parse(fs.readFileSync(STILL_DATEI, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return {}; throw new Error(`stillstaende.json ist beschädigt: ${err.message}`); }
}
function stillSchreiben(o) { const tmp = STILL_DATEI + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(o, null, 2), "utf8"); fs.renameSync(tmp, STILL_DATEI); }
// heure locale « AAAA-MM-JJ HH:MM:SS » ↔ minutes (calcul naïf, sans décalage d'heure d'été)
const minAus = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || "")); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) / 60000 : null; };
const zeitAus = (min) => new Date(Math.round(min) * 60000).toISOString().slice(0, 16).replace("T", " ");
const SCHICHT_GRENZEN = [6, 14, 22];
const schichtVonMin = (min) => {
  const d = new Date(min * 60000), h = d.getUTCHours(), tag = d.toISOString().slice(0, 10);
  if (h >= 6 && h < 14) return [tag, "frueh"]; if (h >= 14 && h < 22) return [tag, "spaet"]; if (h >= 22) return [tag, "nacht"];
  return [new Date(min * 60000 - 86400000).toISOString().slice(0, 10), "nacht"];
};
// paletten : [{ m, b, e }] (heures locales) ; von/bis : jours analysés ; minMin : durée minimale ; ende : fin des données
function stillstaendeAuswerten(paletten, von, bis, minMin, ende) {
  const start = minAus(`${von} 00:00`), stop = Math.min(minAus(`${bis} 00:00`) + 1440, ende ?? Infinity);
  const histVon = start - 56 * 1440;
  const maschinen = [...new Set(paletten.map(p => p.m))].sort((a, b) => a - b);
  const ergebnis = [], plaene = {}, muster = {}, mediane = {};
  for (const m of maschinen) {
    const eigene = paletten.filter(p => p.m === m).map(p => ({ b: minAus(p.b), e: minAus(p.e) })).filter(p => p.e != null);
    // durée habituelle d'une palette (début manquant ou incohérent → durée médiane)
    const dauern = eigene.filter(p => p.b != null && p.e >= p.b && p.e - p.b <= 360).map(p => p.e - p.b).sort((a, b) => a - b);
    const median = dauern.length ? dauern[Math.floor(dauern.length / 2)] : 30;
    const belegt = eigene.map(p => ({ b: p.b != null && p.e >= p.b && p.e - p.b <= 360 ? p.b : p.e - median, e: p.e })).sort((x, y) => x.b - y.b);
    // schéma habituel : heure (jour de semaine × heure) occupée au moins un jour sur deux dans l'historique
    const aktiv = new Set();
    // résolution : quart d'heure (la fin habituelle d'une équipe tombe rarement sur l'heure pile)
    for (const p of belegt) { if (p.e < histVon || p.b >= stop) continue; for (let q = Math.floor(p.b / 15); q <= Math.floor((p.e - 0.001) / 15); q++) aktiv.add(q); }
    const tage = Array(7).fill(0), zaehl = Array.from({ length: 7 }, () => Array(96).fill(0));
    for (let t = histVon; t < stop; t += 1440) tage[new Date(t * 60000).getUTCDay()]++;
    for (const q of aktiv) { const d = new Date(q * 900000); if (q * 15 >= histVon) zaehl[d.getUTCDay()][d.getUTCHours() * 4 + Math.floor(d.getUTCMinutes() / 15)]++; }
    const plan = zaehl.map((z, wt) => z.map(n => tage[wt] > 0 && n / tage[wt] >= 0.5));
    plaene[m] = plan.map(z => z.filter(Boolean).length / 4);                 // heures prévues par jour de semaine
    muster[m] = plan; mediane[m] = median;
    const geplant = (min) => { const d = new Date(min * 60000); return plan[d.getUTCDay()][d.getUTCHours() * 4 + Math.floor(d.getUTCMinutes() / 15)]; };
    // périodes libres (union des palettes) dans la plage analysée
    const frei = []; let cursor = start;
    for (const p of belegt) { if (p.e <= cursor) continue; if (p.b > cursor) frei.push([cursor, Math.min(p.b, stop)]); cursor = Math.max(cursor, p.e); if (cursor >= stop) break; }
    if (cursor < stop) frei.push([cursor, stop]);
    // découpe aux heures prévues et aux changements d'équipe
    for (const [a, z] of frei) {
      if (z - a < minMin) continue;
      let seg = null;
      const schliessen = (bis2) => { if (seg && bis2 - seg.a >= minMin) ergebnis.push({ m, a: seg.a, z: bis2, frei: [a, z] }); seg = null; };
      for (let t = a; t < z;) {
        const naechste = (Math.floor(t / 15) + 1) * 15, bisT = Math.min(z, naechste);
        if (geplant(t)) { if (!seg) seg = { a: t }; } else schliessen(t);
        if (bisT === naechste && bisT % 60 === 0 && SCHICHT_GRENZEN.includes(new Date(bisT * 60000).getUTCHours())) schliessen(bisT);
        t = bisT;
      }
      schliessen(z);
    }
  }
  const liste = ergebnis.map(x => {
    const [tag, schicht] = schichtVonMin(x.a), id = crypto.createHash("md5").update(`${x.m}|${zeitAus(x.a)}`).digest("hex").slice(0, 12);
    // l'arrêt commence avant / continue après la période prévue : équipe entière, début tardif, fin anticipée ou interruption
    const vorne = x.frei[0] < x.a, hinten = x.frei[1] > x.z;
    const art = vorne && hinten ? "ganz" : vorne ? "beginn" : hinten ? "ende" : "pause";
    return { id, maschine: x.m, name: maschinenName(x.m), von: zeitAus(x.a), bis: zeitAus(x.z), minuten: Math.round(x.z - x.a), tag, schicht, art, offen: x.z >= stop && stop < minAus(`${bis} 00:00`) + 1440 };
  }).filter(x => x.tag >= von && x.tag <= bis).sort((x, y) => x.von.localeCompare(y.von) || x.maschine - y.maschine);
  return { liste, plaene, muster, mediane };
}
async function stillstaende(von, bis) {
  const e = einstellungenLesen(), minMin = Math.min(240, Math.max(10, Number(e.stillstandMin) || 30));
  const schluessel = `${von}|${bis}|${minMin}`, c = STILL_CACHE.get(schluessel);
  let basis = c && Date.now() - c.zeit < 300000 ? c.wert : null;
  if (!basis) {
    const r = await (await pool()).request().input("von", sql.VarChar(10), von).input("bis", sql.VarChar(10), bis).query(`
      SELECT ID_MASCHINE AS m, CONVERT(varchar(19), TIMESTAMP_PALETTE_BEGIN, 120) AS b, CONVERT(varchar(19), TIMESTAMP_PALETTE_END, 120) AS e
      FROM dbo.TagesberichtProduktion
      WHERE TIMESTAMP_PALETTE_END >= DATEADD(day, -57, CONVERT(datetime2, @von)) AND TIMESTAMP_PALETTE_END < DATEADD(day, 2, CONVERT(datetime2, @bis))
      ORDER BY ID_MASCHINE, TIMESTAMP_PALETTE_END;
      SELECT CONVERT(varchar(19), MAX(TIMESTAMP_PALETTE_END), 120) AS ende FROM dbo.TagesberichtProduktion;`);
    const ende = r.recordsets[1]?.[0]?.ende || null;
    basis = { ...stillstaendeAuswerten(r.recordsets[0], von, bis, minMin, ende ? minAus(ende) : undefined), datenBis: ende };
    STILL_CACHE.set(schluessel, { zeit: Date.now(), wert: basis });
    if (STILL_CACHE.size > 50) STILL_CACHE.delete(STILL_CACHE.keys().next().value);
  }
  const gruende = stillLesen();
  const liste = basis.liste.map(x => ({ ...x, ...(gruende[x.id] ? { grund: gruende[x.id].grund, notiz: gruende[x.id].notiz || "", stoerung: gruende[x.id].stoerung || null, erfasstVon: gruende[x.id].wer, erfasstAm: gruende[x.id].zeit } : {}) }));
  const summe = (f) => liste.filter(f).reduce((s, x) => s + x.minuten, 0);
  return { quelle: "Palettenprotokoll", von, bis, minMinuten: minMin, datenBis: basis.datenBis, plaene: basis.plaene, liste,
    summe: { minuten: summe(() => true), ungeplant: summe(x => x.grund !== "geplant"), ohneGrund: liste.filter(x => !x.grund).length, anzahl: liste.length } };
}
app.get("/api/produktion/stillstaende", route(async (req) => {
  const tag = /^\d{4}-\d{2}-\d{2}$/, von = String(req.query.von || ""), bis = String(req.query.bis || "");
  if (!tag.test(von) || !tag.test(bis) || bis < von) throw fehler400("Ungültiger Zeitraum.");
  if ((Date.parse(bis) - Date.parse(von)) / 86400000 > 92) throw fehler400("Höchstens 93 Tage auf einmal.");
  return stillstaende(von, bis);
}));
// tendance hebdomadaire : arrêts non planifiés et disponibilité par semaine (lundi–dimanche), chaque semaine avec son propre modèle d'heures habituelles
async function stillstandTrend(wochen) {
  const n = Math.min(26, Math.max(4, Number(wochen) || 12));
  const heute = new Date(); heute.setUTCHours(12, 0, 0, 0);
  const montag = new Date(heute); montag.setUTCDate(montag.getUTCDate() - ((montag.getUTCDay() + 6) % 7));
  const iso = (d) => d.toISOString().slice(0, 10), kw = (d) => { const t = new Date(d); t.setUTCDate(t.getUTCDate() + 3 - ((t.getUTCDay() + 6) % 7)); const j = new Date(Date.UTC(t.getUTCFullYear(), 0, 4)); return 1 + Math.round(((t - j) / 86400000 - 3 + ((j.getUTCDay() + 6) % 7)) / 7); };
  const gestern = iso(new Date(heute.getTime() - 86400000)), M = ["1001", "1002", "1000"].filter(m => PALETTEN_MASCHINEN[m]);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const a = new Date(montag.getTime() - i * 7 * 86400000), von = iso(a), bisVoll = iso(new Date(a.getTime() + 6 * 86400000));
    const bis = bisVoll < gestern ? bisVoll : gestern; if (bis < von) continue;
    const st = await stillstaende(von, bis), datenBis = st.datenBis ? st.datenBis.slice(0, 10) : bis, je = {};
    for (const m of M) je[m] = { ungeplant: 0, geplant: 0, anzahl: 0, ausfaelle: 0, gruende: {} };
    for (let t = Date.parse(`${von}T12:00:00Z`); iso(new Date(t)) <= bis && iso(new Date(t)) <= datenBis; t += 86400000)
      for (const m of M) je[m].geplant += (st.plaene?.[m]?.[new Date(t).getUTCDay()] || 0) * 60;
    for (const x of st.liste) {
      const m = String(x.maschine); if (!je[m]) continue;
      je[m].anzahl++; const g = x.grund || "ohne";
      if (x.grund !== "geplant") { je[m].ungeplant += x.minuten; je[m].gruende[g] = (je[m].gruende[g] || 0) + x.minuten; }
    }
    for (const m of M) je[m].ausfaelle = ausfaelleGruppieren(st.liste.filter(x => String(x.maschine) === m)).length;
    out.push({ kw: kw(a), jahr: new Date(a.getTime() + 3 * 86400000).getUTCFullYear(), von, bis, voll: bis === bisVoll, je, ohneGrund: st.liste.filter(x => !x.grund).length });
  }
  return { wochen: out, maschinen: M.map(m => ({ id: m, name: maschinenName(Number(m)) })) };
}
app.get("/api/produktion/stillstand-trend", route(async (req) => stillstandTrend(req.query.wochen)));
// cause d'un arrêt : tout utilisateur connecté (comme le Schichtbuch) ; grund vide = cause effacée
app.put("/api/produktion/stillstaende/:id", (req, res) => {
  try {
    const id = String(req.params.id || ""); if (!/^[0-9a-f]{12}$/.test(id)) throw fehler400("Ungültiger Stillstand.");
    const b = req.body || {}, alle = stillLesen(), alt = alle[id] || null;
    if (!b.grund) delete alle[id];
    else {
      if (!STILL_GRUENDE.includes(b.grund)) throw fehler400("Unbekannter Grund.");
      alle[id] = { grund: b.grund, notiz: String(b.notiz || "").trim().slice(0, 500), stoerung: b.stoerung ? String(b.stoerung).slice(0, 60) : null,
        maschine: Number(b.maschine) || null, von: String(b.von || "").slice(0, 16), bis: String(b.bis || "").slice(0, 16), wer: req.benutzer.name, login: req.benutzer.login, zeit: new Date().toISOString() };
    }
    stillSchreiben(alle);
    protokoll({ aktion: "STILLSTAND GRUND", wer: req.benutzer.login, tabelle: "stillstaende.json", alt, neu: alle[id] || null });
    res.json(alle[id] || { geloescht: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// ---------------------------------------------------------------------
// Équipe en cours (vue « Jetzt » et alerte d'arrêt) : heure de SQL Server = heure des palettes
// ---------------------------------------------------------------------
const SCHICHT_START = { frueh: "06", spaet: "14", nacht: "22" };
async function schichtLive() {
  const r = await (await pool()).request().query(`
    SELECT CONVERT(varchar(19), GETDATE(), 120) AS jetzt;
    SELECT ID_MASCHINE AS m, CONVERT(varchar(19), MAX(TIMESTAMP_PALETTE_END), 120) AS letzte
      FROM dbo.TagesberichtProduktion WHERE TIMESTAMP_PALETTE_END >= DATEADD(day, -3, GETDATE()) AND TIMESTAMP_PALETTE_END <= GETDATE() GROUP BY ID_MASCHINE;`);
  const jetztText = r.recordsets[0]?.[0]?.jetzt;
  const jetzt = minAus(jetztText); if (jetzt == null) throw fehler400("Die Uhrzeit des SQL Servers ist nicht lesbar.");
  const [tag, schicht] = schichtVonMin(jetzt), beginn = minAus(`${tag} ${SCHICHT_START[schicht]}:00`), ende = beginn + 480;
  const gestern = new Date((minAus(`${tag} 00:00`) - 1440) * 60000).toISOString().slice(0, 10);
  const q = await (await pool()).request().input("a", sql.VarChar(19), zeitAus(beginn) + ":00").input("z", sql.VarChar(19), zeitAus(ende) + ":00").query(`
    SELECT ID_MASCHINE AS m, COUNT(*) AS pal, SUM(TRY_CONVERT(float, MENGE)) AS kg
    FROM dbo.TagesberichtProduktion WHERE TIMESTAMP_PALETTE_END >= CONVERT(datetime2, @a) AND TIMESTAMP_PALETTE_END < CONVERT(datetime2, @z) GROUP BY ID_MASCHINE`);
  const st = await stillstaende(gestern, tag);                                 // historique (plan) + arrêts terminés, cache 5 min
  const basis = STILL_CACHE.get(`${gestern}|${tag}|${st.minMinuten}`)?.wert || {};
  const ziele = einstellungenLesen().schichtziele?.[schicht] || {};
  const ids = [...new Set([...Object.keys(PALETTEN_MASCHINEN), ...q.recordset.map(x => String(x.m)), ...Object.keys(ziele)])].sort();
  const geplantBei = (m, min) => { const pl = basis.muster?.[m]; if (!pl) return false; const d = new Date(min * 60000); return !!pl[d.getUTCDay()][d.getUTCHours() * 4 + Math.floor(d.getUTCMinutes() / 15)]; };
  const maschinen = [], offen = [];
  for (const m of ids) {
    const p = q.recordset.find(x => String(x.m) === m) || {}, letzteText = r.recordsets[1]?.find(x => String(x.m) === m)?.letzte || null, letzte = minAus(letzteText);
    let planGesamt = 0, planBisher = 0;
    for (let t = beginn; t < ende; t += 15) if (geplantBei(m, t)) { planGesamt += 15; if (t + 15 <= jetzt) planBisher += 15; else if (t < jetzt) planBisher += jetzt - t; }
    const median = basis.mediane?.[m] ?? 30, grenze = Math.round(median + st.minMinuten), seit = letzte == null ? null : Math.round(jetzt - letzte);
    const geplantJetzt = geplantBei(m, jetzt);
    const steht = geplantJetzt && (seit == null || seit > grenze);
    const ziel = Number(ziele[m]) || 0;
    if (!planGesamt && !p.pal && !ziel) continue;
    maschinen.push({ id: Number(m), name: maschinenName(Number(m)), t: (p.kg || 0) / 1000, pal: p.pal || 0, letzte: letzteText ? letzteText.slice(0, 16) : null, seit, grenze, median: Math.round(median),
      geplantJetzt, status: steht ? "steht" : geplantJetzt ? "laeuft" : "frei", ziel, sollJetzt: ziel && planGesamt ? ziel * (planBisher / planGesamt) : null, planMinuten: planGesamt });
    if (steht) {
      // début de l'arrêt : fin de la dernière palette, avancée au premier quart d'heure prévu et au début de l'équipe (même id que l'arrêt terminé plus tard)
      let a = letzte == null ? beginn : letzte; while (a < jetzt && !geplantBei(m, a)) a = (Math.floor(a / 15) + 1) * 15; if (a < beginn) a = beginn;
      const id = crypto.createHash("md5").update(`${Number(m)}|${zeitAus(a)}`).digest("hex").slice(0, 12), g = stillLesen()[id];
      offen.push({ id, maschine: Number(m), name: maschinenName(Number(m)), von: zeitAus(a), bis: zeitAus(jetzt), minuten: Math.round(jetzt - a), tag, schicht, art: "laufend", offen: true, laufend: true,
        ...(g ? { grund: g.grund, notiz: g.notiz || "", stoerung: g.stoerung || null, erfasstVon: g.wer } : {}) });
    }
  }
  const fertig = st.liste.filter(x => x.tag === tag && x.schicht === schicht && !offen.some(o => o.maschine === x.maschine && o.von === x.von));
  // équipe précédente : ses arrêts encore sans cause (rappel à la passation)
  const [vTag, vSchicht] = schichtVonMin(beginn - 1);
  const vorherOffen = st.liste.filter(x => x.tag === vTag && x.schicht === vSchicht && !x.grund);
  return { jetzt: jetztText, tag, schicht, beginn: zeitAus(beginn), ende: zeitAus(ende), minMinuten: st.minMinuten, maschinen, stillstaende: [...offen, ...fertig],
    vorher: { tag: vTag, schicht: vSchicht, ohneGrund: vorherOffen },
    ziel: Object.values(ziele).reduce((a, v) => a + (Number(v) || 0), 0) };
}
app.get("/api/produktion/live", route(() => schichtLive()));

// heures de marche d'une machine d'après le protocole des palettes : temps avec une palette en cours (union des intervalles début → fin)
const LAUF_CACHE = new Map();
async function palettenLaufstunden(maschine, ab) {
  const schluessel = `${maschine}|${ab}`, c = LAUF_CACHE.get(schluessel);
  if (c && Date.now() - c.zeit < 600000) return c.wert;
  const r = await (await pool()).request().input("m", sql.Int, maschine).input("ab", sql.VarChar(10), `${ab}-01`).query(`
    SELECT CONVERT(varchar(19), TIMESTAMP_PALETTE_BEGIN, 120) AS b, CONVERT(varchar(19), TIMESTAMP_PALETTE_END, 120) AS e
    FROM dbo.TagesberichtProduktion WHERE ID_MASCHINE = @m AND TIMESTAMP_PALETTE_END >= CONVERT(datetime2, @ab) ORDER BY TIMESTAMP_PALETTE_END`);
  const p = r.recordset.map(x => ({ b: minAus(x.b), e: minAus(x.e) })).filter(x => x.e != null);
  const dauern = p.filter(x => x.b != null && x.e >= x.b && x.e - x.b <= 360).map(x => x.e - x.b).sort((a, b) => a - b);
  const median = dauern.length ? dauern[Math.floor(dauern.length / 2)] : 30;
  const iv = p.map(x => [x.b != null && x.e >= x.b && x.e - x.b <= 360 ? x.b : x.e - median, x.e]).sort((a, b) => a[0] - b[0]);
  let min = 0, a = null, z = null;
  for (const [b, e] of iv) { if (a == null) { a = b; z = e; } else if (b <= z) z = Math.max(z, e); else { min += z - a; a = b; z = e; } }
  if (a != null) min += z - a;
  const wert = { maschine, name: maschinenName(maschine), ab, stunden: min / 60, paletten: p.length, bis: r.recordset.at(-1)?.e?.slice(0, 16) || null };
  LAUF_CACHE.set(schluessel, { zeit: Date.now(), wert });
  return wert;
}
app.get("/api/produktion/laufstunden", route(async (req) => {
  const m = Number(req.query.maschine), ab = String(req.query.ab || "");
  if (!PALETTEN_MASCHINEN[m]) throw fehler400("Unbekannte Maschine.");
  if (!/^\d{4}-\d{2}$/.test(ab)) throw fehler400("Bitte den Startmonat (JJJJ-MM) angeben.");
  return palettenLaufstunden(m, ab);
}));

// ---------------------------------------------------------------------
// Rapport mensuel des équipes par e-mail (le 1er du mois) et pannes répétées (≥ 3 pannes techniques en 14 jours)
// ---------------------------------------------------------------------
const nDE = (v, n = 1) => (v == null || !Number.isFinite(v) ? "–" : Number(v).toLocaleString("de-DE", { maximumFractionDigits: n, minimumFractionDigits: 0 }));
const pDE = (v) => (v == null || !Number.isFinite(v) ? "–" : `${(v * 100).toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`);
const hmDE = (min) => { const m = Math.round(min || 0); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min` : `${m} min`; };
const SCHICHT_NAMEN = { frueh: "Frühschicht", spaet: "Spätschicht", nacht: "Nachtschicht" };
const GRUND_NAMEN = { ruesten: "Rüsten / Sortenwechsel", material: "Materialmangel", stoerung: "Technische Störung", wartung: "Wartung / Reinigung", personal: "Personal / Pause", logistik: "Logistik / Stapler", geplant: "Geplant / kein Bedarf", sonstiges: "Sonstiges" };
// pannes : arrêts « Technische Störung » ou liés à une Störung ; plusieurs arrêts de la même Störung = une panne
function ausfaelleGruppieren(liste) {
  const g = new Map();
  for (const x of liste.filter(y => y.grund === "stoerung" || y.stoerung)) { const k = x.stoerung || x.id, a = g.get(k) || { minuten: 0, von: x.von, bis: x.bis, notiz: x.notiz || "", stoerung: x.stoerung || null }; a.minuten += x.minuten; if (x.von < a.von) a.von = x.von; if (x.bis > a.bis) a.bis = x.bis; g.set(k, a); }
  return [...g.values()].sort((a, b) => a.von.localeCompare(b.von));
}
async function schichtMonat(monat) {
  const von = `${monat}-01`, ende = new Date(Date.UTC(Number(monat.slice(0, 4)), Number(monat.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const gestern = tagISO(new Date(Date.now() - 86400000)), bis = ende < gestern ? ende : gestern;
  if (bis < von) throw fehler400("Für diesen Monat liegt noch kein abgeschlossener Tag vor.");
  const morgen = new Date(Date.parse(`${bis}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const [p, st] = await Promise.all([betriebszeiten(von, morgen), stillstaende(von, bis)]);
  const ziele = einstellungenLesen().schichtziele || {}, S = ["frueh", "spaet", "nacht"];
  const posten = new Map();
  for (const [k, id, pal, kg] of p.zeilen || []) {
    const [t, s] = schichtVonMin(minAus(`${k}:00`)); if (t < von || t > bis) continue;
    const z = posten.get(`${t}|${s}`) || { t: 0, pal: 0, je: {} }; z.t += kg / 1000; z.pal += pal; z.je[id] = (z.je[id] || 0) + kg / 1000; posten.set(`${t}|${s}`, z);
  }
  const tage = []; for (let t = Date.parse(`${von}T12:00:00Z`); t <= Date.parse(`${bis}T12:00:00Z`); t += 86400000) tage.push(new Date(t).toISOString().slice(0, 10));
  const werktag = (t) => { const w = new Date(`${t}T12:00:00Z`).getUTCDay(); return w !== 0 && w !== 6; };
  const zielS = (s) => Object.values(ziele[s] || {}).reduce((a, v) => a + (Number(v) || 0), 0);
  const sum = (l) => l.reduce((a, x) => a + x.minuten, 0), ungeplant = st.liste.filter(x => x.grund !== "geplant");
  const jeSchicht = S.map(s => {
    const werte = tage.map(t => posten.get(`${t}|${s}`)?.t || 0), aktiv = werte.filter(v => v > 0.05), z = zielS(s), mit = z ? tage.filter(werktag) : [];
    return { s, name: SCHICHT_NAMEN[s], t: werte.reduce((a, v) => a + v, 0), pal: tage.reduce((a, t) => a + (posten.get(`${t}|${s}`)?.pal || 0), 0), schnitt: aktiv.length ? aktiv.reduce((a, v) => a + v, 0) / aktiv.length : null,
      ziel: z, erreicht: mit.filter(t => (posten.get(`${t}|${s}`)?.t || 0) >= z).length, mitZiel: mit.length, still: sum(ungeplant.filter(x => x.schicht === s)) };
  });
  const gesamtT = jeSchicht.reduce((a, x) => a + x.t, 0), gesamtPal = jeSchicht.reduce((a, x) => a + x.pal, 0);
  const datenBis = st.datenBis ? st.datenBis.slice(0, 10) : bis, geplantJe = {};
  for (const t of tage) if (t <= datenBis) for (const [m, std] of Object.entries(st.plaene || {})) geplantJe[m] = (geplantJe[m] || 0) + (std[new Date(`${t}T12:00:00Z`).getUTCDay()] || 0) * 60;
  const jeMaschine = ["1001", "1002", "1000"].filter(m => PALETTEN_MASCHINEN[m]).map(m => {
    const eigene = st.liste.filter(x => String(x.maschine) === m), um = sum(eigene.filter(x => x.grund !== "geplant")), aus = ausfaelleGruppieren(eigene), g = geplantJe[m] || 0;
    const t = tage.reduce((a, d) => a + S.reduce((b, s) => b + (posten.get(`${d}|${s}`)?.je?.[m] || 0), 0), 0), lauf = Math.max(0, g - um);
    return { m, name: maschinenName(Number(m)), t, still: um, verf: g ? Math.max(0, 1 - um / g) : null, ausfaelle: aus.length, mtbf: aus.length ? lauf / aus.length : null, mttr: aus.length ? sum(aus) / aus.length : null, geplant: g };
  }).filter(x => x.t > 0 || x.geplant > 0);
  const geplant = Object.values(geplantJe).reduce((a, v) => a + v, 0);
  const gruende = Object.entries(st.liste.reduce((g, x) => { const k = x.grund || "ohne"; g[k] = (g[k] || 0) + x.minuten; return g; }, {})).sort((a, b) => b[1] - a[1]);
  return { monat, von, bis, gesamtT, gesamtPal, tageMitProduktion: new Set([...posten.keys()].filter(k => posten.get(k).t > 0.05).map(k => k.slice(0, 10))).size,
    zielMonat: S.reduce((a, s) => a + zielS(s), 0) * tage.filter(werktag).length, still: sum(ungeplant), anzahl: st.liste.length, ohneGrund: st.liste.filter(x => !x.grund).length,
    verf: geplant ? Math.max(0, 1 - sum(ungeplant) / geplant) : null, jeSchicht, jeMaschine, gruende };
}
function schichtMonatHtml(r) {
  const [j, m] = r.monat.split("-").map(Number), titel = `Schichtbericht ${MONATSNAMEN[m - 1]} ${j}`;
  const td = (v, r2 = true) => `<td style="padding:5px 6px;border-bottom:1px solid #E6EAEE;${r2 ? "text-align:right;" : ""}font-size:12.5px">${esc(v)}</td>`;
  const th = (v, r2 = true) => `<th style="padding:5px 6px;border-bottom:1px solid #1F2A33;${r2 ? "text-align:right;" : "text-align:left;"}font-size:11.5px;color:#5F6B76">${esc(v)}</th>`;
  const tab = (kopf, zeilen) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:6px 0 14px"><tr>${kopf.map((k, i) => th(k, i > 0)).join("")}</tr>${zeilen.map(z => `<tr>${z.map((v, i) => td(v, i > 0)).join("")}</tr>`).join("")}</table>`;
  const h = (t) => `<h3 style="font-size:15px;margin:14px 0 4px;border-bottom:2px solid #3B7695;padding-bottom:4px">${esc(t)}</h3>`;
  const inhalt = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    ${kachel("Produktion", `${nDE(r.gesamtT)} t`, r.zielMonat ? `${pDE(r.gesamtT / r.zielMonat)} des Monatsziels` : `${r.tageMitProduktion} Produktionstage`)}
    ${kachel("Paletten", nDE(r.gesamtPal, 0), `${r.tageMitProduktion} Produktionstage`)}
    ${kachel("Stillstand ungeplant", hmDE(r.still), `${r.anzahl} Stillstände`, r.still ? "#CF4B3B" : "#1F2A33")}
    ${kachel("Verfügbarkeit", pDE(r.verf), "geplante Produktionszeit")}</tr></table>`
    + h("Je Schicht") + tab(["Schicht", "Tonnen", "Anteil", "Paletten", "Ø t/Schicht", "Ziel erreicht", "Stillstand"], r.jeSchicht.map(x => [x.name, nDE(x.t), r.gesamtT ? pDE(x.t / r.gesamtT) : "–", nDE(x.pal, 0), nDE(x.schnitt), x.mitZiel ? `${x.erreicht} / ${x.mitZiel} Tage` : "kein Ziel", hmDE(x.still)]))
    + h("Je Maschine") + tab(["Maschine", "Tonnen", "Stillstand", "Verfügb.", "Ausfälle", "MTBF", "MTTR"], r.jeMaschine.map(x => [x.name, nDE(x.t), hmDE(x.still), pDE(x.verf), String(x.ausfaelle), x.mtbf == null ? "–" : `${nDE(x.mtbf / 60, 0)} h`, x.mttr == null ? "–" : hmDE(x.mttr)]))
    + (r.gruende.length ? h("Stillstände nach Ursache") + liste(r.gruende.slice(0, 6).map(([g, min]) => zeile(g === "ohne" ? "#C3CCD4" : g === "stoerung" ? "#CF4B3B" : "#3B7695", g === "ohne" ? "Ohne Grund" : GRUND_NAMEN[g] || g, hmDE(min)))) : "")
    + (r.ohneGrund ? `<p style="font-size:12.5px;color:#B4761E">${r.ohneGrund} Stillstände haben noch keinen Grund – bitte im Schichtbuch nachtragen.</p>` : "")
    + `<p style="font-size:12px;color:#5F6B76">Zeitraum ${esc(r.von.split("-").reverse().join("."))} – ${esc(r.bis.split("-").reverse().join("."))}. Den vollständigen Bericht als PDF erstellen Sie in der Anwendung unter Schichtbuch › „Monatsbericht“.</p>`;
  return { titel, html: mailRahmen(titel, "Produktion, Ziele, Stillstände und Zuverlässigkeit der Schichten", inhalt, { text: "Schichtbuch öffnen", url: `${APP_URL}/#schichtbuch` }) };
}
const emailsVon = (logins) => [...new Set((logins || []).map(l => benutzerLesen().find(b => b.login === l && b.aktiv !== false)?.email).filter(Boolean))];
async function schichtBerichtSenden(monat, an) {
  const r = await schichtMonat(monat), { titel, html } = schichtMonatHtml(r);
  await mailSenden(an, `${APP_NAME} – ${titel}`, html, null, "monat");
  return { an: an.length, titel };
}
// pannes répétées sur les 14 derniers jours
async function wiederholteAusfaelle() {
  const bis = tagISO(), von = tagISO(new Date(Date.now() - 13 * 86400000)), st = await stillstaende(von, bis);
  const maschinen = Object.keys(PALETTEN_MASCHINEN).map(m => { const a = ausfaelleGruppieren(st.liste.filter(x => String(x.maschine) === m)); return { maschine: Number(m), name: maschinenName(Number(m)), anzahl: a.length, minuten: a.reduce((s, x) => s + x.minuten, 0), ausfaelle: a }; });
  return { von, bis, tage: 14, grenze: 3, maschinen: maschinen.filter(x => x.anzahl >= 3), alle: maschinen.map(({ ausfaelle, ...x }) => x) };
}
app.get("/api/produktion/ausfaelle", route(() => wiederholteAusfaelle()));
app.put("/api/einstellungen/schichtbericht", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const alle = einstellungenLesen(), logins = new Set(benutzerLesen().map(b => b.login));
    const an = [...new Set([].concat(req.body?.an || []).map(String))].filter(l => logins.has(l)).slice(0, 50), alt = alle.schichtBericht ?? null;
    alle.schichtBericht = { ...(alle.schichtBericht || {}), an }; einstellungenSchreiben(alle);
    protokoll({ aktion: "SCHICHTBERICHT EMPFÄNGER", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: alle.schichtBericht });
    res.json({ an, ohneEmail: an.filter(l => !benutzerLesen().find(b => b.login === l)?.email) });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/schichtbericht/senden", async (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const monat = /^\d{4}-\d{2}$/.test(req.body?.monat || "") ? req.body.monat : tagISO(new Date(Date.now() - 20 * 86400000)).slice(0, 7);
    const an = emailsVon(einstellungenLesen().schichtBericht?.an);
    if (!an.length) throw fehler400("Keine Empfänger mit E-Mail-Adresse ausgewählt.");
    res.json(await schichtBerichtSenden(monat, an));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// contrôle horaire : rapport le 1er du mois à l'heure d'envoi ; pannes répétées une fois par machine et par semaine
async function schichtAutomatik() {
  try {
    if (!mailer) return;
    const e = einstellungenLesen(), stunde = Number(new Date().toLocaleString("de-DE", { hour: "numeric", hour12: false, timeZone: "Europe/Berlin" })), heute = tagISO();
    if (heute.endsWith("-01") && stunde >= MAIL_STUNDE && e.schichtBericht?.gesendet !== heute.slice(0, 7)) {
      const an = emailsVon(e.schichtBericht?.an);
      if (an.length) {
        await schichtBerichtSenden(tagISO(new Date(Date.parse(`${heute}T12:00:00Z`) - 86400000)).slice(0, 7), an);      // mois précédent
        const neu = einstellungenLesen(); neu.schichtBericht = { ...(neu.schichtBericht || {}), gesendet: heute.slice(0, 7) }; einstellungenSchreiben(neu);
        protokoll({ aktion: "SCHICHTBERICHT VERSENDET", wer: "System", tabelle: "einstellungen.json", neu: { an: an.length } });
      }
    }
    const w = await wiederholteAusfaelle(), gemeldet = { ...(einstellungenLesen().ausfallGemeldet || {}) }; let neuGemeldet = false;
    for (const m of w.maschinen) {
      if (gemeldet[m.maschine] && Date.now() - Date.parse(gemeldet[m.maschine]) < 7 * 86400000) continue;
      const an = emailsVon([...new Set([...ihEinstellungen().berichtAn, ...(e.schichtBericht?.an || [])])]);
      if (an.length) await mailSenden(an, `${APP_NAME}: ${m.name} – ${m.anzahl} Ausfälle in ${w.tage} Tagen`,
        mailRahmen("Wiederkehrende Ausfälle", `${m.name} · ${m.anzahl} technische Ausfälle seit ${w.von.split("-").reverse().join(".")} · zusammen ${hmDE(m.minuten)}`,
          liste(m.ausfaelle.map(a => zeile("#CF4B3B", `${a.von.slice(8, 10)}.${a.von.slice(5, 7)}. ${a.von.slice(11)}–${a.bis.slice(11)} Uhr`, `${hmDE(a.minuten)}${a.notiz ? ` · ${a.notiz}` : ""}`)))
          + `<p style="font-size:13px">Bitte die Ursache analysieren und einen Instandhaltungsauftrag anlegen (Instandhaltung › Auswertung › „Wiederkehrende Ausfälle“).</p>`,
          { text: "Instandhaltung öffnen", url: `${APP_URL}/#instandhaltung` }), null, "kritisch");
      gemeldet[m.maschine] = new Date().toISOString(); neuGemeldet = true;
    }
    if (neuGemeldet) { const neu = einstellungenLesen(); neu.ausfallGemeldet = gemeldet; einstellungenSchreiben(neu); }
  } catch (err) { console.warn("[Schichten] Automatik:", err.message); }
}
if (process.env.NODE_ENV !== "test") { setTimeout(schichtAutomatik, 90 * 1000); setInterval(schichtAutomatik, 60 * 60 * 1000); }

// ---------------------------------------------------------------------
// Prévision de fin de mois : tonnes déjà produites + cadence des jours ouvrés × jours ouvrés restants
// ---------------------------------------------------------------------
const tagPlus = (t, n) => new Date(Date.parse(`${t}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const istWerktag = (t) => { const w = new Date(`${t}T12:00:00Z`).getUTCDay(); return w !== 0 && w !== 6; };
async function monatsPrognose() {
  const heute = tagISO(), monat = heute.slice(0, 7), von = `${monat}-01`;
  const ende = new Date(Date.UTC(Number(monat.slice(0, 4)), Number(monat.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const histVon = tagPlus(von, -35);
  const p = await betriebszeiten(histVon, tagPlus(heute, 1));
  const jeTag = new Map(), jeMasch = new Map();
  for (const [k, id, , kg] of p.zeilen || []) {
    const [t] = schichtVonMin(minAus(`${k}:00`)); jeTag.set(t, (jeTag.get(t) || 0) + kg / 1000);
    if (t >= von) jeMasch.set(`${t}|${id}`, (jeMasch.get(`${t}|${id}`) || 0) + kg / 1000);
  }
  const tage = []; for (let t = von; t <= ende; t = tagPlus(t, 1)) tage.push(t);
  // cadence : jours ouvrés terminés avec production (ce mois ; sinon les 20 derniers jours ouvrés)
  let basis = tage.filter(t => t < heute && istWerktag(t) && (jeTag.get(t) || 0) > 0.5), basisText = "Werktage dieses Monats";
  if (basis.length < 3) { basis = []; for (let t = tagPlus(heute, -1); t >= histVon && basis.length < 20; t = tagPlus(t, -1)) if (istWerktag(t) && (jeTag.get(t) || 0) > 0.5) basis.push(t); basisText = "letzte Werktage"; }
  const werte = basis.map(t => jeTag.get(t) || 0), rate = werte.length ? werte.reduce((a, v) => a + v, 0) / werte.length : 0;
  const sd = werte.length > 1 ? Math.sqrt(werte.reduce((a, v) => a + (v - rate) ** 2, 0) / (werte.length - 1)) : 0;
  const istBisGestern = tage.filter(t => t < heute).reduce((a, t) => a + (jeTag.get(t) || 0), 0), istHeute = jeTag.get(heute) || 0;
  const heuteErwartet = istWerktag(heute) ? Math.max(istHeute, rate) : istHeute;
  const restTage = tage.filter(t => t > heute && istWerktag(t)).length;
  const prognose = istBisGestern + heuteErwartet + rate * restTage, band = sd * Math.sqrt(restTage + (istWerktag(heute) ? 1 : 0));
  const z = einstellungenLesen().schichtziele || {}, tagZiel = ["frueh", "spaet", "nacht"].reduce((a, s) => a + Object.values(z[s] || {}).reduce((b, v) => b + (Number(v) || 0), 0), 0);
  const werktage = tage.filter(istWerktag).length, ziel = tagZiel * werktage || null, ist = istBisGestern + istHeute;
  const offenTage = restTage + (istWerktag(heute) ? 1 : 0);
  // courbe cumulée : réel jusqu'à aujourd'hui, prévision ensuite, objectif linéaire sur les jours ouvrés
  let kumIst = 0, kumZiel = 0, kumProg = istBisGestern; const verlauf = [];
  for (const t of tage) {
    if (istWerktag(t)) kumZiel += tagZiel;
    if (t < heute) { kumIst += jeTag.get(t) || 0; verlauf.push({ tag: t, ist: kumIst, ziel: ziel ? kumZiel : null }); }
    else { if (t === heute) { kumIst += istHeute; kumProg += heuteErwartet; } else if (istWerktag(t)) kumProg += rate;
      verlauf.push({ tag: t, ist: t === heute ? kumIst : null, prognose: kumProg, ziel: ziel ? kumZiel : null }); }
  }
  const maschinen = Object.keys(PALETTEN_MASCHINEN).map(m => ({ maschine: Number(m), name: maschinenName(Number(m)), ist: tage.reduce((a, t) => a + (jeMasch.get(`${t}|${m}`) || 0), 0) })).filter(x => x.ist > 0);
  return { monat, heute, ist, istHeute, rate, basisTage: basis.length, basisText, restTage, prognose, von: Math.max(ist, prognose - band), bis: prognose + band, ziel, tagZiel: tagZiel || null, werktage,
    status: !ziel ? null : prognose >= ziel ? "sicher" : prognose + band >= ziel ? "knapp" : "verfehlt", benoetigt: ziel && offenTage ? Math.max(0, (ziel - ist) / offenTage) : null, verlauf, maschinen };
}
app.get("/api/produktion/prognose", route(() => monatsPrognose()));

// ---------------------------------------------------------------------
// Production par matière (SORTE) : tonnes, kg par palette, durée d'une palette, cadence t/h, répartition par équipe et machine
// ---------------------------------------------------------------------
async function sortenAuswertung(von, bis) {
  const schluessel = `sorten|${von}|${bis}`, c = BETRIEB_CACHE.get(schluessel);
  if (c && Date.now() - c.zeit < 600000) return c.wert;
  const r = await (await pool()).request().input("von", sql.VarChar(10), von).input("bis", sql.VarChar(10), bis).query(`
    SELECT LTRIM(RTRIM(ISNULL(CONVERT(nvarchar(200), SORTE), ''))) AS Sorte, ID_MASCHINE AS Maschine, DATEPART(hour, TIMESTAMP_PALETTE_END) AS Std,
           CASE WHEN DATEPART(hour, TIMESTAMP_PALETTE_END) < 6 THEN CONVERT(varchar(10), DATEADD(day, -1, TIMESTAMP_PALETTE_END), 23) ELSE CONVERT(varchar(10), TIMESTAMP_PALETTE_END, 23) END AS Tag,
           COUNT(*) AS Paletten, SUM(TRY_CONVERT(float, MENGE)) AS kg,
           SUM(CASE WHEN DATEDIFF(second, TIMESTAMP_PALETTE_BEGIN, TIMESTAMP_PALETTE_END) BETWEEN 60 AND 14400 THEN DATEDIFF(second, TIMESTAMP_PALETTE_BEGIN, TIMESTAMP_PALETTE_END) END) AS Sekunden,
           SUM(CASE WHEN DATEDIFF(second, TIMESTAMP_PALETTE_BEGIN, TIMESTAMP_PALETTE_END) BETWEEN 60 AND 14400 THEN TRY_CONVERT(float, MENGE) END) AS kgMitZeit
    FROM dbo.TagesberichtProduktion
    WHERE TIMESTAMP_PALETTE_END >= DATEADD(hour, 6, CONVERT(datetime2, @von)) AND TIMESTAMP_PALETTE_END < DATEADD(hour, 30, CONVERT(datetime2, @bis))
    GROUP BY LTRIM(RTRIM(ISNULL(CONVERT(nvarchar(200), SORTE), ''))), ID_MASCHINE, DATEPART(hour, TIMESTAMP_PALETTE_END),
             CASE WHEN DATEPART(hour, TIMESTAMP_PALETTE_END) < 6 THEN CONVERT(varchar(10), DATEADD(day, -1, TIMESTAMP_PALETTE_END), 23) ELSE CONVERT(varchar(10), TIMESTAMP_PALETTE_END, 23) END`);
  const schichtAus = (h) => (h >= 6 && h < 14 ? "frueh" : h >= 14 && h < 22 ? "spaet" : "nacht");
  const g = new Map(); let gesamtKg = 0, gesamtSek = 0, gesamtKgZeit = 0;
  for (const z of r.recordset) {
    const name = z.Sorte || "(ohne Angabe)", x = g.get(name) || { name, paletten: 0, kg: 0, sek: 0, kgZeit: 0, schicht: { frueh: 0, spaet: 0, nacht: 0 }, maschinen: {}, tage: new Set() };
    const kg = z.kg || 0; x.paletten += z.Paletten; x.kg += kg; x.sek += z.Sekunden || 0; x.kgZeit += z.kgMitZeit || 0; x.schicht[schichtAus(z.Std)] += kg / 1000; x.tage.add(z.Tag);
    const m = x.maschinen[z.Maschine] || { maschine: z.Maschine, name: maschinenName(z.Maschine), paletten: 0, kg: 0, sek: 0, kgZeit: 0 };
    m.paletten += z.Paletten; m.kg += kg; m.sek += z.Sekunden || 0; m.kgZeit += z.kgMitZeit || 0; x.maschinen[z.Maschine] = m;
    g.set(name, x); gesamtKg += kg; gesamtSek += z.Sekunden || 0; gesamtKgZeit += z.kgMitZeit || 0;
  }
  const tph = (kgZeit, sek) => (sek > 0 ? (kgZeit / 1000) / (sek / 3600) : null);
  const schnitt = tph(gesamtKgZeit, gesamtSek);
  const sorten = [...g.values()].map(x => ({ name: x.name, paletten: x.paletten, tonnen: x.kg / 1000, anteil: gesamtKg ? x.kg / gesamtKg : 0, kgJePalette: x.paletten ? x.kg / x.paletten : null,
    minJePalette: x.sek && x.paletten ? x.sek / 60 / Math.max(1, x.paletten) : null, tph: tph(x.kgZeit, x.sek), schicht: x.schicht, tage: x.tage.size,
    maschinen: Object.values(x.maschinen).map(m => ({ maschine: m.maschine, name: m.name, paletten: m.paletten, tonnen: m.kg / 1000, tph: tph(m.kgZeit, m.sek) })).sort((a, b) => b.tonnen - a.tonnen) }))
    .sort((a, b) => b.tonnen - a.tonnen);
  const wert = { von, bis, gesamtT: gesamtKg / 1000, paletten: sorten.reduce((a, x) => a + x.paletten, 0), schnittTph: schnitt, sorten };
  BETRIEB_CACHE.set(schluessel, { zeit: Date.now(), wert });
  return wert;
}
app.get("/api/produktion/sorten", route(async (req) => {
  const tag = /^\d{4}-\d{2}-\d{2}$/, von = String(req.query.von || ""), bis = String(req.query.bis || "");
  if (!tag.test(von) || !tag.test(bis) || bis < von) throw fehler400("Ungültiger Zeitraum.");
  if ((Date.parse(bis) - Date.parse(von)) / 86400000 > 400) throw fehler400("Höchstens ein Jahr auf einmal.");
  return sortenAuswertung(von, bis);
}));

// ---------------------------------------------------------------------
// Matières et arrêts : chaque arrêt est attribué à la matière pressée juste avant ; changements de sorte entre deux palettes consécutives
// ---------------------------------------------------------------------
async function sortenStillstaende(von, bis) {
  const schluessel = `sostill|${von}|${bis}`, c = BETRIEB_CACHE.get(schluessel);
  if (c && Date.now() - c.zeit < 120000) return c.wert;
  const [st, r] = await Promise.all([stillstaende(von, bis), (await pool()).request().input("von", sql.VarChar(10), von).input("bis", sql.VarChar(10), bis).query(`
    SELECT ID_MASCHINE AS m, LTRIM(RTRIM(ISNULL(CONVERT(nvarchar(200), SORTE), ''))) AS sorte, TRY_CONVERT(float, MENGE) AS kg,
           CONVERT(varchar(19), TIMESTAMP_PALETTE_BEGIN, 120) AS b, CONVERT(varchar(19), TIMESTAMP_PALETTE_END, 120) AS e
    FROM dbo.TagesberichtProduktion
    WHERE TIMESTAMP_PALETTE_END >= DATEADD(day, -1, CONVERT(datetime2, @von)) AND TIMESTAMP_PALETTE_END < DATEADD(day, 2, CONVERT(datetime2, @bis))
    ORDER BY ID_MASCHINE, TIMESTAMP_PALETTE_END`)]);
  const start = minAus(`${von} 06:00`), stop = minAus(`${bis} 06:00`) + 1440;
  const mats = new Map(), m = (n) => { if (!mats.has(n)) mats.set(n, { name: n, paletten: 0, kg: 0, laufMin: 0, still: 0, stillMin: 0, ungeplantMin: 0, gruende: {}, wechselZu: 0, wechselMin: 0, beimWechsel: 0 }); return mats.get(n); };
  const paare = new Map(); let normalSumme = 0, normalN = 0, wechselSumme = 0, wechselN = 0;
  const jeMasch = new Map();
  for (const z of r.recordset) {
    const e = minAus(z.e); if (e == null) continue; let b = minAus(z.b); if (b == null || b > e || e - b > 360) b = null;
    const name = z.sorte || "(ohne Angabe)", liste = jeMasch.get(z.m) || []; liste.push({ b, e, name, kg: z.kg || 0 }); jeMasch.set(z.m, liste);
  }
  for (const [, liste] of jeMasch) {
    liste.sort((x, y) => x.e - y.e);
    liste.forEach((p, i) => {
      if (p.e >= start && p.e < stop) { const x = m(p.name); x.paletten++; x.kg += p.kg; if (p.b != null) x.laufMin += p.e - p.b; }
      const n = liste[i + 1]; if (!n || n.b == null || n.e < start || n.e >= stop) return;
      const luecke = n.b - p.e; if (luecke < 0 || luecke > 240) return;                     // pas de transition à travers une nuit ou un week-end
      if (n.name !== p.name) { wechselSumme += luecke; wechselN++; const x = m(n.name); x.wechselZu++; x.wechselMin += luecke;
        const k = `${p.name} → ${n.name}`, pa = paare.get(k) || { von: p.name, nach: n.name, anzahl: 0, minuten: 0 }; pa.anzahl++; pa.minuten += luecke; paare.set(k, pa); }
      else { normalSumme += luecke; normalN++; }
    });
  }
  // arrêts → matière pressée juste avant (sinon juste après)
  const stills = st.liste.map(x => {
    const liste = jeMasch.get(x.maschine) || [], a = minAus(x.von), z = minAus(x.bis);
    let vor = null, nach = null; for (const p of liste) { if (p.e <= a + 1) vor = p; else if (!nach && (p.b ?? p.e) >= z - 1) { nach = p; break; } }
    const mat = (vor || nach)?.name || "(ohne Angabe)", wechsel = !!(vor && nach && vor.name !== nach.name);
    return { id: x.id, maschine: x.maschine, minuten: x.minuten, grund: x.grund || null, mat, wechsel };
  });
  for (const s of stills) { const x = m(s.mat); x.still++; x.stillMin += s.minuten; if (s.grund !== "geplant") x.ungeplantMin += s.minuten; const g = s.grund || "ohne"; x.gruende[g] = (x.gruende[g] || 0) + s.minuten; if (s.wechsel) x.beimWechsel++; }
  const gesLauf = [...mats.values()].reduce((a, x) => a + x.laufMin, 0), gesUngeplant = [...mats.values()].reduce((a, x) => a + x.ungeplantMin, 0);
  const schnitt = gesLauf ? gesUngeplant / (gesLauf / 600) : null;                             // min d'arrêt non planifié par 10 h de marche
  const sorten = [...mats.values()].filter(x => x.paletten || x.still).map(x => {
    const sortiert = Object.entries(x.gruende).sort((a, b) => b[1] - a[1]), top = sortiert.find(([g]) => g !== "ohne") || sortiert[0];   // cause réelle d'abord
    return { name: x.name, tonnen: x.kg / 1000, paletten: x.paletten, laufStunden: x.laufMin / 60, still: x.still, stillMin: x.stillMin, ungeplantMin: x.ungeplantMin,
      je100t: x.kg ? x.still / (x.kg / 100000) : null, je10h: x.laufMin ? x.ungeplantMin / (x.laufMin / 600) : null, faktor: schnitt && x.laufMin ? (x.ungeplantMin / (x.laufMin / 600)) / schnitt : null,
      topGrund: top ? top[0] : null, topGrundMin: top ? top[1] : 0, wechselZu: x.wechselZu, ruestMin: x.wechselZu ? x.wechselMin / x.wechselZu : null, beimWechsel: x.beimWechsel };
  }).sort((a, b) => b.tonnen - a.tonnen);
  const wert = { von, bis, minMinuten: st.minMinuten, schnittJe10h: schnitt, sorten, anzahlStill: stills.length,
    wechsel: { anzahl: wechselN, oeMin: wechselN ? wechselSumme / wechselN : null, normalMin: normalN ? normalSumme / normalN : null, verlustMin: wechselN && normalN ? (wechselSumme / wechselN - normalSumme / normalN) * wechselN : null,
      paare: [...paare.values()].map(p => ({ ...p, oeMin: p.minuten / p.anzahl })).sort((a, b) => b.anzahl - a.anzahl).slice(0, 8) } };
  BETRIEB_CACHE.set(schluessel, { zeit: Date.now(), wert });
  return wert;
}
app.get("/api/produktion/sorten-stillstaende", route(async (req) => {
  const tag = /^\d{4}-\d{2}-\d{2}$/, von = String(req.query.von || ""), bis = String(req.query.bis || "");
  if (!tag.test(von) || !tag.test(bis) || bis < von) throw fehler400("Ungültiger Zeitraum.");
  if ((Date.parse(bis) - Date.parse(von)) / 86400000 > 92) throw fehler400("Für Stillstände je Material höchstens 93 Tage wählen.");
  return sortenStillstaende(von, bis);
}));
// réglages : durée minimale d'un arrêt et objectifs par équipe (t par machine et par équipe)
app.put("/api/einstellungen/stillstand", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const n = Number(req.body?.minuten);
    if (!Number.isInteger(n) || n < 10 || n > 240) throw fehler400("Bitte eine Dauer zwischen 10 und 240 Minuten angeben.");
    const alle = einstellungenLesen(), alt = alle.stillstandMin ?? null;
    alle.stillstandMin = n; einstellungenSchreiben(alle); STILL_CACHE.clear();
    protokoll({ aktion: "STILLSTAND MINDESTDAUER", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: n });
    res.json({ minuten: n });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/einstellungen/schichtziele", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const ziele = {};
    for (const s of ["frueh", "spaet", "nacht"]) {
      ziele[s] = {};
      for (const [m, v] of Object.entries(req.body?.ziele?.[s] || {}).slice(0, 20)) {
        if (v == null || v === "") continue;
        const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 10000) throw fehler400(`Ungültiges Ziel für ${maschinenName(Number(m))}.`);
        if (!/^\d{1,6}$/.test(m)) throw fehler400("Ungültige Maschine.");
        if (n > 0) ziele[s][m] = Math.round(n * 10) / 10;
      }
    }
    const alle = einstellungenLesen(), alt = alle.schichtziele ?? null;
    alle.schichtziele = ziele; einstellungenSchreiben(alle);
    protokoll({ aktion: "SCHICHTZIELE", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: ziele });
    res.json(ziele);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// tonnes et palettes par mois et par machine (MENGE en kg)
async function monatsTonnen(jahr) {
  const schluessel = `jahr|${jahr}`, c = BETRIEB_CACHE.get(schluessel);
  if (c && Date.now() - c.zeit < 600000) return c.wert;
  const r = await (await pool()).request().input("jahr", sql.Int, jahr).query(`
    SELECT MONTH(TIMESTAMP_PALETTE_END) AS Monat, ID_MASCHINE AS Maschine, COUNT(*) AS Paletten, SUM(TRY_CONVERT(float, MENGE)) / 1000.0 AS Tonnen
    FROM dbo.TagesberichtProduktion
    WHERE TIMESTAMP_PALETTE_END >= DATEFROMPARTS(@jahr, 1, 1) AND TIMESTAMP_PALETTE_END < DATEFROMPARTS(@jahr + 1, 1, 1)
    GROUP BY MONTH(TIMESTAMP_PALETTE_END), ID_MASCHINE`);
  const wert = monatsTonnenAuswerten(jahr, r.recordset.map(x => ({ monat: x.Monat, maschine: x.Maschine, paletten: x.Paletten, tonnen: x.Tonnen })));
  wert.produktionMonat = await produktionMonatTonnen(jahr);
  wert.protokollAb = await palettenProtokollAb();
  BETRIEB_CACHE.set(schluessel, { zeit: Date.now(), wert });
  return wert;
}
// première palette enregistrée (le protocole ne couvre pas les mois antérieurs)
async function palettenProtokollAb() {
  try { const r = await (await pool()).request().query("SELECT CONVERT(varchar(10), MIN(TIMESTAMP_PALETTE_END), 23) AS ab FROM dbo.TagesberichtProduktion"); return r.recordset[0]?.ab || null; }
  catch { return null; }
}
// dbo.ProduktionMonat (colonnes en kg) → tonnes par mois, pour le contrôle croisé et le kWh/t de la UBC
async function produktionMonatTonnen(jahr) {
  try {
    const r = await (await pool()).request().input("jahr", sql.Int, jahr).query(`
      SELECT Monat, [Durchsatz Presse I] AS p1, [Durchsatz Presse II] AS p2, [Input UBC-Aufbereitung] AS ubc, [Material verarbeitet gesamt] AS gesamt, Arbeitstage
      FROM dbo.ProduktionMonat WHERE Jahr = @jahr`);
    return Object.fromEntries(r.recordset.map(x => [x.Monat, { p1: x.p1 != null ? x.p1 / 1000 : null, p2: x.p2 != null ? x.p2 / 1000 : null, ubc: x.ubc != null ? x.ubc / 1000 : null,
      gesamt: x.gesamt != null ? x.gesamt / 1000 : null, arbeitstage: x.Arbeitstage ?? null }]));
  } catch (err) { return { fehler: err.message }; }
}
function monatsTonnenAuswerten(jahr, zeilen) {
  const maschinen = [...new Set(zeilen.map(x => x.maschine))].sort((a, b) => a - b).map(id => ({ id, name: maschinenName(id) }));
  const monate = Array.from({ length: 12 }, (_, i) => ({ monat: i + 1, je: Object.fromEntries(zeilen.filter(x => x.monat === i + 1).map(x => [x.maschine, { tonnen: x.tonnen || 0, paletten: x.paletten || 0 }])) }));
  return { quelle: "Palettenprotokoll", jahr, maschinen, monate };
}
app.get("/api/produktion/monatstonnen", route((req) => monatsTonnen(jahrAus(req))));
// ---------------------------------------------------------------------
// Stromverlauf GESCHÄTZT aus Produktion : énergie mensuelle réelle des presses (SEUWerte) répartie par heure selon les palettes
// (ce n'est pas une mesure : les pointes réelles et la consommation de nuit ne sont pas connues)
// ---------------------------------------------------------------------
const SCHAETZ_PRESSEN = [{ id: 1001, key: "p1", name: "Presse I", v: "P1_Verbrauch", m: "P1_Verarbeitung" }, { id: 1002, key: "p2", name: "Presse II", v: "P2_Verbrauch", m: "P2_Verarbeitung" }];
function linReg(pkt) {
  const n = pkt.length; if (n < 3) return null;
  const mx = pkt.reduce((s, p) => s + p.x, 0) / n, my = pkt.reduce((s, p) => s + p.y, 0) / n;
  const sxx = pkt.reduce((s, p) => s + (p.x - mx) ** 2, 0), sxy = pkt.reduce((s, p) => s + (p.x - mx) * (p.y - my), 0), syy = pkt.reduce((s, p) => s + (p.y - my) ** 2, 0);
  if (!sxx || !syy) return null;
  const b = sxy / sxx, a = my - b * mx;
  return { a, b, r2: (sxy * sxy) / (sxx * syy), n };
}
app.get("/api/last/geschaetzt", route(async (req) => {
  const tag = /^\d{4}-\d{2}-\d{2}$/, von = String(req.query.von || ""), bis = String(req.query.bis || "");
  if (!tag.test(von) || !tag.test(bis) || bis < von) throw fehler400("Ungültiger Zeitraum.");
  if ((Date.parse(bis) - Date.parse(von)) / 86400000 > 93) throw fehler400("Die Schätzung ist für höchstens 3 Monate auf einmal verfügbar.");
  const jahre = [...new Set([Number(von.slice(0, 4)), Number(bis.slice(0, 4))])];
  const zeilen = [];
  for (const j of jahre) { const e = await energie(j); for (const z of [...(e.vorjahr || []), ...(e.aktuell || [])]) if (!zeilen.some(x => x.Jahr === z.Jahr && x.Monat === z.Monat)) zeilen.push(z); }
  // modèle par presse : énergie du mois = part fixe + kWh/t × tonnes (régression sur les mois connus)
  const modelle = SCHAETZ_PRESSEN.map(pr => {
    const pkt = zeilen.filter(z => z[pr.v] > 0 && z[pr.m] > 0).map(z => ({ x: Number(z[pr.m]), y: Number(z[pr.v]) }));
    const reg = linReg(pkt), gut = reg && reg.b > 0 && reg.a >= 0 && reg.r2 >= 0.3;
    return { ...pr, a: gut ? reg.a : 0, b: gut ? reg.b : null, r2: reg?.r2 ?? null, monate: pkt.length, methode: gut ? "regression" : "proportional" };
  });
  const punkte = new Map(), monate = [];
  for (let m = new Date(`${von.slice(0, 7)}-01T12:00:00`); m <= new Date(`${bis}T12:00:00`); m.setMonth(m.getMonth() + 1)) {
    const j = m.getFullYear(), mo = m.getMonth() + 1, tage = new Date(j, mo, 0).getDate();
    const mVon = `${j}-${String(mo).padStart(2, "0")}-01`, mBis = `${j}-${String(mo).padStart(2, "0")}-${String(tage).padStart(2, "0")}`;
    const seu = zeilen.find(z => z.Jahr === j && z.Monat === mo) || {};
    const prod = await betriebszeiten(mVon, mBis);
    const info = { monat: `${j}-${String(mo).padStart(2, "0")}` };
    for (const md of modelle) {
      const E = Number(seu[md.v]) || 0, jeStunde = new Map();
      for (const [k, id, , kg] of prod.zeilen || []) if (id === md.id) jeStunde.set(k, (jeStunde.get(k) || 0) + kg / 1000);
      const T = [...jeStunde.values()].reduce((s, x) => s + x, 0), stunden = tage * 24;
      info[md.key] = { kwh: E, tonnen: T };
      if (!E) { info[md.key].fehlt = "keine Energiedaten"; continue; }
      const b = md.b ?? (T ? (E - md.a) / T : 0);
      const roh = (k) => md.a / stunden + b * (jeStunde.get(k) || 0);
      const summe = md.a + b * T, faktor = summe > 0 ? E / summe : 0;     // le total du mois reste exactement celui du compteur
      if (!T && !md.a) info[md.key].fehlt = "keine Produktion im Palettenprotokoll";
      for (let d = 1; d <= tage; d++) for (let h = 0; h < 24; h++) {
        const k = `${mVon.slice(0, 8)}${String(d).padStart(2, "0")} ${String(h).padStart(2, "0")}`;
        if (k.slice(0, 10) < von || k.slice(0, 10) > bis) continue;
        const z = punkte.get(k) || { t: `${k}:00` };
        z[md.key] = summe > 0 ? roh(k) * faktor : E / stunden;
        punkte.set(k, z);
      }
    }
    monate.push(info);
  }
  return { geschaetzt: true, quelle: "Monatsenergie der Pressenzähler + Palettenprotokoll (Paletten je Stunde)", von, bis,
    modelle: modelle.map(({ key, name, a, b, r2, monate: n, methode }) => ({ key, name, grundanteilKwhMonat: a, kwhJeTonne: b, r2, monate: n, methode })),
    monate, punkte: [...punkte.values()].sort((x, y) => x.t.localeCompare(y.t)) };
}));
// énergie par matière (SORTE) ou fournisseur : énergie mensuelle des presses (SEUWerte) répartie selon le temps de pressage des palettes
const MATERIAL_ZAEHLER = { 1001: "P1_Verbrauch", 1002: "P2_Verbrauch" };
async function materialEnergie(jahr, monat, gruppe) {
  const schluessel = `mat|${jahr}|${monat || 0}|${gruppe}`, c = BETRIEB_CACHE.get(schluessel);
  if (c && Date.now() - c.zeit < 600000) return c.wert;
  const q = (await pool()).request().input("jahr", sql.Int, jahr).input("monat", sql.Int, monat || 0);
  const r = await q.query(`
    SELECT MONTH(TIMESTAMP_PALETTE_END) AS Monat, ID_MASCHINE AS Maschine,
           LTRIM(RTRIM(ISNULL(CONVERT(nvarchar(200), SORTE), ''))) AS Sorte, LTRIM(RTRIM(ISNULL(CONVERT(nvarchar(200), LIEFERANT), ''))) AS Lieferant,
           COUNT(*) AS Paletten, SUM(TRY_CONVERT(float, MENGE)) AS kg,
           SUM(CASE WHEN DATEDIFF(second, TIMESTAMP_PALETTE_BEGIN, TIMESTAMP_PALETTE_END) BETWEEN 1 AND 14400 THEN DATEDIFF(second, TIMESTAMP_PALETTE_BEGIN, TIMESTAMP_PALETTE_END) END) AS Sekunden,
           SUM(CASE WHEN DATEDIFF(second, TIMESTAMP_PALETTE_BEGIN, TIMESTAMP_PALETTE_END) BETWEEN 1 AND 14400 THEN 1 ELSE 0 END) AS MitZeit
    FROM dbo.TagesberichtProduktion
    WHERE YEAR(TIMESTAMP_PALETTE_END) = @jahr AND (@monat = 0 OR MONTH(TIMESTAMP_PALETTE_END) = @monat)
    GROUP BY MONTH(TIMESTAMP_PALETTE_END), ID_MASCHINE, LTRIM(RTRIM(ISNULL(CONVERT(nvarchar(200), SORTE), ''))), LTRIM(RTRIM(ISNULL(CONVERT(nvarchar(200), LIEFERANT), '')))`);
  const wert = materialAuswerten(r.recordset.map(x => ({ monat: x.Monat, maschine: x.Maschine, sorte: x.Sorte, lieferant: x.Lieferant, paletten: x.Paletten, kg: x.kg || 0, sekunden: x.Sekunden || 0, mitZeit: x.MitZeit || 0 })),
    (await energie(jahr)).aktuell, jahr, monat, gruppe);
  BETRIEB_CACHE.set(schluessel, { zeit: Date.now(), wert });
  return wert;
}
function materialAuswerten(zeilen, seu, jahr, monat, gruppe) {
  const proGruppe = new Map(), methode = { presszeit: 0, gewicht: 0 }; let ohneZuordnung = 0;
  const schluessel = (z) => (gruppe === "lieferant" ? z.lieferant : z.sorte) || "(ohne Angabe)";
  const g = (k) => { if (!proGruppe.has(k)) proGruppe.set(k, { name: k, paletten: 0, tonnen: 0, tonnenMitZaehler: 0, kwh: 0, presszeitH: 0, maschinen: new Set() }); return proGruppe.get(k); };
  for (const z of zeilen) { const x = g(schluessel(z)); x.paletten += z.paletten; x.tonnen += z.kg / 1000; x.presszeitH += z.sekunden / 3600; x.maschinen.add(maschinenName(z.maschine)); if (MATERIAL_ZAEHLER[z.maschine]) x.tonnenMitZaehler += z.kg / 1000; }
  // répartition de l'énergie par machine et par mois
  for (const [id, spalte] of Object.entries(MATERIAL_ZAEHLER)) {
    for (const zeile of seu || []) {
      if (monat && zeile.Monat !== monat) continue;
      const E = Number(zeile[spalte]) || 0; if (!E) continue;
      const teil = zeilen.filter(z => z.maschine === Number(id) && z.monat === zeile.Monat);
      const pal = teil.reduce((s, z) => s + z.paletten, 0), mitZeit = teil.reduce((s, z) => s + z.mitZeit, 0), sek = teil.reduce((s, z) => s + z.sekunden, 0), kg = teil.reduce((s, z) => s + z.kg, 0);
      if (!pal) { ohneZuordnung += E; continue; }
      const nachZeit = sek > 0 && mitZeit >= pal * 0.8; methode[nachZeit ? "presszeit" : "gewicht"]++;
      for (const z of teil) g(schluessel(z)).kwh += E * (nachZeit ? z.sekunden / sek : kg ? z.kg / kg : z.paletten / pal);
    }
  }
  const liste = [...proGruppe.values()].map(x => ({ ...x, maschinen: [...x.maschinen], kwhT: x.tonnenMitZaehler ? x.kwh / x.tonnenMitZaehler : null, kgJePalette: x.paletten ? (x.tonnen * 1000) / x.paletten : null }))
    .sort((a, b) => b.kwh - a.kwh || b.tonnen - a.tonnen);
  const summeKwh = liste.reduce((s, x) => s + x.kwh, 0);
  liste.forEach(x => { x.anteil = summeKwh ? x.kwh / summeKwh : 0; });
  return { quelle: "Palettenprotokoll + Anlagenzähler", jahr, monat: monat || null, gruppe, zeilen: liste, summeKwh, summeTonnen: liste.reduce((s, x) => s + x.tonnen, 0), methode, ohneZuordnungKwh: ohneZuordnung };
}
app.get("/api/produktion/material", route((req) => {
  const monat = Number(req.query.monat) || 0;
  if (monat < 0 || monat > 12) throw fehler400("Ungültiger Monat.");
  return materialEnergie(jahrAus(req), monat, req.query.gruppe === "lieferant" ? "lieferant" : "sorte");
}));
// ---------------------------------------------------------------------
// Blindleistung : séries de puissance réactive trouvées automatiquement dans le Lastgang ; rien n'est estimé sans mesure
// ---------------------------------------------------------------------
const R_BLIND = /blind|kvar|varh|reaktiv|reactive|(^|_)q(_|\d|$)/i, R_COSPHI = /cos.?phi|cosφ|leistungsfaktor|power.?factor|(^|_)pf(_|$)/i;
const blindArt = (spalte) => (R_COSPHI.test(spalte) ? "cosphi" : /kvarh|varh|arbeit|energie/i.test(spalte) ? "arbeit" : "leistung");
app.get("/api/blind", route(async (req) => {
  const tag = /^\d{4}-\d{2}-\d{2}$/, von = String(req.query.von || ""), bis = String(req.query.bis || "");
  if (!tag.test(von) || !tag.test(bis)) throw fehler400("Ungültiger Zeitraum.");
  const q = await lastQuellen(), alle = q.reihen;
  const kand = alle.filter(r => R_BLIND.test(r.wert) || R_COSPHI.test(r.wert));
  const gesucht = ["Blindarbeit", "kvarh / varh", "Blindleistung", "kvar", "Q", "cos φ", "Leistungsfaktor"];
  if (!kand.length) return { gefunden: false, gesucht, reihenGeprueft: alle.length, tabellenGeprueft: q.geprueft?.length ?? null };
  const blind = kand.find(r => blindArt(r.wert) === "arbeit") || kand.find(r => blindArt(r.wert) === "leistung") || null;
  const cos = kand.find(r => blindArt(r.wert) === "cosphi") || null;
  const basis = blind || cos;
  const gruppe = basis.gruppe && basis.gruppenWerte?.length ? (req.query.gruppe && basis.gruppenWerte.includes(req.query.gruppe) ? req.query.gruppe : basis.gruppenWerte[0]) : null;
  // puissance active de la même table (et du même groupe)
  const wirkR = alle.filter(r => r.tabelle === basis.tabelle && !kand.includes(r) && (r.art === "arbeit" || r.art === "leistung") && r.gruppe === basis.gruppe);
  const wirk = wirkR.find(r => r.art === (blind ? blindArt(blind.wert) : "leistung")) || wirkR[0] || null;
  const [db, dw, dc] = await Promise.all([blind ? lastDaten(blind.id, gruppe, von, bis) : null, wirk ? lastDaten(wirk.id, gruppe, von, bis) : null, cos && !blind ? lastDaten(cos.id, gruppe, von, bis) : null]);
  const ziel = 0.95, tanZiel = Math.tan(Math.acos(ziel)), preis = einstellungenLesen().blind?.preis ?? null;
  const ergebnis = { gefunden: true, gruppe, gruppen: basis.gruppenWerte || [], preis, ziel,
    reihe: { tabelle: basis.tabelle.replace(/^dbo\./, ""), spalte: basis.wert, art: blindArt(basis.wert) }, wirk: wirk ? { tabelle: wirk.tabelle.replace(/^dbo\./, ""), spalte: wirk.wert } : null };
  if (!blind) {   // seulement le cos φ mesuré
    const w = (dc?.punkte || []).map(x => x.p).filter(v => v != null && v > 0 && v <= 1);
    ergebnis.nurCosPhi = true;
    ergebnis.gesamt = w.length ? { cosMittel: w.reduce((a, b) => a + b, 0) / w.length, cosMin: Math.min(...w), anteilUnter09: w.filter(v => v < 0.9).length / w.length, intervalle: w.length } : null;
    return ergebnis;
  }
  const h = db.raster / 60, energie = (x) => (x.e != null ? x.e : x.p != null ? x.p * h : null);
  const wirkVon = new Map((dw?.punkte || []).map(x => [x.t, x]));
  const monate = new Map(), qcBedarf = [];
  let unter09 = 0, n = 0;
  for (const x of db.punkte) {
    const qv = energie(x); if (qv == null) continue;
    const w = wirkVon.get(x.t), pv = w ? energie(w) : null;
    const m = x.t.slice(0, 7), z = monate.get(m) || { monat: m, wirk: 0, blind: 0, mitWirk: true };
    z.blind += Math.abs(qv); if (pv != null) z.wirk += pv; else z.mitWirk = false; monate.set(m, z);
    if (pv != null && pv > 0) {
      n++; const c = pv / Math.sqrt(pv * pv + qv * qv); if (c < 0.9) unter09++;
      const bedarf = (Math.abs(qv) - pv * tanZiel) / h; if (bedarf > 0) qcBedarf.push(bedarf);   // kvar nécessaires dans cet intervalle
    }
  }
  const liste = [...monate.values()].map(z => {
    const cosPhi = z.wirk > 0 ? z.wirk / Math.sqrt(z.wirk ** 2 + z.blind ** 2) : null, frei = z.wirk * 0.5, ueber = wirk ? Math.max(0, z.blind - frei) : null;
    return { ...z, cosPhi, freimenge: wirk ? frei : null, abrechenbar: ueber, kosten: ueber != null && preis != null ? ueber * preis : null };
  });
  const summe = (f) => liste.reduce((s, z) => s + (z[f] || 0), 0);
  const W = summe("wirk"), B = summe("blind");
  qcBedarf.sort((a, b) => a - b);
  const p95 = qcBedarf.length ? qcBedarf[Math.min(qcBedarf.length - 1, Math.floor(qcBedarf.length * 0.95))] : 0;
  ergebnis.monate = liste;
  ergebnis.gesamt = { wirk: wirk ? W : null, blind: B, cosPhi: wirk && W > 0 ? W / Math.sqrt(W * W + B * B) : null, abrechenbar: wirk ? summe("abrechenbar") : null,
    kosten: wirk && preis != null ? summe("kosten") : null, anteilUnter09: n ? unter09 / n : null, intervalle: n };
  ergebnis.kompensation = wirk ? { kvar: p95 > 0 ? Math.ceil(p95 / 5) * 5 : 0, basis: "95 % der Viertelstunden erreichen damit cos φ 0,95" } : null;
  return ergebnis;
}));
// budget énergie par année et par vecteur (€)
app.put("/api/einstellungen/last-ausblenden", (req, res) => {
  try {
    nurAdmin(req);
    const liste = (v) => [...new Set([].concat(v || []).map(x => String(x).slice(0, 200)))].slice(0, 500);
    const alle = einstellungenLesen(), alt = alle.lastAusgeblendet ?? null;
    alle.lastAusgeblendet = { tabellen: liste(req.body?.tabellen), reihen: liste(req.body?.reihen) }; einstellungenSchreiben(alle);
    protokoll({ aktion: "LASTGANG MESSREIHEN AUSGEBLENDET", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: alle.lastAusgeblendet });
    res.json(alle.lastAusgeblendet);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/einstellungen/budget", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const jahr = Number(req.body?.jahr);
    if (!Number.isInteger(jahr) || jahr < 2000 || jahr > 2100) throw fehler400("Ungültiges Jahr.");
    const betraege = {};
    for (const [k, v] of Object.entries(req.body?.betraege || {}).slice(0, 30)) {
      if (v == null || v === "") continue;
      const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 1e9) throw fehler400(`Ungültiger Betrag für ${String(k).slice(0, 40)}.`);
      betraege[String(k).slice(0, 60)] = Math.round(n);
    }
    const alle = einstellungenLesen(), alt = alle.budget?.[jahr] ?? null;
    alle.budget = { ...(alle.budget || {}), [jahr]: betraege }; einstellungenSchreiben(alle);
    protokoll({ aktion: "BUDGET", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: { jahr, betraege } });
    res.json(alle.budget[jahr]);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/einstellungen/blind", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const v = req.body?.preis, preis = v == null || v === "" ? null : Number(v);
    if (preis != null && (!Number.isFinite(preis) || preis < 0 || preis > 1)) throw fehler400("Ungültiger Preis (€/kvarh).");
    const alle = einstellungenLesen(), alt = alle.blind ?? null;
    alle.blind = { preis }; einstellungenSchreiben(alle);
    protokoll({ aktion: "EINSTELLUNGEN BLINDARBEIT", wer: req.benutzer.login, tabelle: "einstellungen.json", alt, neu: alle.blind });
    res.json(alle.blind);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// ---------------------------------------------------------------------
// 5h. Compteurs : arbre (compteur principal → sous-compteurs), bilan, compteurs virtuels, relevés manuels
//   daten/zaehler.json : { zaehler: [...], ablesungen: [...] }
//   Source d'un compteur : « seu » (installation des données énergie), « reihe » (série de mesures trouvée dans la base),
//   « manuell » (relevés saisis, par ex. sur le téléphone via le code QR), « formel » (compteur virtuel, ex. Haupt - P1 - P2)
//   Lire et saisir un relevé : tout utilisateur connecté. Créer, modifier, supprimer : bearbeiter / admin.
// ---------------------------------------------------------------------
const ZAEHLER_DATEI = path.join(DATEN, "zaehler.json");
const Z_QUELLEN = ["manuell", "seu", "reihe", "formel"];
function zaehlerLesen() {
  try { const d = JSON.parse(fs.readFileSync(ZAEHLER_DATEI, "utf8")); return { zaehler: d.zaehler || [], ablesungen: d.ablesungen || [] }; }
  catch (err) { if (err.code === "ENOENT") return { zaehler: [], ablesungen: [] }; throw new Error(`zaehler.json ist beschädigt: ${err.message}`); }
}
function zaehlerSchreiben(d) {
  const tmp = ZAEHLER_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), "utf8");
  fs.renameSync(tmp, ZAEHLER_DATEI);
}

// formule d'un compteur virtuel : codes de compteurs, nombres, + - * / et parenthèses (sans eval)
function formelZerlegen(text) {
  const t = String(text || "").match(/\s*([A-Za-z][A-Za-z0-9_]*|\d+(?:[.,]\d+)?|[-+*/()])\s*/gy);
  if (!t || t.join("").replace(/\s/g, "") !== String(text).replace(/\s/g, "")) throw fehler400("Formel: nur Zählercodes, Zahlen, + - * / und Klammern sind erlaubt.");
  const tok = t.map(x => x.trim());
  let i = 0;
  const ausdruck = () => { let l = term(); while (tok[i] === "+" || tok[i] === "-") { const op = tok[i++]; l = { op, l, r: term() }; } return l; };
  const term = () => { let l = faktor(); while (tok[i] === "*" || tok[i] === "/") { const op = tok[i++]; l = { op, l, r: faktor() }; } return l; };
  const faktor = () => {
    const x = tok[i++];
    if (x === "(") { const e = ausdruck(); if (tok[i++] !== ")") throw fehler400("Formel: Klammer nicht geschlossen."); return e; }
    if (x === "-") return { op: "-", l: { zahl: 0 }, r: faktor() };
    if (x != null && /^\d/.test(x)) return { zahl: Number(x.replace(",", ".")) };
    if (x != null && /^[A-Za-z]/.test(x)) return { code: x };
    throw fehler400("Formel ist unvollständig.");
  };
  const baum = ausdruck();
  if (i !== tok.length) throw fehler400("Formel: unerwartetes Zeichen.");
  return baum;
}
const formelCodes = (b, out = new Set()) => { if (b.code) out.add(b.code); if (b.l) formelCodes(b.l, out); if (b.r) formelCodes(b.r, out); return out; };
const formelRechnen = (b, wert) => {
  if (b.zahl != null) return b.zahl;
  if (b.code) return wert(b.code);
  const l = formelRechnen(b.l, wert), r = formelRechnen(b.r, wert);
  if (l == null || r == null) return null;
  return b.op === "+" ? l + r : b.op === "-" ? l - r : b.op === "*" ? l * r : r === 0 ? null : l / r;
};

function zaehlerPruefen(liste) {
  if (!Array.isArray(liste) || liste.length > 300) throw fehler400("Ungültige Zählerliste (höchstens 300).");
  const text = (v, max) => (v == null ? "" : String(v).trim().slice(0, max));
  const ids = new Set(), codes = new Set();
  const neu = liste.map((z, i) => {
    const id = String(z?.id || "").replace(/[^a-z0-9-]/gi, "").slice(0, 40) || `z${Date.now().toString(36)}${i}`;
    if (ids.has(id)) throw fehler400("Doppelte Zähler-Kennung."); ids.add(id);
    const name = text(z.name, 80); if (!name) throw fehler400(`Zähler ${i + 1}: bitte einen Namen eingeben.`);
    const kurz = text(z.kurz, 20);
    if (!/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(kurz)) throw fehler400(`${name}: Kurzzeichen mit Buchstabe beginnen, nur Buchstaben, Ziffern und _ (z. B. HZ1).`);
    if (codes.has(kurz.toLowerCase())) throw fehler400(`Kurzzeichen „${kurz}“ ist doppelt.`); codes.add(kurz.toLowerCase());
    const quelle = Z_QUELLEN.includes(z.quelle) ? z.quelle : "manuell";
    const e = { id, name, kurz, einheit: text(z.einheit, 12) || "kWh", traeger: text(z.traeger, 40) || null, eltern: z.eltern || null, anlage: z.anlage || null, quelle,
                seu: null, reihe: null, gruppe: null, formel: null };
    if (quelle === "seu") { if (!SEU_DEF_SERVER.includes(z.seu)) throw fehler400(`${name}: bitte die Anlage wählen.`); e.seu = z.seu; }
    if (quelle === "reihe") { e.reihe = text(z.reihe, 20); if (!e.reihe) throw fehler400(`${name}: bitte die Messreihe wählen.`); e.gruppe = z.gruppe == null ? null : text(z.gruppe, 200); }
    if (quelle === "formel") { e.formel = text(z.formel, 300); formelZerlegen(e.formel); }
    return e;
  });
  const nachCode = new Map(neu.map(z => [z.kurz.toLowerCase(), z]));
  for (const z of neu) {
    if (z.eltern && !neu.some(x => x.id === z.eltern)) z.eltern = null;
    for (let p = z.eltern, n = 0; p; p = neu.find(x => x.id === p)?.eltern, n++) if (p === z.id || n > 50) throw fehler400(`${z.name}: der übergeordnete Zähler ergibt einen Kreis.`);
    if (z.formel) for (const c of formelCodes(formelZerlegen(z.formel))) {
      if (!nachCode.has(c.toLowerCase())) throw fehler400(`${z.name}: Zähler „${c}“ in der Formel gibt es nicht.`);
    }
  }
  // formules sans boucle
  const besucht = new Map();
  const tiefe = (z) => {
    if (besucht.get(z.id) === 1) throw fehler400(`${z.name}: die Formeln verweisen im Kreis aufeinander.`);
    if (besucht.get(z.id) === 2 || !z.formel) return; besucht.set(z.id, 1);
    for (const c of formelCodes(formelZerlegen(z.formel))) tiefe(nachCode.get(c.toLowerCase()));
    besucht.set(z.id, 2);
  };
  neu.forEach(tiefe);
  return neu;
}
const SEU_DEF_SERVER = ["P1", "P2", "UB", "ME"];
const SEU_SPALTE = { P1: "P1_Verbrauch", P2: "P2_Verbrauch", UB: "UB_Verbrauch", ME: "ME_Verbrauch" };

// relevés cumulés → consommation par mois (interpolation linéaire aux limites des mois)
function monateAusAblesungen(ab, jahr) {
  const p = ab.map(a => ({ t: new Date(a.zeit).getTime(), s: a.stand })).sort((x, y) => x.t - y.t);
  const stand = (t) => {
    if (!p.length || t < p[0].t || t > p.at(-1).t) return null;
    for (let i = 1; i < p.length; i++) if (t <= p[i].t) { const a = p[i - 1], b = p[i]; return b.t === a.t ? b.s : a.s + ((b.s - a.s) * (t - a.t)) / (b.t - a.t); }
    return p[0].s;
  };
  return Array.from({ length: 12 }, (_, m) => {
    const a = stand(new Date(jahr, m, 1).getTime()), b = stand(new Date(jahr, m + 1, 1).getTime());
    return a == null || b == null || b < a ? null : b - a;
  });
}

async function zaehlerWerte(jahr) {
  const { zaehler, ablesungen } = zaehlerLesen();
  const werte = {}, leer = () => Array(12).fill(null);
  let energieDaten = null;
  for (const z of zaehler.filter(x => x.quelle !== "formel")) {
    try {
      if (z.quelle === "seu") {
        energieDaten ||= await energie(jahr);
        const m = leer(); for (const r of energieDaten.aktuell) m[r.Monat - 1] = Number(r[SEU_SPALTE[z.seu]]) || 0;
        werte[z.id] = { monate: m };
      } else if (z.quelle === "reihe") {
        const bisHeute = new Date().toLocaleDateString("sv-SE"), ende = `${jahr}-12-31` < bisHeute ? `${jahr}-12-31` : bisHeute;
        const d = await lastDaten(z.reihe, z.gruppe, `${jahr}-01-01`, ende < `${jahr}-01-01` ? `${jahr}-01-01` : ende);
        if (d.reihe.art === "messwert") throw new Error("Die Messreihe enthält keine Energiegröße.");
        const m = leer(); for (const x of d.punkte) if (x.e != null) { const i = Number(x.t.slice(5, 7)) - 1; m[i] = (m[i] || 0) + x.e; }
        werte[z.id] = { monate: m };
      } else werte[z.id] = { monate: monateAusAblesungen(ablesungen.filter(a => a.zaehler === z.id), jahr) };
    } catch (err) { werte[z.id] = { monate: leer(), fehler: err.message }; }
  }
  const nachCode = new Map(zaehler.map(z => [z.kurz.toLowerCase(), z]));
  const rechne = (z) => {
    if (werte[z.id]) return werte[z.id];
    const baum = formelZerlegen(z.formel);
    werte[z.id] = { monate: Array.from({ length: 12 }, (_, i) => formelRechnen(baum, c => rechne(nachCode.get(c.toLowerCase())).monate[i])) };
    return werte[z.id];
  };
  zaehler.forEach(rechne);
  return werte;
}

// ---------------------------------------------------------------------
// 5i. ISO 50001 : exigences (état, preuve, constat), politique énergétique, objectifs, documents, revue de direction
//   daten/iso50001.json ; lecture pour tous, modification bearbeiter / admin
// ---------------------------------------------------------------------
const ISO_DATEI = path.join(DATEN, "iso50001.json");
const ISO_LEER = { anforderungen: {}, politik: { text: "", freigabe: null, von: null }, ziele: [], dokumente: [], review: { datum: null, teilnehmer: "", ergebnisse: "" } };
function isoLesen() {
  try { return { ...ISO_LEER, ...JSON.parse(fs.readFileSync(ISO_DATEI, "utf8")) }; }
  catch (err) { if (err.code === "ENOENT") return structuredClone(ISO_LEER); throw new Error(`iso50001.json ist beschädigt: ${err.message}`); }
}
function isoPruefen(d) {
  const t = (v, n) => (v == null ? "" : String(v).slice(0, n));
  const datum = (v) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const anf = {};
  for (const [k, v] of Object.entries(d?.anforderungen || {}).slice(0, 60)) {
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(k)) continue;
    anf[k] = { status: ["offen", "teilweise", "erfuellt", "nicht_relevant"].includes(v?.status) ? v.status : "offen",
               feststellung: t(v?.feststellung, 2000), verantwortlich: t(v?.verantwortlich, 80), geprueft: datum(v?.geprueft) };
  }
  const liste = (l, max, fn) => (Array.isArray(l) ? l.slice(0, max).map(fn) : []);
  return {
    anforderungen: anf,
    politik: { text: t(d?.politik?.text, 8000), freigabe: datum(d?.politik?.freigabe), von: t(d?.politik?.von, 80) || null },
    ziele: liste(d?.ziele, 100, z => ({ id: t(z.id, 40) || crypto.randomUUID(), titel: t(z.titel, 200), kennzahl: t(z.kennzahl, 100), basis: t(z.basis, 40),
      ziel: t(z.ziel, 40), einheit: t(z.einheit, 20), termin: datum(z.termin), verantwortlich: t(z.verantwortlich, 80),
      status: ["geplant", "laeuft", "erreicht", "verfehlt"].includes(z.status) ? z.status : "geplant" })),
    dokumente: liste(d?.dokumente, 300, x => ({ id: t(x.id, 40) || crypto.randomUUID(), titel: t(x.titel, 200), kapitel: t(x.kapitel, 10), version: t(x.version, 20),
      verantwortlich: t(x.verantwortlich, 80), gueltigBis: datum(x.gueltigBis), ort: t(x.ort, 500) })),
    review: { datum: datum(d?.review?.datum), teilnehmer: t(d?.review?.teilnehmer, 1000), ergebnisse: t(d?.review?.ergebnisse, 8000) }
  };
}
// ---------------------------------------------------------------------
// 5j. Änderungsprotokoll : qui a modifié quoi et quand (aenderungen.log), avec filtres, pour bearbeiter / admin
//     les 20 derniers Mo du fichier au plus ; les entrées les plus récentes d'abord
// ---------------------------------------------------------------------
app.get("/api/aenderungen", route((req) => {
  if (!darfSchreiben(req)) throw fehler400("Das Änderungsprotokoll ist Bearbeitern und Administratoren vorbehalten.", 403);
  return aenderungenLesen(req.query);
}));
app.get("/api/iso", route((req) => ({ ...isoLesen(), darf: darfSchreiben(req) })));
app.put("/api/iso", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const neu = isoPruefen(req.body);
    const tmp = ISO_DATEI + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(neu, null, 2), "utf8"); fs.renameSync(tmp, ISO_DATEI);
    protokoll({ aktion: "ISO 50001 ÄNDERN", wer: req.benutzer.login, tabelle: "iso50001.json", neu: { ziele: neu.ziele.length, dokumente: neu.dokumente.length } });
    res.json(neu);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

app.get("/api/zaehler", route(async (req) => {
  const jahr = jahrAus(req), d = zaehlerLesen();
  return { zaehler: d.zaehler, ablesungen: d.ablesungen, werte: await zaehlerWerte(jahr), darf: darfSchreiben(req) };
}));
app.put("/api/zaehler", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const d = zaehlerLesen(), neu = zaehlerPruefen(req.body?.zaehler);
    const ids = new Set(neu.map(z => z.id));
    zaehlerSchreiben({ zaehler: neu, ablesungen: d.ablesungen.filter(a => ids.has(a.zaehler)) });
    protokoll({ aktion: "ZÄHLER ÄNDERN", wer: req.benutzer.login, tabelle: "zaehler.json", neu: { anzahl: neu.length } });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/zaehler/:id/ablesung", (req, res) => {
  try {
    const d = zaehlerLesen(), z = d.zaehler.find(x => x.id === req.params.id);
    if (!z) throw fehler400("Zähler nicht gefunden.", 404);
    if (z.quelle !== "manuell") throw fehler400("Für diesen Zähler werden die Werte automatisch erfasst.");
    const zeit = new Date(req.body?.zeit || Date.now()), stand = Number(req.body?.stand);
    if (isNaN(zeit) || zeit > Date.now() + 5 * 60000) throw fehler400("Ungültiger Zeitpunkt.");
    if (!Number.isFinite(stand) || stand < 0) throw fehler400("Bitte einen gültigen Zählerstand eingeben.");
    const vorher = d.ablesungen.filter(a => a.zaehler === z.id && new Date(a.zeit) < zeit).sort((a, b) => b.zeit.localeCompare(a.zeit))[0];
    if (vorher && stand < vorher.stand && !req.body?.wechsel) throw fehler400(`Der Stand ist kleiner als die letzte Ablesung (${vorher.stand}). Bei einem Zählertausch bitte „Zählerwechsel“ ankreuzen.`);
    const a = { id: crypto.randomUUID(), zaehler: z.id, zeit: zeit.toISOString(), stand, notiz: String(req.body?.notiz || "").slice(0, 300) || null, wer: req.benutzer.name, wechsel: !!req.body?.wechsel };
    d.ablesungen.push(a); zaehlerSchreiben(d);
    protokoll({ aktion: "ZÄHLERABLESUNG", wer: req.benutzer.login, tabelle: "zaehler.json", neu: { zaehler: z.name, stand } });
    res.json(a);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/zaehler/:id/ablesung/:aid", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const d = zaehlerLesen(), alt = d.ablesungen.find(a => a.id === req.params.aid && a.zaehler === req.params.id);
    if (!alt) throw fehler400("Ablesung nicht gefunden.", 404);
    d.ablesungen = d.ablesungen.filter(a => a !== alt); zaehlerSchreiben(d);
    protokoll({ aktion: "ZÄHLERABLESUNG LÖSCHEN", wer: req.benutzer.login, tabelle: "zaehler.json", alt });
    res.json({ geloescht: 1 });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});


// ---------------------------------------------------------------------
// E-mails automatiques
//   SMTP_HOST, SMTP_PORT (587), SMTP_SECURE (false ; true pour le port 465), SMTP_USER, SMTP_PASS
//   MAIL_FROM   expéditeur, ex. "MRS Produktion <produktion@firma.de>"
//   APP_URL     adresse de l'application pour les liens, ex. http://srv-produktion:3000
//   MAIL_STUNDE heure d'envoi (défaut 7) : rapport du lundi + rappels d'échéances
// Abonnements par personne (benutzer.json) : woche (lundi), kritisch (immédiat), fristen (échéances)
// ---------------------------------------------------------------------
const SMTP = { host: env("SMTP_HOST", ""), port: parseInt(env("SMTP_PORT", "587"), 10), secure: oui(env("SMTP_SECURE", "false")),
               user: env("SMTP_USER", ""), pass: env("SMTP_PASS", "") };
const MAIL_FROM = env("MAIL_FROM", SMTP.user || `${APP_NAME} <noreply@localhost>`);
const APP_URL = env("APP_URL", `http://localhost:${PORT}`).replace(/\/$/, "");
const MAIL_STUNDE = Math.min(23, Math.max(0, parseInt(env("MAIL_STUNDE", "7"), 10) || 7));
const mailer = SMTP.host ? nodemailer.createTransport({
  host: SMTP.host, port: SMTP.port, secure: SMTP.secure,
  auth: SMTP.user ? { user: SMTP.user, pass: SMTP.pass } : undefined,
  tls: { rejectUnauthorized: !oui(env("SMTP_ZERTIFIKAT_IGNORIEREN", "false")) }
}) : null;
const BENACHRICHTIGUNG_DATEI = path.join(DATEN, "benachrichtigungen.json");
const MAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function zustandLesen() {
  try { return JSON.parse(fs.readFileSync(BENACHRICHTIGUNG_DATEI, "utf8")); }
  catch { return { woche: null, kritisch: {}, fristen: {}, verlauf: [], ersterLauf: true }; }
}
function zustandSchreiben(z) {
  z.verlauf = (z.verlauf || []).slice(0, 100);
  const tmp = BENACHRICHTIGUNG_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(z, null, 2), "utf8");
  fs.renameSync(tmp, BENACHRICHTIGUNG_DATEI);
}
const abonnenten = (art) => benutzerLesen().filter(b => b.aktiv !== false && b.email && b.abo?.[art]).map(b => b.email);

const MRS_LOGO_PNG = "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";   // logo officiel MRS pour l'en-tête des e-mails
async function mailSenden(an, betreff, html, text, art = "info", anhaenge = []) {
  if (!mailer) throw fehler400("E-Mail ist nicht eingerichtet (SMTP_HOST in .env).", 503);
  const liste = [...new Set([].concat(an).filter(Boolean))];
  if (!liste.length) return { an: [] };
  const z = zustandLesen();
  try {
    // une adresse par e-mail : personne ne voit les adresses des autres
    const logo = String(html || "").includes("cid:mrs-logo") ? [{ filename: "mrs-logo.png", content: Buffer.from(MRS_LOGO_PNG, "base64"), cid: "mrs-logo" }] : [];
    for (const a of liste) await mailer.sendMail({ from: MAIL_FROM, to: a, subject: betreff, html, text, attachments: [...logo, ...anhaenge] });
    z.verlauf.unshift({ zeit: new Date().toISOString(), art, betreff, an: liste, ok: true });
    console.log(`[E-Mail] ${art}: „${betreff}“ an ${liste.join(", ")}`);
  } catch (err) {
    z.verlauf.unshift({ zeit: new Date().toISOString(), art, betreff, an: liste, ok: false, fehler: err.message });
    console.error(`[E-Mail] ${art} fehlgeschlagen:`, err.message);
    zustandSchreiben(z);
    throw fehler400(`E-Mail konnte nicht gesendet werden: ${err.message}`, 502);
  }
  zustandSchreiben(z);
  return { an: liste };
}

// --- état actuel, calculé avec les mêmes fonctions que l'interface (rechnen.js) ---
async function lageBerechnen() {
  const pj = await jahre();
  const jahr = pj[0];
  const k = jahr ? berechne(await produktion(jahr)) : null;
  const ej = await energieJahre();
  const eJahr = ej.includes(jahr) ? jahr : ej[0];
  const einst = einstellungenLesen().energie || {};
  let en = { kpi: null, daten: null, einst, basisJahr: null, prognose: null };
  if (eJahr) {
    const basisJahr = einst.basisJahr && einst.basisJahr < eJahr ? einst.basisJahr : eJahr - 1;
    const [d, b] = await Promise.all([energie(eJahr), energie(basisJahr)]);
    const kpi = d.aktuell.length ? energieKennzahlen(d.aktuell, b.aktuell, einst) : null;
    en = { kpi, daten: d, einst, basisJahr, prognose: kpi ? prognoseBerechnen(kpi, d.aktuell, d.vorjahr, b.aktuell, einst) : null };
  }
  const massnahmen = massnahmenLesen();
  const warnungen = [...warnungenBerechnen(en, massnahmen, eJahr || jahr), ...abschaumWarnungen(k)];
  const kommentare = kommentareLesen();
  const letzterKommentar = Object.keys(kommentare).sort().at(-1);
  return { jahr, eJahr, k, en, massnahmen, warnungen, kommentar: letzterKommentar ? { monat: letzterKommentar, ...kommentare[letzterKommentar] } : null };
}
const warnSchluessel = (w) => `${w.kategorie}|${w.anlage}|${w.monat ?? 0}|${w.titel}`;

// --- mise en page des e-mails (HTML simple, styles en ligne pour Outlook) ---
const esc = (t) => String(t ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function mailRahmen(titel, unterzeile, inhalt, knopf) {
  return `<!doctype html><html lang="de"><body style="margin:0;background:#F2F4F6;font-family:'Segoe UI',Arial,sans-serif;color:#1F2A33">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F2F4F6;padding:24px 0"><tr><td align="center">
<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#14212B;padding:18px 24px;color:#fff"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:#fff;border-radius:8px;padding:4px 8px" valign="middle"><img src="cid:mrs-logo" alt="MRS – Spezialist in Aluminium" height="44" style="display:block;height:44px;width:auto;border:0"></td><td style="padding-left:14px;color:#fff" valign="middle"><b style="font-size:16px">${esc(APP_NAME)}${STANDORT ? ` · ${esc(STANDORT)}` : ""}</b><br><span style="font-size:12px;color:#A9C8DC">Aluminium-Recycling · Energiemanagement nach ISO 50001</span></td></tr></table></td></tr>
<tr><td style="padding:24px 24px 8px"><h1 style="margin:0 0 4px;font-size:22px">${esc(titel)}</h1><div style="font-size:13px;color:#5F6B76">${esc(unterzeile)}</div></td></tr>
<tr><td style="padding:8px 24px 16px;font-size:14px;line-height:1.55">${inhalt}</td></tr>
${knopf ? `<tr><td style="padding:0 24px 24px"><a href="${esc(knopf.url)}" style="display:inline-block;background:#2B5874;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;font-size:14px">${esc(knopf.text)}</a></td></tr>` : ""}
<tr><td style="padding:14px 24px;border-top:1px solid #E6EAEE;font-size:11px;color:#8C99A6">Automatische Nachricht der Anwendung ${esc(APP_NAME)}. Benachrichtigungen ändern: in der Anwendung oben rechts auf Ihren Namen klicken, dann „Benachrichtigungen“.</td></tr>
</table></td></tr></table></body></html>`;
}
const kachel = (titel, wert, unter, farbe = "#1F2A33") => `<td width="25%" valign="top" style="padding:4px"><div style="background:#F4F6F8;border-top:3px solid #2B5874;border-radius:6px;padding:10px 12px">
<div style="font-size:11px;color:#5F6B76">${esc(titel)}</div><div style="font-size:19px;font-weight:700;color:${farbe};margin:2px 0">${esc(wert)}</div><div style="font-size:11px;color:#5F6B76">${esc(unter ?? "")}</div></div></td>`;
const pz = (v) => (v == null ? "" : `${v >= 0 ? "+" : "−"}${prozent(Math.abs(v))}`);
const STUFE_MAIL = { kritisch: ["Kritisch", "#CF4B3B"], warnung: ["Warnung", "#E39A2D"], info: ["Hinweis", "#4F83AA"] };
const liste = (eintraege) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${eintraege.join("")}</table>`;
const zeile = (farbe, titel, text) => `<tr><td style="border-left:4px solid ${farbe};padding:6px 10px;background:#FAFBFC"><b style="font-size:13px">${esc(titel)}</b><br><span style="font-size:12px;color:#5F6B76">${esc(text)}</span></td></tr><tr><td height="6"></td></tr>`;

function wochenbericht(lage, art = { titel: "Wochenbericht", extra: "" }) {
  const { k, en, massnahmen, warnungen, kommentar, jahr } = lage;
  const letzte = k?.aktuell?.filter(r => r.gesamt).at(-1);
  const vj = letzte && k.vorjahr.find(r => r.Monat === letzte.Monat);
  const st = en.kpi?.standort, p = en.prognose?.find(x => x.key === "ST");
  const offen = massnahmen.filter(x => x.status === "geplant" || x.status === "umsetzung"), ueber = offen.filter(istUeberfaellig);
  const wichtig = warnungen.filter(x => x.stufe !== "info");
  const status = p?.status ? { sicher: ["Ziel sicher", "#2F9E8F"], knapp: ["Ziel knapp", "#E39A2D"], verfehlt: ["Ziel verfehlt", "#CF4B3B"] }[p.status] : null;
  let html = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    ${kachel(letzte ? `Produktion ${MONATE[letzte.Monat - 1]}` : "Produktion", letzte ? zahlDE(letzte.gesamt) : "–", vj?.gesamt ? `${pz(letzte.gesamt / vj.gesamt - 1)} ggü. Vorjahr` : "")}
    ${kachel("EnPI Standort", st ? dez(st.enpiAkt, 2) : "–", st?.veraenderung != null ? `${pz(st.veraenderung)} ggü. ${en.basisJahr}` : "", st?.veraenderung != null ? (st.veraenderung <= 0 ? "#2F9E8F" : "#CF4B3B") : undefined)}
    ${kachel("Jahresziel (Prognose)", status ? status[0] : "–", p?.zielJahr ? `EnPI ${dez(p.enpiJahr, 2)} / Ziel ${dez(p.zielJahr, 2)}` : "kein Ziel festgelegt", status?.[1])}
    ${kachel("Maßnahmen", `${offen.length} offen`, ueber.length ? `${ueber.length} überfällig` : "keine überfällig", ueber.length ? "#CF4B3B" : undefined)}
  </tr></table>`;
  if (k?.zeitraum) html += `<p style="margin:16px 0 4px">Seit Jahresbeginn (${esc(k.zeitraum)}) wurden <b>${zahlDE(k.gesamt)}</b> verarbeitet${k.veraenderung != null ? ` (${pz(k.veraenderung)} ggü. Vorjahr)` : ""}.${st?.einsparung != null ? ` Bereinigt um die Menge ergibt sich beim Energieverbrauch ${st.einsparung >= 0 ? `eine Einsparung von <b>${zahlDE(st.einsparung)}</b>` : `ein Mehrverbrauch von <b>${zahlDE(-st.einsparung)}</b>`}.` : ""}</p>`;
  html += `<h3 style="font-size:15px;margin:18px 0 8px">Auffälligkeiten (${wichtig.length})</h3>`;
  html += wichtig.length ? liste(wichtig.slice(0, 8).map(w => zeile(STUFE_MAIL[w.stufe][1], `${STUFE_MAIL[w.stufe][0]}: ${w.titel}`, w.text)))
    + (wichtig.length > 8 ? `<p style="font-size:12px;color:#5F6B76">und ${wichtig.length - 8} weitere in der Anwendung.</p>` : "")
    : `<p style="color:#2F9E8F">Keine Auffälligkeiten.</p>`;
  if (ueber.length || offen.length) {
    const naechste = [...offen].sort((a, b) => (a.frist || "9999").localeCompare(b.frist || "9999")).slice(0, 6);
    html += `<h3 style="font-size:15px;margin:18px 0 8px">Nächste Fristen im Maßnahmenplan</h3>` + liste(naechste.map(x =>
      zeile(istUeberfaellig(x) ? "#CF4B3B" : "#2B5874", x.titel, `${ANLAGE_NAME[x.anlage] ?? x.anlage}${x.verantwortlich ? ` · ${x.verantwortlich}` : ""} · ${x.frist ? `Frist ${datumDE(x.frist)}` : "ohne Frist"}${istUeberfaellig(x) ? " (überfällig)" : ""}`)));
  }
  if (kommentar) {
    const t = kommentar.text.replace(/\*\*/g, "");
    html += `<h3 style="font-size:15px;margin:18px 0 8px">Monatskommentar ${esc(MONATE[Number(kommentar.monat.slice(5)) - 1])} ${esc(kommentar.monat.slice(0, 4))}</h3>
      <div style="background:#F4F6F8;border-left:3px solid #E39A2D;padding:10px 12px;font-size:13px;white-space:pre-line">${esc(t.length > 900 ? `${t.slice(0, 900)} …` : t)}</div>`;
  }
  if (art.extra) html = art.extra + html;
  return { betreff: `${APP_NAME} – ${art.titel}: ${wichtig.filter(w => w.stufe === "kritisch").length ? "⚠ kritische Auffälligkeit · " : ""}${letzte ? `${MONATE[letzte.Monat - 1]} ${jahr}` : jahr}`,
           html: mailRahmen(art.titel, `Stand ${new Date().toLocaleDateString("de-DE")} · Basisjahr Energie ${en.basisJahr ?? "–"}`, html, { text: "Dashboard öffnen", url: `${APP_URL}/#uebersicht` }) };
}


// ⑨ Monatsbericht : le 2 du mois, bilan du mois écoulé (coûts par énergie, € par tonne, CO₂) + contenu du rapport hebdomadaire
const CO2_STANDARD = { strom: 0.380, erdgas: 0.201, gas: 0.201, "heizöl": 0.266, diesel: 2.65, "fernwärme": 0.180, propan: 0.239 };
// valeurs standard : kg CO2 par kWh (diesel : par litre) ; converties avec le pouvoir calorifique quand l'énergie est comptée en m³, l ou kg
const CO2_HEIZWERT = { gas: ["m³", 10.5], "heizöl": ["l", 10.0], propan: ["kg", 12.8] };
function co2Standard(name, einheit) {
  const n = String(name).toLowerCase(), k = Object.keys(CO2_STANDARD).find(x => n.includes(x));
  if (!k) return null;
  if (k === "diesel") return einheit === "l" ? CO2_STANDARD.diesel : ["kWh", "MWh"].includes(einheit) ? CO2_STANDARD.diesel / 9.8 : null;
  if (["kWh", "MWh"].includes(einheit)) return CO2_STANDARD[k];
  const hw = CO2_HEIZWERT[k === "erdgas" ? "gas" : k];
  return hw && hw[0] === einheit ? CO2_STANDARD[k] * hw[1] : null;   // unité inconnue : pas de valeur plutôt qu'un chiffre faux
}
function co2Faktor(name, einheit, eigene) {
  const f = eigene?.[name] ?? co2Standard(name, einheit);
  if (f == null) return null;
  return einheit === "MWh" ? f * 1000 : f;
}
async function monatsbericht(lage) {
  const heute = new Date(), m = heute.getMonth() === 0 ? 12 : heute.getMonth(), j = heute.getMonth() === 0 ? heute.getFullYear() - 1 : heute.getFullYear();
  let extra = "", anhaenge = [];
  try {
    const kd = await kostenDaten(j), faktoren = einstellungenLesen().co2?.faktoren || {};
    // tableau joint (s'ouvre dans Excel) : chaque énergie, chaque mois jusqu'au mois du rapport, coûts et consommation
    const zelle = (v) => (v == null ? "" : String(Math.round(v * 100) / 100).replace(".", ","));
    const kopf = ["Energieträger", "Einheit", ...MONATE.slice(0, m).flatMap(x => [`${x} Verbrauch`, `${x} Kosten €`]), "Summe Verbrauch", "Summe Kosten €"];
    const csv = [kopf, ...kd.traeger.map(t => {
      const w = t.aktuell.slice(0, m);
      return [t.name, t.einheit, ...w.flatMap(x => [zelle(x?.verbrauch), zelle(x?.kosten)]), zelle(w.reduce((s, x) => s + (x?.verbrauch || 0), 0)), zelle(w.reduce((s, x) => s + (x?.kosten || 0), 0))];
    })].map(z => z.map(x => `"${String(x).replace(/"/g, '""')}"`).join(";")).join("\r\n");
    anhaenge = [{ filename: `Energiekosten_${j}-${String(m).padStart(2, "0")}.csv`, content: "\uFEFF" + csv, contentType: "text/csv; charset=utf-8" }];
    const zeilen = kd.traeger.map(t => ({ name: t.name, v: t.aktuell[m - 1]?.verbrauch, k: t.aktuell[m - 1]?.kosten, kv: t.vorjahr[m - 1]?.kosten, e: t.einheit,
      co2: !/strom|fernw/i.test(t.name) && t.aktuell[m - 1]?.verbrauch != null && co2Faktor(t.name, t.einheit, faktoren) != null ? (t.aktuell[m - 1].verbrauch * co2Faktor(t.name, t.einheit, faktoren)) / 1000 : null }))
      .filter(x => x.v != null || x.k != null);
    const summe = zeilen.reduce((s, x) => s + (x.k || 0), 0), summeVj = zeilen.reduce((s, x) => s + (x.kv || 0), 0), co2 = zeilen.reduce((s, x) => s + (x.co2 || 0), 0);
    const menge = kd.produktion.aktuell[m - 1], tonnen = menge ? menge / (kd.mengeEinheit === "t" ? 1 : 1000) : null;
    if (zeilen.length) extra = `<h3 style="font-size:15px;margin:4px 0 8px">Energiekosten ${esc(MONATE[m - 1])} ${j}</h3>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        ${kachel("Energiekosten", `${zahlDE(summe)} €`, summeVj ? `${pz(summe / summeVj - 1)} ggü. Vorjahresmonat` : "")}
        ${kachel("Kosten je Tonne", tonnen ? `${dez(summe / tonnen, 2)} €` : "–", tonnen ? `${zahlDE(tonnen)} t verarbeitet` : "")}
        ${kachel("CO₂", co2 ? `${dez(co2, 1)} t` : "–", "Scope 1 (Brennstoffe)")}
        ${kachel("Energieträger", String(zeilen.length), zeilen.map(x => x.name).slice(0, 3).join(", "))}
      </tr></table>
      ${liste(zeilen.map(x => zeile("#2B5874", `${x.name}: ${x.k != null ? `${zahlDE(x.k)} €` : "ohne Kosten"}`, `${x.v != null ? `${zahlDE(x.v)} ${x.e}` : ""}${x.co2 ? ` · ${dez(x.co2, 1)} t CO₂` : ""}`)))}
      <h3 style="font-size:15px;margin:18px 0 8px">Stand heute</h3>`;
  } catch (err) { console.error("[Monatsbericht]", err.message); }
  try {
    const d = ihLesen(), praefix = `${j}-${String(m).padStart(2, "0")}`, im = (x) => String(x || "").startsWith(praefix);
    const erl = d.auftraege.filter(a => ["erledigt", "abgenommen"].includes(a.status) && im(a.ende) && !a.uebernommen);
    const st = d.stoerungen.filter(x => im(x.gemeldetAm)), offen = d.auftraege.filter(a => IH_OFFEN.includes(a.status));
    const ueber = offen.filter(a => a.faelligAm && a.faelligAm < tagISO());
    const stillstand = st.reduce((s, x) => s + (x.stillstand ? stunden(x.ausfallBeginn || x.gemeldetAm, x.wiederinbetriebnahme || new Date().toISOString()) || 0 : 0), 0);
    const kosten = erl.reduce((s, a) => s + (a.materialkosten || 0) + (a.fremdkosten || 0) + teileKosten(d, a.id), 0);
    if (d.auftraege.length || d.stoerungen.length) extra += `<h3 style="font-size:15px;margin:18px 0 8px">Instandhaltung ${esc(MONATE[m - 1])} ${j}</h3>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        ${kachel("Aufträge erledigt", String(erl.length), erl.length ? `${prozent(erl.filter(a => a.faelligAm && a.ende <= a.faelligAm).length / erl.length)} fristgerecht` : "")}
        ${kachel("Überfällig (heute)", String(ueber.length), `${offen.length} offen`, ueber.length ? "#CF4B3B" : undefined)}
        ${kachel("Störungen", String(st.length), `${dez(stillstand, 1)} h Stillstand`)}
        ${kachel("Instandhaltungskosten", `${zahlDE(kosten)} €`, `${st.filter(x => x.wiederholstoerung).length} Wiederholstörungen`)}
      </tr></table>`;
  } catch (err) { console.error("[Monatsbericht Instandhaltung]", err.message); }
  return { ...wochenbericht(lage, { titel: `Monatsbericht ${MONATE[m - 1]} ${j}`, extra }), anhaenge };
}

const textVersion = (html) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<br\s*\/?>/g, "\n").replace(/<\/(p|tr|h1|h3|div)>/g, "\n").replace(/<[^>]+>/g, "")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/\n\s*\n\s*\n+/g, "\n\n").trim();

// --- contrôle toutes les heures ---
let pruefungLaeuft = false;
async function benachrichtigungenPruefen(erzwingen = false) {
  if (!mailer || pruefungLaeuft) return;
  pruefungLaeuft = true;
  try {
    const z = zustandLesen(), jetzt = new Date();
    const anKritisch = abonnenten("kritisch"), anFristen = abonnenten("fristen"), anWoche = abonnenten("woche"), anMonat = abonnenten("monat");
    if (!anKritisch.length && !anFristen.length && !anWoche.length && !anMonat.length && !erzwingen) return;
    const lage = await lageBerechnen();

    // 1. alertes critiques : immédiatement, une seule fois par alerte
    const kritisch = lage.warnungen.filter(w => w.stufe === "kritisch");
    const neu = kritisch.filter(w => !z.kritisch[warnSchluessel(w)]);
    for (const w of neu) z.kritisch[warnSchluessel(w)] = jetzt.toISOString();
    if (neu.length && anKritisch.length && !z.ersterLauf) {   // au tout premier contrôle, l'existant est seulement noté
      await mailSenden(anKritisch, `${APP_NAME}: ${neu.length === 1 ? neu[0].titel : `${neu.length} kritische Auffälligkeiten`}`,
        mailRahmen("Kritische Auffälligkeit", `Erkannt am ${jetzt.toLocaleString("de-DE")}`,
          liste(neu.map(w => zeile("#CF4B3B", w.titel, w.text))) + `<p style="font-size:13px">Bitte Ursache klären und bei Bedarf eine Maßnahme anlegen.</p>`,
          { text: "Warnungen öffnen", url: `${APP_URL}/#warnungen` }), null, "kritisch");
    }

    // 2. échéances (à l'heure d'envoi) : 7 jours avant et au dépassement, une fois chacun
    if (jetzt.getHours() === MAIL_STUNDE || erzwingen) {
      const heute = new Date().toLocaleDateString("sv-SE");
      const in7 = new Date(Date.now() + 7 * 86400000).toLocaleDateString("sv-SE");
      const faellig = [];
      for (const x of lage.massnahmen.filter(m => (m.status === "geplant" || m.status === "umsetzung") && m.frist)) {
        const stufe = x.frist < heute ? "ueberfaellig" : x.frist <= in7 ? "bald" : null;
        if (stufe && !z.fristen[`${x.id}|${stufe}`]) { faellig.push({ ...x, stufe }); z.fristen[`${x.id}|${stufe}`] = jetzt.toISOString(); }
      }
      if (faellig.length && anFristen.length) {
        await mailSenden(anFristen, `${APP_NAME} – Maßnahmen: ${faellig.filter(x => x.stufe === "ueberfaellig").length ? "überfällige und " : ""}anstehende Fristen`,
          mailRahmen("Fristen im Maßnahmenplan", `${faellig.length} Maßnahme(n)`, liste(faellig.map(x => zeile(x.stufe === "ueberfaellig" ? "#CF4B3B" : "#E39A2D",
            x.titel, `${x.stufe === "ueberfaellig" ? "Überfällig seit" : "Fällig am"} ${datumDE(x.frist)} · ${ANLAGE_NAME[x.anlage] ?? x.anlage}${x.verantwortlich ? ` · ${x.verantwortlich}` : ""}`))),
            { text: "Maßnahmenplan öffnen", url: `${APP_URL}/#massnahmen` }), null, "fristen");
      }
      // maintenance : 7 jours avant l'échéance et au dépassement (une fois par échéance)
      const w = wartungLesen(), namen = Object.fromEntries(anlagenLesen().map(x => [x.id, x.name]));
      const wf = [];
      for (const p of w.plaene) {
        const naechste = wNaechste(p);
        const stufe = !naechste ? null : naechste < heute ? "ueberfaellig" : naechste <= in7 ? "bald" : null;
        const key = `w|${p.id}|${naechste}|${stufe}`;
        if (stufe && !z.fristen[key]) { wf.push({ ...p, naechste, stufe }); z.fristen[key] = jetzt.toISOString(); }
      }
      if (wf.length && anFristen.length) {
        await mailSenden(anFristen, `${APP_NAME} – Wartung: ${wf.some(x => x.stufe === "ueberfaellig") ? "überfällige und " : ""}anstehende Arbeiten`,
          mailRahmen("Fällige Wartungsarbeiten", `${wf.length} Arbeit(en)`, liste(wf.map(x => zeile(x.stufe === "ueberfaellig" ? "#CF4B3B" : "#E39A2D",
            `${namen[x.anlage] ?? x.anlage}: ${x.titel}`, `${x.stufe === "ueberfaellig" ? "Überfällig seit" : "Fällig am"} ${datumDE(x.naechste)}${x.verantwortlich ? ` · ${x.verantwortlich}` : ""}`))),
            { text: "Wartungsplan öffnen", url: `${APP_URL}/#wartung` }), null, "fristen");
      }
    }

    // 3. rapport hebdomadaire : le lundi à l'heure d'envoi
    const kw = `${jetzt.getFullYear()}-${Math.ceil(((jetzt - new Date(jetzt.getFullYear(), 0, 1)) / 86400000 + new Date(jetzt.getFullYear(), 0, 1).getDay() + 1) / 7)}`;
    if (jetzt.getDay() === 1 && jetzt.getHours() === MAIL_STUNDE && z.woche !== kw && anWoche.length) {
      const w = wochenbericht(lage);
      await mailSenden(anWoche, w.betreff, w.html, textVersion(w.html), "woche");
      z.woche = kw;
    }
    // 4. rapport mensuel : le 2 du mois à l'heure d'envoi
    const mk = `${jetzt.getFullYear()}-${jetzt.getMonth() + 1}`;
    if (jetzt.getDate() === 2 && jetzt.getHours() === MAIL_STUNDE && z.monat !== mk && anMonat.length) {
      const w = await monatsbericht(lage);
      await mailSenden(anMonat, w.betreff, w.html, textVersion(w.html), "monat", w.anhaenge);
      z.monat = mk;
    }
    // l'état peut avoir été modifié par mailSenden : on fusionne
    const aktuell = zustandLesen();
    zustandSchreiben({ ...aktuell, woche: z.woche, monat: z.monat, kritisch: z.kritisch, fristen: z.fristen, ersterLauf: false });
  } catch (err) { console.error("[E-Mail-Prüfung]", err.message); }
  finally { pruefungLaeuft = false; }
}
function benachrichtigungenPlanen() {
  if (!mailer) return;
  setTimeout(() => benachrichtigungenPruefen(), 60 * 1000);                 // une minute après le démarrage
  setInterval(() => benachrichtigungenPruefen(), 60 * 60 * 1000);           // puis toutes les heures
}

// --- API ---
// tableau de bord personnel (widgets choisis, ordre et taille) : enregistré pour chaque utilisateur
// domaine de travail (menu et Cockpit adaptés au métier) : choisi par l'utilisateur ou fixé par l'administrateur
const PROFILE_SERVER = ["geschaeftsfuehrung", "energiemanager", "produktion", "instandhaltung", "werker", "alle"];
app.put("/api/auth/arbeitsbereich", (req, res) => {
  const sitzung = sitzungVon(req);
  if (!sitzung) return res.status(401).json({ fehler: "Bitte anmelden.", anmeldung: true });
  try {
    const p = String(req.body?.profil || "");
    if (!PROFILE_SERVER.includes(p)) throw fehler400("Unbekannter Arbeitsbereich.");
    const liste = benutzerLesen(), b = liste.find(x => x.login === sitzung.benutzer.login);
    b.profil = p;
    if (req.body?.cockpitZuruecksetzen) b.cockpit = null;        // le Cockpit reprend la composition du nouveau domaine
    benutzerSchreiben(liste);
    res.json(oeffentlich(b));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/benutzer/:login/arbeitsbereich", (req, res) => {
  try {
    nurAdmin(req);
    const p = String(req.body?.profil || "");
    if (!PROFILE_SERVER.includes(p)) throw fehler400("Unbekannter Arbeitsbereich.");
    const liste = benutzerLesen(), b = liste.find(x => x.login === req.params.login);
    if (!b) throw fehler400("Benutzer nicht gefunden.", 404);
    const alt = b.profil ?? null; b.profil = p; b.cockpit = null;
    benutzerSchreiben(liste);
    protokoll({ aktion: "ARBEITSBEREICH ÄNDERN", wer: req.benutzer.login, tabelle: "benutzer.json", schluessel: { login: b.login }, alt: { profil: alt }, neu: { profil: p } });
    res.json(oeffentlich(b));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/auth/cockpit", (req, res) => {
  const sitzung = sitzungVon(req);
  if (!sitzung) return res.status(401).json({ fehler: "Bitte anmelden.", anmeldung: true });
  try {
    const l = req.body?.cockpit;
    if (l !== null && (!Array.isArray(l) || l.length > 40)) throw fehler400("Ungültige Cockpit-Einstellung.");
    const liste = benutzerLesen(), b = liste.find(x => x.login === sitzung.benutzer.login);
    b.cockpit = l === null ? null : l.map(x => ({ id: String(x?.id || "").replace(/[^a-z_]/gi, "").slice(0, 40), g: ["s", "m", "l"].includes(x?.g) ? x.g : "m" })).filter(x => x.id);
    benutzerSchreiben(liste);
    res.json(oeffentlich(b));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/auth/profil", (req, res) => {
  const sitzung = sitzungVon(req);                       // les routes /api/auth/* ne passent pas par le contrôle de session
  if (!sitzung) return res.status(401).json({ fehler: "Bitte anmelden.", anmeldung: true });
  try {
    const liste = benutzerLesen(), b = liste.find(x => x.login === sitzung.benutzer.login);
    const email = String(req.body?.email ?? "").trim();
    if (email && !MAIL_RE.test(email)) throw fehler400("Bitte eine gültige E-Mail-Adresse eingeben.");
    b.email = email || null;
    b.abo = { woche: !!req.body?.abo?.woche, monat: !!req.body?.abo?.monat, kritisch: !!req.body?.abo?.kritisch, fristen: !!req.body?.abo?.fristen };
    benutzerSchreiben(liste);
    res.json(oeffentlich(b));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/benachrichtigungen", (req, res) => {
  try {
    nurAdmin(req);
    const z = zustandLesen(), jetzt = new Date();
    const naechsterMontag = new Date(jetzt); naechsterMontag.setHours(MAIL_STUNDE, 0, 0, 0);
    while (naechsterMontag.getDay() !== 1 || naechsterMontag <= jetzt) naechsterMontag.setDate(naechsterMontag.getDate() + 1);
    res.json({
      eingerichtet: !!mailer, smtp: { host: SMTP.host || null, port: SMTP.port, secure: SMTP.secure, user: SMTP.user || null }, absender: MAIL_FROM,
      appUrl: APP_URL, stunde: MAIL_STUNDE, naechsterWochenbericht: naechsterMontag.toISOString(), verlauf: z.verlauf || [],
      empfaenger: benutzerLesen().filter(b => b.email).map(oeffentlich)
    });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/benachrichtigungen/vorschau", async (req, res) => {
  try { nurAdmin(req); res.json(wochenbericht(await lageBerechnen())); }
  catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/benachrichtigungen/test", async (req, res) => {
  try {
    nurAdmin(req);
    const ich = benutzerLesen().find(b => b.login === req.benutzer.login);
    if (!ich?.email) throw fehler400("Bitte zuerst bei „Benachrichtigungen“ Ihre E-Mail-Adresse eintragen.");
    const html = mailRahmen("Test-E-Mail", new Date().toLocaleString("de-DE"), `<p>Der E-Mail-Versand von ${esc(APP_NAME)} funktioniert.</p><p style="font-size:12px;color:#5F6B76">Server ${esc(SMTP.host)}:${SMTP.port}, Absender ${esc(MAIL_FROM)}</p>`, { text: "Anwendung öffnen", url: APP_URL });
    res.json(await mailSenden(ich.email, `${APP_NAME}: Test-E-Mail`, html, textVersion(html), "test"));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/benachrichtigungen/monatsbericht", async (req, res) => {
  try {
    nurAdmin(req);
    const ich = benutzerLesen().find(b => b.login === req.benutzer.login);
    if (!ich?.email) throw fehler400("Bitte zuerst Ihre E-Mail-Adresse eintragen.");
    const w = await monatsbericht(await lageBerechnen());
    res.json(await mailSenden([ich.email], w.betreff, w.html, textVersion(w.html), "monat", w.anhaenge));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/benachrichtigungen/wochenbericht", async (req, res) => {
  try {
    nurAdmin(req);
    const ich = benutzerLesen().find(b => b.login === req.benutzer.login);
    const an = req.body?.an === "alle" ? abonnenten("woche") : [ich?.email];
    if (!an.filter(Boolean).length) throw fehler400(req.body?.an === "alle" ? "Niemand hat den Wochenbericht abonniert." : "Bitte zuerst Ihre E-Mail-Adresse eintragen.");
    const w = wochenbericht(await lageBerechnen());
    res.json(await mailSenden(an, w.betreff, w.html, textVersion(w.html), "woche"));
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

// --- Assistant IA ---

// ---------------------------------------------------------------------
// KI hybride : IA locale gratuite (Ollama, sur le serveur) pour les questions simples, Claude pour les difficiles
//   OLLAMA_URL (p. ex. http://host.docker.internal:11434) + OLLAMA_MODEL (p. ex. qwen2.5:14b)
//   Bascule : réponse locale vide / sans données → Claude ; Claude indisponible (quota, crédit) → locale
// ---------------------------------------------------------------------
const OLLAMA_URL = env("OLLAMA_URL", "").replace(/\/+$/, "") || null;
const OLLAMA_MODEL = env("OLLAMA_MODEL", "qwen2.5:14b");
const KI_LOKAL = !!OLLAMA_URL;
// outils simples pour les petits modèles (pas de SQL libre, pas de graphiques)
const LOKAL_WERKZEUGE = ["verfuegbare_jahre", "produktion_jahr", "energie_jahr", "seu_kpi_jahr", "massnahmen", "wartung_stoerungen", "energiekosten", "aktuelle_lage",
  "zaehler_bilanz", "co2_bilanz", "kostenstellen", "iso50001", "spitzenlast_ueberwachung", "monatskommentare", "energie_einstellungen", "werksplan",
  "tabellen_auflisten", "tabelle_beschreiben", "tabelle_auswerten", "tabelle_zeilen", "verbrauchs_tabellen"];
// serveur sans carte graphique : réponses plus lentes, délais plus longs (réglables)
const OLLAMA_KONTEXT = Math.max(4096, parseInt(env("OLLAMA_KONTEXT", "8192"), 10) || 8192);
const OLLAMA_BEHALTEN = env("OLLAMA_KEEP_ALIVE", "60m");                   // le modèle reste chargé : pas de rechargement à chaque question
// consignes courtes pour le modèle local (beaucoup plus rapide à lire sur un serveur sans carte graphique)
function lokalPrompt(jahr, benutzer) {
  const wissen = kiWissen();
  return `Du bist der Datenassistent der Firma ${FIRMA} (${APP_UNTERTITEL}, Energiemanagement nach ISO 50001). Heute: ${new Date().toLocaleDateString("de-DE")}. Gewähltes Jahr: ${jahr} (gilt, wenn die Frage kein Jahr nennt).
Anlagen: Presse I (P1), Presse II (P2), UBC-Aufbereitung (UB), ME (Anlage mit Betriebsstunden). Gesamt = Presse I + Presse II + UBC.
Werkzeuge: Produktion → produktion_jahr; Energie je Anlage → energie_jahr; Kennzahlen/EnPI → seu_kpi_jahr; Kosten → energiekosten; CO₂ → co2_bilanz;
Störungen/Wartung → wartung_stoerungen; Maßnahmen → massnahmen; ISO → iso50001; Warnungen → aktuelle_lage; Zähler → zaehler_bilanz;
jede andere Tabelle (Wasser, Gas, Umwelt, Sicherheit …): verbrauchs_tabellen oder tabellen_auflisten, dann tabelle_auswerten (mit jahr).
Regeln:
- Hole JEDE Zahl mit einem Werkzeug. Erfinde nie Werte. Fehlen Daten, sag das klar.
- EnPI über mehrere Monate gewichtet: Summe Verbrauch ÷ Summe Menge. Vergleiche mit dem Vorjahr über die gleichen Monate.
- Antworte auf Deutsch, kurz und klar: erster Satz = direkte Antwort mit Zahl, Einheit und Zeitraum; danach kurze Erläuterung.
- Zahlen im deutschen Format (1.234,5). Keine Tabellen- oder Spaltennamen der Datenbank nennen.
- Für mehrere Zahlen oder Verläufe kannst du „darstellen“ nutzen (kennzahlen, tabelle, linie, balken).
Der Benutzer heißt ${benutzer?.name || "unbekannt"}.${wissen.length ? `\nFirmenwissen:\n${wissen.map(w => `- ${w.titel}: ${w.text}`).join("\n").slice(0, 3000)}` : ""}`;
}
const OLLAMA_TIMEOUT = Math.max(60, parseInt(env("OLLAMA_TIMEOUT", "300"), 10) || 300) * 1000;


function frageEinstufen(verlauf) {
  const t = String([...verlauf].reverse().find(m => m.rolle === "nutzer")?.text || "");
  const schwer = /warum|wieso|weshalb|analys|vergleich|ursache|zusammenhang|empfehl|vorschlag|optimier|strategie|bewert|prognose|szenario|was wäre|bericht|zusammenfass|begründ|tabelle|diagramm|grafik|chart|verlauf|überblick|entwicklung|trend|alle anlagen|jede anlage|sql/i;
  if (t.length > 160 || (t.match(/\?/g) || []).length > 1 || schwer.test(t) || verlauf.filter(m => m.rolle === "nutzer").length > 3) return "schwierig";
  return "einfach";
}

async function ollamaChat(body) {
  const r = await fetch(`${OLLAMA_URL}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(OLLAMA_TIMEOUT) });
  if (!r.ok) throw new Error(`Lokale KI antwortet mit HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function frageLokal(verlauf, jahr, benutzer) {
  const rolle = benutzer?.rolle || "leser", modus = kiModus();
  const diagramme = [];
  const erlaubt = [...WERKZEUGE, ...KI_ZUSATZ_WERKZEUGE].filter(w => LOKAL_WERKZEUGE.includes(w.name) && (!w.nur || (w.nur === "admin" ? rolle === "admin" : rolle !== "leser")));
  erlaubt.push(darstellenWerkzeug(diagramme));
  const kurz = (t) => { const satz = String(t).split(/(?<=\.)\s/)[0]; return (satz.length > 220 ? satz.slice(0, 217) + "…" : satz); };
  const tools = erlaubt.map(w => { const par = parameterVon(w.input_schema); return { type: "function", function: { name: w.name, description: kurz(w.description), parameters: par || { type: "object", properties: {} } } }; });
  const messages = [
    { role: "system", content: lokalPrompt(jahr, benutzer) },
    ...verlauf.filter(m => m && typeof m.text === "string" && m.text.trim()).slice(-Math.min(10, modus.verlauf)).map(m => ({ role: m.rolle === "nutzer" ? "user" : "assistant", content: m.text.slice(0, 4000) }))
  ];
  const genutzt = new Set(), abfragen = [];
  for (let runde = 0; runde < Math.max(8, modus.runden); runde++) {
    const d = await ollamaChat({ model: OLLAMA_MODEL, messages, tools, stream: false, keep_alive: OLLAMA_BEHALTEN, options: { num_ctx: OLLAMA_KONTEXT, temperature: 0.2 } });
    const m = d.message || {};
    if (!m.tool_calls?.length) return { antwort: String(m.content || "").trim(), abfragen, quellen: [...genutzt], diagramme, modelle: [`${OLLAMA_MODEL} (lokal)`] };
    messages.push({ role: "assistant", content: m.content || "", tool_calls: m.tool_calls });
    for (const tc of m.tool_calls) {
      const name = tc.function?.name;
      let args = tc.function?.arguments || {};
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = {}; } }
      const w = erlaubt.find(x => x.name === name);
      let inhalt;
      try {
        if (!w) throw new Error(`Unbekanntes Werkzeug ${name}`);
        inhalt = JSON.stringify(await w.run(args, abfragen));
        if (w.name !== "darstellen") genutzt.add(w.label || KI_LABEL[w.name] || w.name);
      } catch (err) { inhalt = JSON.stringify({ fehler: err.message }); }
      messages.push({ role: "tool", content: inhalt.slice(0, Math.min(modus.ergebnisMax, 9000)), tool_name: name });
    }
  }
  return { antwort: "", abfragen, quellen: [...genutzt], diagramme, modelle: [`${OLLAMA_MODEL} (lokal)`] };
}

// ---------------------------------------------------------------------
// Chaîne de plusieurs IA : Claude, ChatGPT (OpenAI), Gemini, Mistral, DeepSeek, IA locale.
//   Si un fournisseur échoue (erreur, crédit, limite) ou répond sans lire les données, la question passe au suivant.
//   Les fournisseurs autres que Claude utilisent l'interface standard « compatible OpenAI » (/chat/completions).
//   Ordre : KI_REIHENFOLGE=claude,openai,gemini,mistral,deepseek,lokal (seuls les fournisseurs avec clé sont utilisés)
// ---------------------------------------------------------------------
const KI_ANBIETER = {
  openai: { name: "ChatGPT (OpenAI)", url: env("OPENAI_BASE_URL", "https://api.openai.com/v1"), key: env("OPENAI_API_KEY"), modell: env("OPENAI_MODEL", ""), sitz: "USA" },
  gemini: { name: "Gemini (Google)", url: env("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai"), key: env("GEMINI_API_KEY"), modell: env("GEMINI_MODEL", ""), sitz: "USA" },
  groq: { name: "Groq", url: env("GROQ_BASE_URL", "https://api.groq.com/openai/v1"), key: env("GROQ_API_KEY"), modell: env("GROQ_MODEL", ""), sitz: "USA" },
  mistral: { name: "Mistral", url: env("MISTRAL_BASE_URL", "https://api.mistral.ai/v1"), key: env("MISTRAL_API_KEY"), modell: env("MISTRAL_MODEL", "mistral-large-latest"), sitz: "EU (Frankreich)" },
  deepseek: { name: "DeepSeek", url: env("DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1"), key: env("DEEPSEEK_API_KEY"), modell: env("DEEPSEEK_MODEL", "deepseek-chat"), sitz: "China" }
};
const anbieterAktiv = (k) => (k === "claude" ? !!claude : k === "lokal" ? KI_LOKAL : !!(KI_ANBIETER[k]?.key && KI_ANBIETER[k]?.modell));
const KI_REIHENFOLGE = [...new Set(env("KI_REIHENFOLGE", "claude,openai,gemini,groq,mistral,deepseek,lokal").split(",").map(x => x.trim().toLowerCase()))]
  .filter(k => ["claude", "lokal", ...Object.keys(KI_ANBIETER)].includes(k));
const kette = () => KI_REIHENFOLGE.filter(anbieterAktiv);
const ANBIETER_INFO = (k) => (k === "claude" ? { name: "Claude (Anthropic)", modell: MODELL, sitz: "USA" } : k === "lokal" ? { name: "Lokale KI (Ollama)", modell: OLLAMA_MODEL, sitz: "eigener Server" } : KI_ANBIETER[k]);

// schéma JSON simplifié pour les fournisseurs stricts (Gemini) : un seul type, pas d'objet sans propriétés
function schemaEinfach(x) {
  if (Array.isArray(x)) return x.map(schemaEinfach);
  if (!x || typeof x !== "object") return x;
  const o = {};
  for (const [k, v] of Object.entries(x)) {
    if (k === "type" && Array.isArray(v)) o.type = v.find(t => t !== "null") || "string";
    else o[k] = schemaEinfach(v);
  }
  return o;
}
const parameterVon = (schema) => { const s = schemaEinfach(schema); return s?.type === "object" && !Object.keys(s.properties || {}).length ? undefined : s; };

// fournisseur compatible OpenAI, avec les mêmes outils que Claude (y compris graphiques et KPI)
async function frageOpenAI(k, verlauf, jahr, benutzer) {
  const a = KI_ANBIETER[k], modus = kiModus(), rolle = benutzer?.rolle || "leser";
  const diagramme = [], genutzt = new Set(), abfragen = [];
  const erlaubt = [...WERKZEUGE, ...KI_ZUSATZ_WERKZEUGE].filter(w => !w.nur || (w.nur === "admin" ? rolle === "admin" : rolle !== "leser"));
  erlaubt.push(darstellenWerkzeug(diagramme));
  const tools = erlaubt.map(w => { const par = parameterVon(w.input_schema); return { type: "function", function: { name: w.name, description: w.description.slice(0, 1000), ...(par ? { parameters: par } : {}) } }; });
  const messages = [{ role: "system", content: systemPromptKomplett(jahr, benutzer) },
    ...verlauf.filter(m => m && typeof m.text === "string" && m.text.trim()).slice(-modus.verlauf).map(m => ({ role: m.rolle === "nutzer" ? "user" : "assistant", content: m.text.slice(0, modus.textMax) }))];
  for (let runde = 0; runde < modus.runden; runde++) {
    const r = await fetch(`${a.url.replace(/\/+$/, "")}/chat/completions`, { method: "POST", signal: AbortSignal.timeout(120000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${a.key}` },
      body: JSON.stringify({ model: a.modell, messages, tools, max_tokens: modus.maxTokens, temperature: 0.2 }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`${a.name}: ${d.error?.message || d.message || `HTTP ${r.status}`}`), { status: r.status });
    const m = d.choices?.[0]?.message || {};
    if (!m.tool_calls?.length) return { antwort: String(m.content || "").trim(), abfragen, quellen: [...genutzt], diagramme, modelle: [`${d.model || a.modell} (${a.name})`] };
    messages.push({ role: "assistant", content: m.content || null, tool_calls: m.tool_calls });
    for (const tc of m.tool_calls) {
      const w = erlaubt.find(x => x.name === tc.function?.name);
      let args = tc.function?.arguments || {};
      if (typeof args === "string") { try { args = JSON.parse(args || "{}"); } catch { args = {}; } }
      let inhalt;
      try {
        if (!w) throw new Error(`Unbekanntes Werkzeug ${tc.function?.name}`);
        if (!tc.id) tc.id = `t${Math.random().toString(36).slice(2, 10)}`;
        inhalt = JSON.stringify(await w.run(args, abfragen));
        if (w.name !== "darstellen") genutzt.add(w.label || KI_LABEL[w.name] || w.name);
      } catch (err) { inhalt = JSON.stringify({ fehler: err.message }); }
      messages.push({ role: "tool", tool_call_id: tc.id, content: inhalt.slice(0, modus.ergebnisMax) });
    }
  }
  return { antwort: "", abfragen, quellen: [...genutzt], diagramme, modelle: [`${a.modell} (${a.name})`] };
}

const kiStatistik = { seit: new Date().toISOString(), lokal: 0, claude: 0, weitergegeben: 0, ersatz: 0, jeAnbieter: {} };

// aiguillage : wunsch = auto | lokal | claude (« Gründlich » : la meilleure IA disponible en premier)
async function kiAntwort(verlauf, jahr, benutzer, wunsch = "auto") {
  const stufe = frageEinstufen(verlauf);
  const frage = String([...verlauf].reverse().find(m => m.rolle === "nutzer")?.text || "");
  const brauchtDaten = /\d{4}|wie (hoch|viel)|kosten|verbrauch|kpi|enpi|co2|störung|wartung|zähler|produktion|menge|spitze|last|maßnahme|warnung/i.test(frage);
  let reihe = kette();
  if (!reihe.length) throw Object.assign(new Error("Keine KI eingerichtet."), { status: 503 });
  if (KI_LOKAL && (wunsch === "lokal" || (wunsch === "auto" && stufe === "einfach"))) reihe = ["lokal", ...reihe.filter(k => k !== "lokal")];
  else reihe = [...reihe.filter(k => k !== "lokal"), ...(KI_LOKAL ? ["lokal"] : [])];
  const versuche = []; let schwacheAntwort = null, letzterFehler = null;
  for (const [i, k] of reihe.entries()) {
    const letzter = i === reihe.length - 1;
    try {
      const a = k === "claude" ? await frageClaude(verlauf, jahr, benutzer, { wiederholen: letzter }) : k === "lokal" ? await frageLokal(verlauf, jahr, benutzer) : await frageOpenAI(k, verlauf, jahr, benutzer);
      const leer = !a.antwort && !a.diagramme?.length, ohneDaten = brauchtDaten && !a.quellen?.length;
      if (!leer && !ohneDaten) {
        kiStatistik.jeAnbieter[k] = (kiStatistik.jeAnbieter[k] || 0) + 1;
        if (k === "lokal") kiStatistik.lokal++; else kiStatistik.claude++;
        if (versuche.length) kiStatistik.weitergegeben++;
        return { ...a, engine: k, anbieter: ANBIETER_INFO(k).name, sitz: ANBIETER_INFO(k).sitz, stufe, versuche, weitergegeben: versuche.length > 0 };
      }
      versuche.push({ anbieter: ANBIETER_INFO(k).name, grund: leer ? "keine Antwort" : "Antwort ohne Unternehmensdaten" });
      schwacheAntwort ||= { ...a, engine: k, anbieter: ANBIETER_INFO(k).name, sitz: ANBIETER_INFO(k).sitz };
    } catch (err) {
      console.error(`[KI ${k}]`, err.message);
      versuche.push({ anbieter: ANBIETER_INFO(k).name, grund: kiFehlerText(err) });
      letzterFehler = err;
    }
  }
  if (schwacheAntwort) return { ...schwacheAntwort, stufe, versuche, ohneDaten: true };
  throw Object.assign(letzterFehler || new Error("Keine KI hat geantwortet."), { versuche });
}

// Firmenwissen : informations internes que l'assistant doit connaître (lecture pour tous, modification bearbeiter / admin)
app.get("/api/ki/wissen", (req, res) => { try { res.json({ eintraege: kiWissen(), darf: darfSchreiben(req) }); } catch (err) { res.status(500).json({ fehler: err.message }); } });
app.put("/api/ki/wissen", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const l = req.body?.eintraege;
    if (!Array.isArray(l) || l.length > 200) throw fehler400("Höchstens 200 Einträge.");
    const neu = l.map(e => ({ id: String(e.id || crypto.randomUUID()).slice(0, 40), titel: String(e.titel || "").trim().slice(0, 120), text: String(e.text || "").trim().slice(0, 2000),
      von: String(e.von || req.benutzer.name).slice(0, 80), zeit: e.zeit || new Date().toISOString() })).filter(e => e.titel && e.text);
    if (neu.reduce((s, e) => s + e.titel.length + e.text.length, 0) > 60000) throw fehler400("Das Firmenwissen ist zu umfangreich (höchstens etwa 60.000 Zeichen).");
    jsonSchreiben(KI_WISSEN_DATEI, neu);
    protokoll({ aktion: "FIRMENWISSEN ÄNDERN", wer: req.benutzer.login, tabelle: "ki-wissen.json", neu: { eintraege: neu.length } });
    res.json({ eintraege: neu });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// avis sur les réponses : pour améliorer l'assistant ensemble
app.post("/api/ki/feedback", (req, res) => {
  try {
    const bewertung = req.body?.bewertung === "gut" ? "gut" : "schlecht";
    const l = jsonLesen(KI_FEEDBACK_DATEI, []);
    l.unshift({ id: crypto.randomUUID(), zeit: new Date().toISOString(), wer: req.benutzer.name, bewertung,
      frage: String(req.body?.frage || "").slice(0, 2000), antwort: String(req.body?.antwort || "").slice(0, 6000), kommentar: String(req.body?.kommentar || "").slice(0, 2000) });
    jsonSchreiben(KI_FEEDBACK_DATEI, l.slice(0, 1000));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ fehler: err.message }); }
});
app.get("/api/ki/feedback", (req, res) => {
  try { if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung.", 403); res.json(jsonLesen(KI_FEEDBACK_DATEI, [])); }
  catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/ki/feedback/:id", (req, res) => {
  try { if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung.", 403); jsonSchreiben(KI_FEEDBACK_DATEI, jsonLesen(KI_FEEDBACK_DATEI, []).filter(x => x.id !== req.params.id)); res.json({ ok: true }); }
  catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// KI-Selbsttest : questions de contrôle avec la vraie IA et les vraies données du serveur (administrateurs)
const KI_TESTS = [
  { frage: "Wie hoch waren die Energiekosten in diesem Jahr bisher? Zeig die wichtigsten Kennzahlen.", erwartet: { quelle: "Energiekosten", darstellung: "kennzahlen" } },
  { frage: "Wie hat sich der EnPI des Standorts in diesem Jahr Monat für Monat entwickelt?", erwartet: { darstellung: ["linie", "balken"] } },
  { frage: "Welche Anlage hat in diesem Jahr am meisten Energie verbraucht? Bitte als Tabelle.", erwartet: { darstellung: "tabelle" } },
  { frage: "Gib mir einen KPI-Überblick über Energie, Kosten und CO₂.", erwartet: { darstellung: "kennzahlen" } },
  { frage: "Wie lege ich in der Software einen neuen Zähler an?", erwartet: { text: /Zähler/i } },
  { frage: "Wie weit sind wir mit ISO 50001?", erwartet: { quelle: "ISO 50001" } },
  { frage: "Gibt es aktuell kritische Warnungen oder offene Störungen?", erwartet: { quelle: ["Warnungen und Lage", "Wartung & Störungen"] } }
];
let kiTest = null;
app.get("/api/ki/einstellungen", (req, res) => {
  try { nurAdmin(req); res.json({ modus: einstellungenLesen().ki?.modus || "sparsam", modi: KI_MODI, modell: MODELL, eingerichtet: !!claude, gateway: KI_GATEWAY, cache: KI_CACHE, lokal: KI_LOKAL ? { url: OLLAMA_URL, modell: OLLAMA_MODEL } : null, statistik: kiStatistik,
    kette: kette().map(k => ({ key: k, name: ANBIETER_INFO(k).name, modell: ANBIETER_INFO(k).modell, sitz: ANBIETER_INFO(k).sitz })) }); }
  catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/ki/einstellungen", (req, res) => {
  try {
    nurAdmin(req);
    const m = String(req.body?.modus || "");
    if (!KI_MODI[m]) throw fehler400("Unbekannter Modus.");
    const alle = einstellungenLesen(), alt = alle.ki?.modus ?? null;
    alle.ki = { ...(alle.ki || {}), modus: m }; einstellungenSchreiben(alle);
    protokoll({ aktion: "KI-MODUS", wer: req.benutzer.login, tabelle: "einstellungen.json", alt: { modus: alt }, neu: { modus: m } });
    res.json({ modus: m });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/ki/selbsttest", (req, res) => {
  try {
    nurAdmin(req);
    if (!kette().length) throw fehler400("Der KI-Dienst ist nicht eingerichtet (ANTHROPIC_API_KEY, OPENAI_API_KEY … oder OLLAMA_URL in der .env).", 503);
    if (kiTest?.laeuft) throw fehler400("Der Selbsttest läuft bereits.", 409);
    kiTest = { laeuft: true, start: new Date().toISOString(), gesamt: KI_TESTS.length, ergebnisse: [] };
    const benutzer = req.benutzer, jahr = new Date().getFullYear();
    (async () => {
      for (const [nr, t] of KI_TESTS.entries()) {
        if (nr > 0) await warten(kiModus().testPause * 1000);       // ménage la limite par minute du compte
        const t0 = Date.now(), e = { frage: t.frage, ok: false, pruefungen: [] };
        try {
          const a = await kiAntwort([{ rolle: "nutzer", text: t.frage }], jahr, benutzer, "auto");
          Object.assign(e, { antwort: a.antwort, quellen: a.quellen, diagramme: a.diagramme, sekunden: Math.round((Date.now() - t0) / 100) / 10 });
          const p = (name, ok) => e.pruefungen.push({ name, ok });
          p("Antwort erhalten", !!(a.antwort && a.antwort.length > 20) || a.diagramme?.length > 0);
          const liste = (x) => (Array.isArray(x) ? x : [x]);
          if (t.erwartet.quelle) p(`Daten aus ${liste(t.erwartet.quelle).join(" oder ")}`, liste(t.erwartet.quelle).some(q => a.quellen?.includes(q)));
          if (t.erwartet.darstellung) p(`Darstellung ${liste(t.erwartet.darstellung).join(" oder ")}`, a.diagramme?.some(d => liste(t.erwartet.darstellung).includes(d.art)));
          if (t.erwartet.text) p("Passender Inhalt", t.erwartet.text.test(a.antwort || ""));
          p("Antwortzeit unter 120 s", Date.now() - t0 < 120000);
          e.modelle = a.modelle; e.engine = a.engine; e.weitergegeben = !!a.weitergegeben;
          e.ok = e.pruefungen.every(x => x.ok);
        } catch (err) { e.fehler = err.message; e.sekunden = Math.round((Date.now() - t0) / 100) / 10; console.error("[KI-Selbsttest]", err.message); }
        kiTest.ergebnisse.push(e);
      }
      kiTest.laeuft = false; kiTest.ende = new Date().toISOString();
      protokoll({ aktion: "KI-SELBSTTEST", wer: benutzer.login, tabelle: "KI", neu: { bestanden: kiTest.ergebnisse.filter(x => x.ok).length, gesamt: KI_TESTS.length } });
    })().catch(err => { kiTest.laeuft = false; kiTest.fehler = err.message; });
    res.json(kiTest);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/ki/selbsttest", (req, res) => { try { nurAdmin(req); res.json(kiTest || { laeuft: false, ergebnisse: [], gesamt: KI_TESTS.length }); } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); } });

// ---------------------------------------------------------------------
// Audit (étape 1 : audit interne ISO 50001)
//   daten/audits.json : audits avec réponses par clause, constats, signatures
//   Clôture : verrouillage + empreinte SHA-256 du contenu ; plus aucune modification du contenu ensuite.
//   Après clôture, seul le suivi de l'efficacité des constats reste modifiable (tracé dans le journal).
// ---------------------------------------------------------------------
const AUDIT_DATEI = path.join(DATEN, "audits.json");
const AUDIT_BEWERTUNG = ["konform", "abweichung_gering", "abweichung_schwer", "beobachtung", "verbesserung", "nicht_geprueft"];
const AUDIT_FESTSTELLUNG = ["abweichung_schwer", "abweichung_gering", "beobachtung", "verbesserung", "staerke"];
const auditsLesen = () => jsonLesen(AUDIT_DATEI, []);
const auditsSchreiben = (l) => jsonSchreiben(AUDIT_DATEI, l);
const auditInhalt = (a) => { const { hash, wirksamkeit, ...rest } = a; return rest; };
// JSON stable (clés triées) pour une empreinte reproductible
const stabil = (v) => (Array.isArray(v) ? `[${v.map(stabil).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stabil(v[k])}`).join(",")}}` : JSON.stringify(v));
const auditHash = (a) => crypto.createHash("sha256").update(stabil(auditInhalt(a))).digest("hex");

function auditPruefen(e, alt = {}) {
  const t = (v, max) => String(v ?? "").trim().slice(0, max);
  const titel = t(e.titel ?? alt.titel, 160);
  if (!titel) throw fehler400("Bitte einen Titel für das Audit eingeben.");
  const datum = t(e.datum ?? alt.datum, 10);
  if (datum && !/^\d{4}-\d{2}-\d{2}$/.test(datum)) throw fehler400("Ungültiges Datum.");
  const antworten = {};
  for (const [k, v] of Object.entries(e.antworten ?? alt.antworten ?? {}).slice(0, 60)) {
    if (!/^\d{1,2}\.\d{1,2}$/.test(k)) continue;
    antworten[k] = { bewertung: AUDIT_BEWERTUNG.includes(v?.bewertung) ? v.bewertung : "nicht_geprueft", notiz: t(v?.notiz, 4000),
      nachweise: t(v?.nachweise, 4000), befragt: t(v?.befragt, 300) };
  }
  const feststellungen = (Array.isArray(e.feststellungen ?? alt.feststellungen) ? (e.feststellungen ?? alt.feststellungen) : []).slice(0, 200).map(f => ({
    id: t(f.id, 40) || crypto.randomUUID(), klausel: t(f.klausel, 6), art: AUDIT_FESTSTELLUNG.includes(f.art) ? f.art : "beobachtung",
    text: t(f.text, 4000), ursache: t(f.ursache, 4000), verantwortlich: t(f.verantwortlich, 120), frist: /^\d{4}-\d{2}-\d{2}$/.test(f.frist || "") ? f.frist : null,
    massnahmeId: t(f.massnahmeId, 60) || null }));
  return {
    titel, art: ["intern", "zertifizierung", "en16247"].includes(e.art ?? alt.art) ? (e.art ?? alt.art) : "intern", datum: datum || null,
    klauseln: (Array.isArray(e.klauseln ?? alt.klauseln) ? (e.klauseln ?? alt.klauseln) : []).map(x => t(x, 6)).filter(x => /^\d{1,2}\.\d{1,2}$/.test(x)).slice(0, 40),
    bereiche: (Array.isArray(e.bereiche ?? alt.bereiche) ? (e.bereiche ?? alt.bereiche) : []).map(x => t(x, 60)).filter(Boolean).slice(0, 20),
    auditoren: (Array.isArray(e.auditoren ?? alt.auditoren) ? (e.auditoren ?? alt.auditoren) : []).map(a => ({ name: t(a?.name, 80), bereich: t(a?.bereich, 60) })).filter(a => a.name).slice(0, 10),
    ziel: t(e.ziel ?? alt.ziel, 2000), umfang: t(e.umfang ?? alt.umfang, 2000), kriterien: t(e.kriterien ?? alt.kriterien ?? "DIN EN ISO 50001:2018", 500),
    antworten, feststellungen, zusammenfassung: t(e.zusammenfassung ?? alt.zusammenfassung, 6000)
  };
}
app.get("/api/audits", (req, res) => { try { res.json(auditsLesen().map(a => ({ ...a, hashOk: a.status === "abgeschlossen" ? auditHash(a) === a.hash && auditFotosOk(a) : null }))); } catch (err) { res.status(500).json({ fehler: err.message }); } });
app.post("/api/audits", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const jetzt = new Date().toISOString(), l = auditsLesen();
    const a = { id: crypto.randomUUID(), nummer: `A-${new Date().getFullYear()}-${String(l.filter(x => x.nummer?.includes(`-${new Date().getFullYear()}-`)).length + 1).padStart(3, "0")}`,
      ...auditPruefen(req.body || {}), status: "geplant", erstellt: jetzt, erstelltVon: req.benutzer.name, geaendert: jetzt, version: 1, unterschriften: [] };
    auditsSchreiben([...l, a]);
    protokoll({ aktion: "AUDIT NEU", wer: req.benutzer.login, tabelle: "audits.json", neu: { id: a.id, nummer: a.nummer, titel: a.titel } });
    res.json(a);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/audits/:id", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id);
    if (!a) throw fehler400("Audit nicht gefunden.", 404);
    if (a.status === "abgeschlossen") throw fehler400("Dieses Audit ist abgeschlossen und gesperrt. Änderungen sind nur über eine neue Version möglich.", 409);
    Object.assign(a, auditPruefen(req.body || {}, a), { status: "laufend", geaendert: new Date().toISOString(), geaendertVon: req.benutzer.name });
    auditsSchreiben(l);
    res.json(a);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// ---------------------------------------------------------------------
// Données pour l'audit énergétique DIN EN 16247-1 (étape 3) : énergie par vecteur, kWh, coûts, CO2, production, compteurs
// ---------------------------------------------------------------------
// conversions en kWh : hypothèses affichées dans le rapport (à remplacer par les valeurs des factures)
const EN16247_KWH = [[/erdgas|gas/i, "m³", 10.5, "Brennwert H-Gas (Annahme)"], [/diesel/i, "l", 9.8, "Heizwert Diesel (Annahme)"], [/heizöl|heizoel/i, "l", 10.0, "Heizwert Heizöl EL (Annahme)"], [/propan/i, "kg", 12.8, "Heizwert Propan (Annahme)"]];
function en16247Kwh(name, einheit, menge) {
  if (menge == null) return { kwh: null, faktor: null, hinweis: null };
  if (einheit === "kWh") return { kwh: menge, faktor: 1, hinweis: null };
  if (einheit === "MWh") return { kwh: menge * 1000, faktor: 1000, hinweis: null };
  const r = EN16247_KWH.find(([re, e]) => re.test(name) && e === einheit);
  return r ? { kwh: menge * r[2], faktor: r[2], hinweis: `${String(r[2]).replace(".", ",")} kWh/${einheit} – ${r[3]}` } : { kwh: null, faktor: null, hinweis: `Keine Umrechnung für ${einheit}` };
}
app.get("/api/en16247", route(async (req) => {
  const jahr = jahrAus(req), faktoren = einstellungenLesen().co2?.faktoren || {};
  const [kd, kdVj] = await Promise.all([kostenDaten(jahr), kostenDaten(jahr - 1).catch(() => null)]);
  const letzter = Math.max(0, ...kd.traeger.map(t => t.aktuell.reduce((m, x, i) => (x?.verbrauch != null || x?.kosten != null ? i + 1 : m), 0)));
  const summe = (l, f, n = 12) => { const w = (l || []).slice(0, n).filter(x => x?.[f] != null); return w.length ? w.reduce((x, y) => x + y[f], 0) : null; };
  const traeger = kd.traeger.map(t => {
    const verbrauch = summe(t.aktuell, "verbrauch"), kosten = summe(t.aktuell, "kosten");
    const vj = kdVj?.traeger.find(x => x.name === t.name);
    const verbrauchVj = vj ? summe(vj.aktuell, "verbrauch") : summe(t.vorjahr, "verbrauch"), kostenVj = vj ? summe(vj.aktuell, "kosten") : summe(t.vorjahr, "kosten");
    const k = en16247Kwh(t.name, t.einheit, verbrauch), kVj = en16247Kwh(t.name, t.einheit, verbrauchVj), f = co2Faktor(t.name, t.einheit, faktoren);
    return { name: t.name, einheit: t.einheit, verbrauch, verbrauchVj, kosten, kostenVj, kwh: k.kwh, kwhVj: kVj.kwh, umrechnung: k.hinweis,
      co2t: verbrauch != null && f != null ? (verbrauch * f) / 1000 : null, co2Faktor: f, preisQuelle: t.preisQuelle, quelle: t.quelle?.seu ? "Anlagenzähler" : t.quelle?.tabelle ? "Abrechnungsdaten der Datenbank" : null,
      monate: t.aktuell.map(x => ({ verbrauch: x?.verbrauch ?? null, kosten: x?.kosten ?? null })) };
  });
  const tonnen = (l) => { const w = (l || []).filter(v => v != null); return w.length ? w.reduce((x, y) => x + y, 0) : null; };
  let zaehler = [];
  try { zaehler = (zaehlerLesen().zaehler || []).map(z => ({ kurz: z.kurz, name: z.name, einheit: z.einheit, quelle: z.quelle, traeger: z.traeger || null })); } catch { /* sans compteurs */ }
  const inT = (v, e) => (v == null ? null : e === "kg" ? v / 1000 : v);   // production toujours en tonnes
  return { jahr, letzterMonat: letzter, traeger, zaehler,
    produktion: { aktuell: inT(tonnen(kd.produktion?.aktuell), kd.mengeEinheit), vorjahr: inT(tonnen(kdVj?.produktion?.aktuell ?? kd.produktion?.vorjahr), kdVj?.mengeEinheit || kd.mengeEinheit), einheit: "t" } };
}));
// ---------------------------------------------------------------------
// Première configuration (assistant pour l'administrateur) : état, clôture, e-mail de test
// ---------------------------------------------------------------------
app.get("/api/ersteinrichtung", (req, res) => {
  try {
    nurAdmin(req);
    const e = einstellungenLesen(), b = benutzerLesen(), aktiv = b.filter(x => x.aktiv !== false), admins = aktiv.filter(x => x.rolle === "admin");
    res.json({ fertig: !!e.ersteinrichtung?.fertig, am: e.ersteinrichtung?.am || null, von: e.ersteinrichtung?.von || null,
      energie: e.energie || {}, co2: e.co2?.faktoren || {}, smtp: !!mailer, ki: kette().length > 0, appUrl: APP_URL, appUrlOk: /:3020(\/|$)/.test(APP_URL),
      benutzer: { gesamt: b.length, aktiv: aktiv.length, admins: admins.length, ohneEmail: aktiv.filter(x => !x.email).map(x => x.name || x.login), ichEmail: b.find(x => x.login === req.benutzer.login)?.email || null } });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.put("/api/ersteinrichtung", (req, res) => {
  try {
    nurAdmin(req);
    const alle = einstellungenLesen();
    alle.ersteinrichtung = { fertig: !!req.body?.fertig, am: new Date().toISOString(), von: req.benutzer.name };
    einstellungenSchreiben(alle);
    protokoll({ aktion: "ERSTEINRICHTUNG", wer: req.benutzer.login, tabelle: "einstellungen.json", neu: alle.ersteinrichtung });
    res.json(alle.ersteinrichtung);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/ersteinrichtung/testmail", async (req, res) => {
  try {
    nurAdmin(req);
    const an = benutzerLesen().find(x => x.login === req.benutzer.login)?.email;
    if (!an) throw fehler400("Für Ihr Konto ist keine E-Mail-Adresse hinterlegt (Benutzer › Bearbeiten).");
    const html = mailRahmen("Test-E-Mail", `Gesendet am ${new Date().toLocaleString("de-DE")}`,
      `<p>Diese E-Mail bestätigt, dass ${esc(APP_NAME)} E-Mails versenden kann.</p><p>Links in E-Mails zeigen auf: <b>${esc(APP_URL)}</b>${/:3020(\/|$)/.test(APP_URL) ? "" : " – <b>Achtung:</b> ohne Port 3020; bitte APP_URL in der .env prüfen."}</p>`,
      { text: "Anwendung öffnen", url: APP_URL });
    await mailSenden([an], `${APP_NAME} – Test-E-Mail`, html, textVersion(html), "system");
    res.json({ ok: true, an });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// ---------------------------------------------------------------------
// Schichtbuch : notes de poste (tout utilisateur connecté peut écrire ; suppression de ses notes sous 24 h, admin toujours)
// ---------------------------------------------------------------------
const SCHICHT_DATEI = path.join(DATEN, "schichtbuch.json");
const SCHICHT_ARTEN = ["info", "uebergabe", "stoerung", "sicherheit", "qualitaet"], SCHICHTEN = ["frueh", "spaet", "nacht"];
function schichtLesen() {
  try { return JSON.parse(fs.readFileSync(SCHICHT_DATEI, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return []; throw new Error(`schichtbuch.json ist beschädigt: ${err.message}`); }
}
function schichtSchreiben(l) { const tmp = SCHICHT_DATEI + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(l, null, 2), "utf8"); fs.renameSync(tmp, SCHICHT_DATEI); }
const schichtJetzt = () => { const h = new Date().getHours(); return h >= 6 && h < 14 ? "frueh" : h >= 14 && h < 22 ? "spaet" : "nacht"; };
app.get("/api/schichtbuch", (req, res) => {
  try {
    const tage = Math.min(90, Math.max(1, Number(req.query.tage) || 14)), ab = Date.now() - tage * 86400000;
    res.json({ schichtJetzt: schichtJetzt(), eintraege: schichtLesen().filter(x => Date.parse(x.zeit) >= ab).sort((a, b) => b.zeit.localeCompare(a.zeit))
      .map(x => ({ ...x, ichGelesen: (x.gelesen || []).includes(req.benutzer.login) || x.login === req.benutzer.login, gelesenAnzahl: (x.gelesen || []).length })) });
  } catch (err) { res.status(500).json({ fehler: err.message }); }
});
app.post("/api/schichtbuch", (req, res) => {
  try {
    const b = req.body || {}, text = String(b.text || "").trim().slice(0, 2000);
    if (text.length < 3) throw fehler400("Bitte einen Text eingeben.");
    const e = { id: crypto.randomUUID(), zeit: new Date().toISOString(), schicht: SCHICHTEN.includes(b.schicht) ? b.schicht : schichtJetzt(),
      art: SCHICHT_ARTEN.includes(b.art) ? b.art : "info", anlage: b.anlage ? String(b.anlage).slice(0, 80) : null, text, wer: req.benutzer.name, login: req.benutzer.login, gelesen: [] };
    const grenze = Date.now() - 400 * 86400000;
    schichtSchreiben([e, ...schichtLesen().filter(x => Date.parse(x.zeit) >= grenze)].slice(0, 20000));
    res.json(e);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.post("/api/schichtbuch/gelesen", (req, res) => {
  try {
    const ids = new Set([].concat(req.body?.ids || []).map(String)), l = schichtLesen(); let n = 0;
    for (const x of l) if (ids.has(x.id) && !(x.gelesen || []).includes(req.benutzer.login)) { x.gelesen = [...(x.gelesen || []), req.benutzer.login]; n++; }
    if (n) schichtSchreiben(l);
    res.json({ ok: true, markiert: n });
  } catch (err) { res.status(500).json({ fehler: err.message }); }
});
app.delete("/api/schichtbuch/:id", (req, res) => {
  try {
    const l = schichtLesen(), x = l.find(y => y.id === req.params.id);
    if (!x) throw fehler400("Eintrag nicht gefunden.", 404);
    const admin = req.benutzer.rolle === "admin";
    if (!admin && (x.login !== req.benutzer.login || Date.now() - Date.parse(x.zeit) > 86400000)) throw fehler400("Nur eigene Einträge der letzten 24 Stunden können gelöscht werden.", 403);
    schichtSchreiben(l.filter(y => y.id !== x.id));
    protokoll({ aktion: "SCHICHTBUCH GELÖSCHT", wer: req.benutzer.login, tabelle: "schichtbuch.json", alt: { zeit: x.zeit, wer: x.wer, text: x.text.slice(0, 200) } });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// photos de preuve (mode tablette) : par clause, empreinte SHA-256 de chaque fichier, interdites après la clôture
const AUDIT_DOKU = path.join(DATEN, "audit-dokumente");
const auditFotoPfad = (a, x) => path.join(AUDIT_DOKU, x.ordner || a.id, x.datei);
// fichiers intacts ? (contrôlé pour les audits clôturés, en plus de l'empreinte du contenu)
const auditFotosOk = (a) => (a.fotos || []).every(x => { try { return crypto.createHash("sha256").update(fs.readFileSync(auditFotoPfad(a, x))).digest("hex") === x.sha256; } catch { return false; } });
app.post("/api/audits/:id/foto", express.raw({ type: () => true, limit: "15mb" }), (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id);
    if (!a) throw fehler400("Audit nicht gefunden.", 404);
    if (a.status === "abgeschlossen") throw fehler400("Dieses Audit ist abgeschlossen und gesperrt. Fotos können nicht mehr ergänzt werden.", 409);
    if ((a.fotos || []).length >= 80) throw fehler400("Höchstens 80 Fotos je Audit.");
    let name = "", klausel = ""; try { name = decodeURIComponent(String(req.headers["x-dateiname"] || "")); klausel = decodeURIComponent(String(req.headers["x-klausel"] || "")); } catch { /* en-tête illisible */ }
    if (klausel && !a.klauseln.includes(klausel)) throw fehler400("Diese Klausel gehört nicht zum Audit.");
    name = path.basename(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim().slice(0, 150) || "foto.jpg";
    const endung = path.extname(name).toLowerCase();
    if (!ST_ENDUNGEN.includes(endung)) throw fehler400("Bitte ein Foto (JPG, PNG, WEBP, HEIC) oder eine PDF-Datei wählen.");
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw fehler400("Die Datei ist leer.");
    const x = { id: crypto.randomUUID(), klausel: klausel || null, name, datei: `${crypto.randomUUID()}${endung}`, ordner: a.id, groesse: req.body.length,
      sha256: crypto.createHash("sha256").update(req.body).digest("hex"), zeit: new Date().toISOString(), wer: req.benutzer.name };
    fs.mkdirSync(path.join(AUDIT_DOKU, a.id), { recursive: true }); fs.writeFileSync(auditFotoPfad(a, x), req.body);
    a.fotos = [...(a.fotos || []), x];
    Object.assign(a, { status: "laufend", geaendert: x.zeit, geaendertVon: req.benutzer.name });
    auditsSchreiben(l);
    protokoll({ aktion: "AUDIT FOTO", wer: req.benutzer.login, tabelle: "audits.json", neu: { audit: a.nummer, klausel, datei: name } });
    res.json(a);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.get("/api/audits/:id/foto/:fid", (req, res) => {
  try {
    const a = auditsLesen().find(x => x.id === req.params.id), x = a?.fotos?.find(y => y.id === req.params.fid);
    if (!x) throw fehler400("Foto nicht gefunden.", 404);
    const datei = auditFotoPfad(a, x); if (!fs.existsSync(datei)) throw fehler400("Datei nicht gefunden.", 404);
    const endung = path.extname(x.datei).toLowerCase();
    res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Cache-Control", "private, max-age=3600");
    if (ST_BILD[endung]) res.setHeader("Content-Type", ST_BILD[endung]);
    res.setHeader("Content-Disposition", `${ST_BILD[endung] ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(x.name)}`);
    res.sendFile(datei);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/audits/:id/foto/:fid", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung: Ihre Rolle erlaubt nur das Lesen.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id), x = a?.fotos?.find(y => y.id === req.params.fid);
    if (!x) throw fehler400("Foto nicht gefunden.", 404);
    if (a.status === "abgeschlossen") throw fehler400("Dieses Audit ist abgeschlossen und gesperrt.", 409);
    a.fotos = a.fotos.filter(y => y.id !== x.id);
    // le fichier reste s'il appartient à une autre version de l'audit
    if (!l.some(b => (b.fotos || []).some(y => y.datei === x.datei))) { try { fs.unlinkSync(auditFotoPfad(a, x)); } catch { /* déjà absent */ } }
    Object.assign(a, { geaendert: new Date().toISOString(), geaendertVon: req.benutzer.name });
    auditsSchreiben(l);
    protokoll({ aktion: "AUDIT FOTO GELÖSCHT", wer: req.benutzer.login, tabelle: "audits.json", alt: { audit: a.nummer, datei: x.name } });
    res.json(a);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// clôture : signatures, verrouillage, empreinte
app.post("/api/audits/:id/abschliessen", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id);
    if (!a) throw fehler400("Audit nicht gefunden.", 404);
    if (a.status === "abgeschlossen") throw fehler400("Das Audit ist bereits abgeschlossen.", 409);
    const sig = (Array.isArray(req.body?.unterschriften) ? req.body.unterschriften : []).map(u => ({ name: String(u?.name || "").trim().slice(0, 80), rolle: String(u?.rolle || "").trim().slice(0, 80) })).filter(u => u.name);
    if (!sig.length) throw fehler400("Mindestens eine Unterschrift (Name und Rolle) ist nötig.");
    const offen = a.klauseln.filter(k => !a.antworten[k] || a.antworten[k].bewertung === "nicht_geprueft");
    if (offen.length && !req.body?.trotzdem) throw fehler400(`Noch nicht bewertet: ${offen.join(", ")}. Zum Abschließen alle Klauseln bewerten oder „trotzdem abschließen“ wählen.`, 422);
    const jetzt = new Date().toISOString();
    Object.assign(a, { status: "abgeschlossen", abgeschlossen: jetzt, abgeschlossenVon: req.benutzer.name, unterschriften: sig.map(u => ({ ...u, zeit: jetzt, angemeldet: req.benutzer.login })) });
    a.hash = auditHash(a);
    auditsSchreiben(l);
    protokoll({ aktion: "AUDIT ABGESCHLOSSEN", wer: req.benutzer.login, tabelle: "audits.json", neu: { id: a.id, nummer: a.nummer, hash: a.hash } });
    res.json({ ...a, hashOk: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// nouvelle version d'un audit clôturé (copie modifiable ; l'original reste intact)
app.post("/api/audits/:id/neue-version", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id);
    if (!a) throw fehler400("Audit nicht gefunden.", 404);
    const jetzt = new Date().toISOString();
    const n = { ...structuredClone(auditInhalt(a)), id: crypto.randomUUID(), version: (a.version || 1) + 1, vorgaenger: a.id, status: "laufend", unterschriften: [],
      abgeschlossen: null, abgeschlossenVon: null, erstellt: jetzt, erstelltVon: req.benutzer.name, geaendert: jetzt };
    auditsSchreiben([...l, n]);
    protokoll({ aktion: "AUDIT NEUE VERSION", wer: req.benutzer.login, tabelle: "audits.json", neu: { id: n.id, nummer: n.nummer, version: n.version } });
    res.json(n);
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// constat → Maßnahme
app.post("/api/audits/:id/feststellung/:fid/massnahme", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id), f = a?.feststellungen.find(x => x.id === req.params.fid);
    if (!f) throw fehler400("Feststellung nicht gefunden.", 404);
    if (f.massnahmeId) throw fehler400("Für diese Feststellung gibt es bereits eine Maßnahme.", 409);
    const jetzt = new Date().toISOString(), ml = massnahmenLesen();
    const m = { id: crypto.randomUUID(), ...massnahmePruefen({ titel: `Audit ${a.nummer} · ${f.klausel}: ${f.text.split("\n")[0].slice(0, 120)}`, anlage: "ST", status: "geplant", prioritaet: f.art === "abweichung_schwer" ? "hoch" : "mittel",
      beschreibung: `Feststellung aus Audit ${a.nummer} (${a.titel}), Klausel ${f.klausel}.\n${f.text}${f.ursache ? `\nUrsache: ${f.ursache}` : ""}`, verantwortlich: f.verantwortlich, frist: f.frist }), erstellt: jetzt, geaendert: jetzt };
    massnahmenSchreiben([...ml, m]);
    if (a.status !== "abgeschlossen") { f.massnahmeId = m.id; }
    else { a.wirksamkeit = { ...(a.wirksamkeit || {}), [f.id]: { ...(a.wirksamkeit?.[f.id] || {}), massnahmeId: m.id } }; }
    auditsSchreiben(l);
    protokoll({ aktion: "MASSNAHME AUS AUDIT", wer: req.benutzer.login, tabelle: "massnahmen.json", neu: { massnahme: m.id, audit: a.nummer, klausel: f.klausel } });
    res.json({ massnahme: m, audit: a });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
// suivi de l'efficacité (aussi après clôture, hors empreinte)
app.put("/api/audits/:id/wirksamkeit/:fid", (req, res) => {
  try {
    if (!darfSchreiben(req)) throw fehler400("Keine Berechtigung.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id);
    if (!a?.feststellungen.some(f => f.id === req.params.fid)) throw fehler400("Feststellung nicht gefunden.", 404);
    const ergebnis = ["wirksam", "nicht_wirksam", "offen"].includes(req.body?.ergebnis) ? req.body.ergebnis : "offen";
    a.wirksamkeit = { ...(a.wirksamkeit || {}), [req.params.fid]: { ...(a.wirksamkeit?.[req.params.fid] || {}), ergebnis, notiz: String(req.body?.notiz || "").slice(0, 2000),
      geprueftAm: new Date().toISOString(), geprueftVon: req.benutzer.name } };
    auditsSchreiben(l);
    protokoll({ aktion: "AUDIT WIRKSAMKEIT", wer: req.benutzer.login, tabelle: "audits.json", neu: { audit: a.nummer, feststellung: req.params.fid, ergebnis } });
    res.json({ ...a, hashOk: a.status === "abgeschlossen" ? auditHash(a) === a.hash && auditFotosOk(a) : null });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});
app.delete("/api/audits/:id", (req, res) => {
  try {
    if (req.benutzer?.rolle !== "admin") throw fehler400("Nur Administratoren können Audits löschen.", 403);
    const l = auditsLesen(), a = l.find(x => x.id === req.params.id);
    if (!a) throw fehler400("Audit nicht gefunden.", 404);
    if (a.status === "abgeschlossen") throw fehler400("Abgeschlossene Audits können nicht gelöscht werden (Nachweis).", 409);
    auditsSchreiben(l.filter(x => x.id !== a.id));
    protokoll({ aktion: "AUDIT GELÖSCHT", wer: req.benutzer.login, tabelle: "audits.json", alt: { id: a.id, nummer: a.nummer, titel: a.titel } });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ fehler: err.message }); }
});

app.get("/api/handbuch", (req, res) => res.json({ kapitel: HANDBUCH, schnellstart: SCHNELLSTART, glossar: GLOSSAR }));
app.get("/api/handbuch/suche", (req, res) => res.json(handbuchSuchen(String(req.query.q || ""), 3)));
app.post("/api/chat", async (req, res) => {
  const admin = req.benutzer?.rolle === "admin";
  if (!kette().length) return res.status(503).json({ fehler: "Der KI-Dienst ist nicht eingerichtet.",
    ...(admin ? { grund: "In der .env ist weder ANTHROPIC_API_KEY (Claude) noch OLLAMA_URL (lokale KI) gesetzt. Nach dem Eintragen den Dienst neu starten (docker compose up -d --build)." } : {}) });
  try {
    const jahr = parseInt(req.body?.jahr, 10) || new Date().getFullYear();
    const wunsch = ["auto", "lokal", "claude"].includes(req.body?.modus) ? req.body.modus : "auto";
    const seite = req.body?.seite && typeof req.body.seite === "object" ? { label: String(req.body.seite.label || "").slice(0, 80), gruppe: String(req.body.seite.gruppe || "").slice(0, 60) } : null;
    const erg = await kiAntwort(Array.isArray(req.body?.verlauf) ? req.body.verlauf : [], jahr, { ...req.benutzer, seite }, wunsch);
    // questions de suite : dernière ligne « FOLGEFRAGEN: a | b | c » retirée du texte et renvoyée à part
    const m = typeof erg?.antwort === "string" ? erg.antwort.match(/\n?\s*\**FOLGEFRAGEN:?\**\s*(.+?)\s*$/i) : null;
    if (m) { erg.antwort = erg.antwort.slice(0, m.index).trimEnd(); erg.folgefragen = m[1].split("|").map(x => x.trim().replace(/^[-*\d.)\s]+/, "")).filter(x => x.length > 3).slice(0, 3); }
    res.json(erg);
  } catch (err) {
    if (err.eigen) return res.status(400).json({ fehler: err.message });
    if (err.eigen429) return res.status(429).json({ fehler: err.message });
    console.error("[KI]", err.message);
    const grund = admin ? { grund: err.versuche?.length ? err.versuche.map(v => `${v.anbieter}: ${v.grund}`).join("\n") : kiFehlerText(err) } : {};
    if (err.status === 503 && /lokale KI/i.test(err.message)) return res.status(503).json({ fehler: err.message, ...grund });
    const keinGuthaben = /credit balance/i.test(err.message);
    if ([401, 403, 404].includes(err.status) || keinGuthaben) {
      // 503 → l'interface répond alors sans IA
      return res.status(503).json({ fehler: "Der KI-Dienst ist derzeit nicht verfügbar.", ...grund });
    }
    res.status(502).json({ fehler: "Der KI-Dienst ist gerade nicht erreichbar. Bitte später erneut versuchen.", ...grund });
  }
});

// ---------------------------------------------------------------------
// Commande serveur : données de démonstration Instandhaltung (présentation au client)
//   docker compose exec app node server.js ih-demo anlegen     → crée la démo (marquée demo:true, numéros WA-DEMO / STO-DEMO)
//   docker compose exec app node server.js ih-demo entfernen   → supprime toute la démo, rien d'autre
// Les installations réelles ne sont pas modifiées ; aucun e-mail n'est envoyé pour la démo.
// ---------------------------------------------------------------------
if (process.argv[2] === "ih-demo") {
  const was = process.argv[3], d = ihLesen(), jetzt = new Date().toISOString();
  const entfernen = () => {
    const vorher = { anlagen: d.anlagen.length, plaene: d.plaene.length, auftraege: d.auftraege.length, stoerungen: d.stoerungen.length, teile: d.teile.length };
    const weg = new Set([...d.anlagen, ...d.plaene, ...d.auftraege, ...d.stoerungen, ...d.teile].filter(x => x.demo).map(x => x.id));
    for (const k of ["anlagen", "plaene", "auftraege", "stoerungen", "teile", "ablesungen", "bewegungen", "dokumente"]) d[k] = (d[k] || []).filter(x => !x.demo && !weg.has(x.anlage) && !weg.has(x.teil) && !weg.has(x.plan));
    for (const k of Object.keys(d.nummern)) if (k.includes("DEMO")) delete d.nummern[k];
    return { anlagen: vorher.anlagen - d.anlagen.length, plaene: vorher.plaene - d.plaene.length, auftraege: vorher.auftraege - d.auftraege.length, stoerungen: vorher.stoerungen - d.stoerungen.length, teile: vorher.teile - d.teile.length };
  };
  if (was === "entfernen") {
    const n = entfernen(); ihSchreiben(d);
    protokoll({ aktion: "DEMODATEN ENTFERNT", wer: "server", tabelle: "instandhaltung.json", neu: n });
    console.log(`Demodaten entfernt: ${n.anlagen} Anlagen, ${n.plaene} Pläne, ${n.auftraege} Aufträge, ${n.stoerungen} Störungen, ${n.teile} Ersatzteile.`);
    process.exit(0);
  }
  if (was !== "anlegen") { console.log("Verwendung:\n  node server.js ih-demo anlegen     Demodaten für die Vorführung anlegen\n  node server.js ih-demo entfernen   Demodaten vollständig entfernen"); process.exit(1); }
  entfernen();                                                            // jamais deux jeux de démo
  const benutzer = benutzerLesen().filter(b => b.aktiv !== false);
  const leitung = (benutzer.find(b => b.ihRolle === "leitung") || benutzer.find(b => b.rolle === "admin") || benutzer[0])?.login || null;
  const werkstatt = (benutzer.find(b => b.ihRolle === "werkstatt") || benutzer.find(b => b.login !== leitung) || benutzer[0])?.login || leitung;
  const name = (l) => benutzer.find(b => b.login === l)?.name || l;
  const tag = (n) => ihPlus(tagISO(), n, "tag"), zeit = (n, h = 8) => new Date(Date.now() + n * 86400000 + (h - new Date().getHours()) * 3600000).toISOString();
  const nr = (p) => ihNummer(d, "DEMO", p);
  // installations : réelles (presses, UBC) si présentes, sinon créées pour la démo
  const finde = (re) => d.anlagen.find(a => re.test(a.name) && a.status !== "ausgemustert");
  const neueAnlage = (x) => { const a = { id: crypto.randomUUID(), status: "in_betrieb", kritBegruendung: "", stellvertretung: null, kostenstelle: "", hersteller: "", modell: "", seriennummer: "", baujahr: null, inbetriebnahme: null,
    garantieende: null, servicepartner: "", uebergeordnet: null, werkId: null, bemerkung: "Demodatensatz", zaehlerstand: null, zaehlerDatum: null, erstellt: jetzt, demo: true, verantwortlich: leitung, ...x }; d.anlagen.push(a); return a; };
  const p1 = finde(/presse\s*(i|1)\b(?!i)/i) || neueAnlage({ name: "Presse I (Demo)", assetId: "MRS-PH1-PRE-01", gruppe: "stationaer", bereich: "PH1", kritikalitaet: "A" });
  const p2 = finde(/presse\s*(ii|2)\b/i) || neueAnlage({ name: "Presse II (Demo)", assetId: "MRS-PH1-PRE-02", gruppe: "stationaer", bereich: "PH1", kritikalitaet: "A" });
  const ub = finde(/ubc/i) || neueAnlage({ name: "UBC-Aufbereitung (Demo)", assetId: "MRS-PH2-UBC-01", gruppe: "stationaer", bereich: "PH2", kritikalitaet: "A" });
  const bag = neueAnlage({ name: "Bagger 1", assetId: "MRS-MEQ-BAG-01-DEMO", gruppe: "mobil", bereich: "MEQ", kritikalitaet: "A", kritBegruendung: "Materialfluss Annahme", hersteller: "Liebherr", modell: "R 920", betriebsstunden: true, zaehlerstand: 4512, zaehlerDatum: tagISO() });
  const rad = neueAnlage({ name: "Radlader 1", assetId: "MRS-MEQ-RAD-01-DEMO", gruppe: "mobil", bereich: "MEQ", kritikalitaet: "B", hersteller: "Volvo", modell: "L60H", betriebsstunden: true, zaehlerstand: 8215, zaehlerDatum: tag(-2) });
  const sta = neueAnlage({ name: "Stapler 1", assetId: "MRS-LGR-STA-01-DEMO", gruppe: "fahrzeug", bereich: "LGR", kritikalitaet: "B", hersteller: "Linde", modell: "H30" });
  const tor = neueAnlage({ name: "Rolltor Halle 1", assetId: "MRS-PH1-TOR-01-DEMO", gruppe: "gebaeude", bereich: "PH1", kritikalitaet: "C" });
  const plan = (x) => { const p = { id: crypto.randomUUID(), planId: "", wartungsart: "wartung", ausloeser: "kalender", intervall: 1, einheit: "monat", terminlogik: "dynamisch", naechsterZaehlerstand: null, vorlaufTage: 14, vorlaufStunden: null,
    verantwortlich: leitung, standardBearbeiter: werkstatt, sicherheit: "", prioritaet: "normal", dauerStunden: 2, aktiv: true, version: 1, toleranzVor: null, toleranzNach: null, pruefgrundlage: "", befaehigung: "", ereignistyp: "", dokumente: [],
    erstellt: jetzt, demo: true, freigabe: { von: leitung, name: name(leitung), am: jetzt, version: 1 }, ...x }; d.plaene.push(p); return p; };
  const auftrag = (p, anl, x) => { const a = { id: crypto.randomUUID(), nummer: nr("WA"), titel: `${anl.name}: ${p ? p.titel : x.titel}`, anlage: anl.id, plan: p?.id || null, art: p ? (p.wartungsart === "pruefung" ? "pruefung" : "serienwartung") : "einzelwartung",
    prioritaet: p?.prioritaet || "normal", status: "offen", verantwortlich: leitung, bearbeiter: werkstatt, beschreibung: p?.beschreibung || x.beschreibung || "", sicherheit: p?.sicherheit || "", planVersion: p?.version || null,
    erinnerungen: {}, eskalation: 0, erstellt: jetzt, erstelltVon: "Demo", historie: [{ zeit: jetzt, wer: "System", aktion: "Demodatensatz" }], demo: true, ...(p ? ihAusPlan(p, x.faelligAm) : {}), ...x };
    a.sollFaelligkeit = a.sollFaelligkeit || a.faelligAm; if (a.serienschluessel === undefined && p) a.serienschluessel = `${p.id}|${a.faelligAm}`; d.auftraege.push(a); return a; };
  // plans et ordres ouverts (situations variées pour le Leitstand)
  const hyd = plan({ anlage: p1.id, titel: "Hydrauliköl und Leckagen prüfen", beschreibung: "Ölstand am Schauglas, Schläuche und Verschraubungen auf Leckagen prüfen, Befund dokumentieren.", terminlogik: "starr", toleranzNach: 5, naechsteFaelligkeit: tag(-3), prioritaet: "hoch", sicherheit: "Anlage freischalten und gegen Wiedereinschalten sichern, PSA." });
  auftrag(hyd, p1, { faelligAm: tag(-3), status: "in_bearbeitung", beginn: tagISO() });
  const schm = plan({ anlage: p2.id, titel: "Führungen schmieren", beschreibung: "Alle Schmierstellen laut Schmierplan abschmieren.", intervall: 2, einheit: "woche", naechsteFaelligkeit: tag(-9) });
  auftrag(schm, p2, { faelligAm: tag(-9), eskalation: 1 });
  const sieb = plan({ anlage: ub.id, titel: "Siebe reinigen", beschreibung: "Siebe ausbauen, reinigen, auf Risse prüfen, wieder einbauen.", intervall: 2, einheit: "woche", naechsteFaelligkeit: tagISO() });
  auftrag(sieb, ub, { faelligAm: tagISO(), status: "eingeplant", geplantAm: tagISO() });
  const uvv = plan({ anlage: p1.id, titel: "UVV-Prüfung Presse", beschreibung: "Jährliche Prüfung nach DGUV Vorschrift 3 und Herstellerangaben.", wartungsart: "pruefung", intervall: 1, einheit: "jahr", terminlogik: "starr", naechsteFaelligkeit: tag(20), vorlaufTage: 30, pruefgrundlage: "DGUV V3, Herstellerhandbuch", befaehigung: "befähigte Person" });
  auftrag(uvv, p1, { faelligAm: tag(20) });
  const oel = plan({ anlage: bag.id, titel: "Motoröl und Filter wechseln", beschreibung: "Motoröl 15W-40 und Ölfilter wechseln, Füllstand prüfen.", ausloeser: "betriebsstunden", intervall: 500, einheit: "monat", naechsteFaelligkeit: null, naechsterZaehlerstand: 4600, vorlaufStunden: 100 });
  auftrag(oel, bag, { faelligAm: tagISO(), sollZaehlerstand: 4600, serienschluessel: `${oel.id}|BS|4600` });
  plan({ anlage: rad.id, titel: "Bremsen und Lenkung prüfen", beschreibung: "Bremswirkung, Lenkspiel, Hydraulikleitungen prüfen.", intervall: 3, einheit: "monat", naechsteFaelligkeit: tag(35) });
  plan({ anlage: sta.id, titel: "UVV-Prüfung Stapler", beschreibung: "Jährliche Prüfung nach DGUV Vorschrift 68.", wartungsart: "pruefung", intervall: 1, einheit: "jahr", terminlogik: "starr", naechsteFaelligkeit: tag(48), pruefgrundlage: "DGUV V68", befaehigung: "Sachkundiger Flurförderzeuge" });
  plan({ anlage: tor.id, titel: "Rolltor warten", beschreibung: "Endlagen, Sicherheitsleiste und Notentriegelung prüfen.", intervall: 6, einheit: "monat", naechsteFaelligkeit: tag(12), prioritaet: "niedrig" });
  plan({ anlage: p2.id, titel: "Prüfung nach Umbau", beschreibung: "Sicherheitsprüfung nach Umbau oder Werkzeugwechsel.", ausloeser: "ereignis", ereignistyp: "Umbau / Werkzeugwechsel", naechsteFaelligkeit: null, intervall: null });
  // historique : ordres terminés sur les derniers mois (indicateurs, respect des délais, coûts)
  const fertig = [[hyd, p1, -33, -32, 180, 0], [schm, p2, -23, -25, 45, 0], [sieb, ub, -14, -14, 0, 0], [schm, p2, -37, -35, 60, 0], [sieb, ub, -28, -26, 0, 120], [hyd, p1, -64, -61, 95, 0]];
  for (const [p, anl, f, e, mat, fremd] of fertig) auftrag(p, anl, { faelligAm: tag(f), status: "abgenommen", beginn: tag(e), ende: tag(e), ergebnis: mat > 100 ? "mangel_behoben" : "ohne_befund",
    befund: mat > 100 ? "Verschlissene Dichtung ersetzt, Anlage dicht." : "Ohne Befund, Arbeiten nach Plan ausgeführt.", betriebsbereit: "bereit", arbeitszeit: 1.5 + Math.abs(e % 3), materialkosten: mat, fremdkosten: fremd,
    abnahmeVon: leitung, abgenommenAm: zeit(e, 15), planFortgeschrieben: jetzt, serienschluessel: `${p.id}|${tag(f)}|demo` });
  // pannes : arrêt réparé, limitation en cours, panne récurrente
  const st = (anl, x) => { const s2 = { id: crypto.randomUUID(), nummer: nr("STO"), anlage: anl.id, gemeldetVon: name(werkstatt), prioritaet: "normal", stoerungsart: "mechanisch", sofortmassnahme: "", historie: [{ zeit: jetzt, wer: "System", aktion: "Demodatensatz" }], demo: true, ...x }; d.stoerungen.push(s2); return s2; };
  st(p1, { titel: "Hydraulikleck am Hauptzylinder", beschreibung: "Öl tritt am Zylinderkopf aus.", stoerungsart: "hydraulisch", produktionsauswirkung: "vollstillstand", stillstand: true, prioritaet: "hoch", status: "geschlossen",
    gemeldetAm: zeit(-12, 6), ausfallBeginn: zeit(-12, 6), reaktionsbeginn: zeit(-12, 7), reparaturbeginn: zeit(-12, 7), wiederinbetriebnahme: zeit(-12, 9), ursache: "Dichtung verschlissen", ursachenkategorie: "verschleiss", korrekturmassnahme: "Dichtungssatz getauscht, Prüfintervall verkürzt", sofortmassnahme: "Anlage abgeschaltet, Leckage gebunden" });
  st(p2, { titel: "Quietschgeräusch an der Führung", beschreibung: "Laufgeräusch bei Hub.", produktionsauswirkung: "keine", stillstand: false, status: "geschlossen", gemeldetAm: zeit(-40, 10), ursache: "Schmierung unzureichend", ursachenkategorie: "wartung", korrekturmassnahme: "Schmierintervall angepasst" });
  st(p2, { titel: "Quietschgeräusch an der Führung", beschreibung: "Erneutes Laufgeräusch.", produktionsauswirkung: "einschraenkung", stillstand: false, status: "bewertet", gemeldetAm: zeit(-2, 9), ausfallBeginn: zeit(-2, 9), reaktionsbeginn: zeit(-2, 10), wiederholstoerung: true, wiederholungVon: [d.stoerungen.at(-1).nummer] });
  st(ub, { titel: "Sieb verstopft", beschreibung: "Durchsatz deutlich reduziert.", produktionsauswirkung: "einschraenkung", stillstand: false, status: "neu", gemeldetAm: zeit(0, Math.max(6, new Date().getHours() - 1)), ausfallBeginn: zeit(0, Math.max(6, new Date().getHours() - 1)) });
  // heures de service, pièces
  [[4310, -20], [4402, -10], [4512, 0]].forEach(([stand, t]) => d.ablesungen.push({ id: crypto.randomUUID(), anlage: bag.id, zeit: zeit(t, 16), stand, wer: name(werkstatt), quelle: "manuell", plausibel: true, wechsel: false, bemerkung: "", demo: true }));
  [[8102, -16], [8215, -2]].forEach(([stand, t]) => d.ablesungen.push({ id: crypto.randomUUID(), anlage: rad.id, zeit: zeit(t, 16), stand, wer: name(werkstatt), quelle: "manuell", plausibel: true, wechsel: false, bemerkung: "", demo: true }));
  const teil = (x) => { const t = { id: crypto.randomUUID(), einheit: "stueck", bestellmenge: null, lieferzeitTage: 5, aktiv: true, anlagen: [], erstellt: jetzt, demo: true, ...x }; d.teile.push(t); return t; };
  teil({ artikelnummer: "DEMO-DI-100", bezeichnung: "Dichtungssatz Hauptzylinder", lagerort: "Regal A3", mindestbestand: 2, bestand: 1, preis: 180, lieferant: "Hydraulik Service GmbH", anlagen: [p1.id], meldung: jetzt });
  teil({ artikelnummer: "DEMO-FI-20", bezeichnung: "Hydraulikfilter", lagerort: "Regal A4", mindestbestand: 2, bestand: 6, preis: 62, anlagen: [p1.id, p2.id] });
  teil({ artikelnummer: "DEMO-OEL-1540", bezeichnung: "Motoröl 15W-40", einheit: "liter", lagerort: "Ölraum", mindestbestand: 40, bestand: 120, preis: 4.2, anlagen: [bag.id, rad.id] });
  teil({ artikelnummer: "DEMO-SB-05", bezeichnung: "Siebeinsatz 5 mm", lagerort: "Regal C1", mindestbestand: 1, bestand: 3, preis: 340, anlagen: [ub.id] });
  ihSchreiben(d);
  const z = { anlagen: d.anlagen.filter(x => x.demo).length, plaene: d.plaene.filter(x => x.demo).length, auftraege: d.auftraege.filter(x => x.demo).length, stoerungen: d.stoerungen.filter(x => x.demo).length, teile: d.teile.filter(x => x.demo).length };
  protokoll({ aktion: "DEMODATEN ANGELEGT", wer: "server", tabelle: "instandhaltung.json", neu: z });
  console.log(`Demodaten angelegt: ${z.anlagen} zusätzliche Anlagen, ${z.plaene} Pläne, ${z.auftraege} Aufträge, ${z.stoerungen} Störungen, ${z.teile} Ersatzteile.
Verantwortlich: ${name(leitung)} · Bearbeiter: ${name(werkstatt)}. Für Demodaten werden keine E-Mails versendet.
Entfernen nach der Vorführung: node server.js ih-demo entfernen`);
  process.exit(0);
}

const server = app.listen(PORT, HOST, () => {
  if (KI_LOKAL) fetch(`${OLLAMA_URL}/api/generate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: OLLAMA_MODEL, prompt: "", keep_alive: OLLAMA_BEHALTEN }), signal: AbortSignal.timeout(300000) })
    .then(r => console.log(r.ok ? `[Lokale KI] Modell ${OLLAMA_MODEL} geladen` : `[Lokale KI] Laden fehlgeschlagen: HTTP ${r.status}`)).catch(err => console.error("[Lokale KI] nicht erreichbar:", err.message));
  naechtlicheSicherung();
  benachrichtigungenPlanen();
  console.log("=".repeat(60));
  console.log(` ${APP_NAME}${STANDORT ? ` (${STANDORT})` : ""} ${VERSION} läuft: http://localhost:${PORT}`);
  console.log(` Datenbank: ${DB_INFO}`);
  console.log(` KI-Assistent: ${kette().length ? `aktiv – ${kette().map(k => `${ANBIETER_INFO(k).name} (${ANBIETER_INFO(k).modell})`).join(" → ")}` : "ohne KI (kein KI-Schlüssel in der .env: ANTHROPIC_API_KEY, GEMINI_API_KEY, GROQ_API_KEY … oder OLLAMA_URL)"}`);
  console.log(BEARBEITEN_AKTIV
    ? ` Bearbeiten: AKTIV für Rollen Bearbeiter/Admin${EDIT_TABELLEN.length ? ` (nur ${EDIT_TABELLEN.join(", ")})` : " (alle Tabellen mit Primärschlüssel)"} – Protokoll: aenderungen.log`
    : " Bearbeiten: aus (nur Lesen)");
  const nb = benutzerLesen().length;
  console.log(nb ? ` Anmeldung: aktiv (${nb} Benutzer)` : " Anmeldung: noch nicht eingerichtet – zuerst am Server-PC öffnen und Administrator anlegen");
  if (!fs.existsSync(path.join(DOSSIER, "dist"))) console.log(" ⚠️  Ordner dist fehlt: zuerst « npm run build » ausführen.");
  if (HOST !== "127.0.0.1") console.log(` Im Netzwerk erreichbar (${HOST}), Anmeldung erforderlich`);
  console.log(` Sicherungen: ${BACKUP_ORDNER} (täglich ${BACKUP_STUNDE}:00 Uhr, ${BACKUP_ANZAHL} behalten)${BACKUP_ZIEL ? ` + Kopie nach ${BACKUP_ZIEL}` : ""}`);
  console.log(` Protokoll: ${logDatei()}`);
  console.log(mailer ? ` E-Mail: ${SMTP.host}:${SMTP.port} als ${MAIL_FROM} (Versand ${MAIL_STUNDE}:00 Uhr, Links auf ${APP_URL})` : " E-Mail: nicht eingerichtet (SMTP_HOST in .env)");
  console.log("=".repeat(60));
});
server.on("error", (err) => {
  console.error(err.code === "EADDRINUSE"
    ? `[Start] Port ${PORT} ist schon belegt: läuft die Anwendung bereits (z. B. als Dienst)? Anderen Port mit WEB_PORT in .env wählen.`
    : `[Start] ${err.message}`);
  process.exit(1);
});