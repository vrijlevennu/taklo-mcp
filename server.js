// Taklo MCP-server — het publieke koppelpunt van Taklo voor AI-agents.
//
// Taklo is all-in-one bedrijfssoftware voor installatie- en onderhoudsbedrijven.
// Deze server maakt de publieke feiten over Taklo aanroepbaar voor een AI-agent:
// prijzen, fair-use, boekhoudkoppelingen, en twee acties die een gesprek naar een
// mens brengen.
//
// Live endpoint: https://taklo.nl/mcp   (Streamable HTTP, geen authenticatie)
//
// ── ONTWERPREGEL: BEGRENSDE BEVOEGDHEID ────────────────────────────────────
// Geen enkele tool maakt zelf een account aan of belt iemand. Sinds v1.2.0
// (20-10-2026) doen de twee schrijvende tools wél één echte POST naar de
// bestaande publieke contactroute van Taklo (`POST /api/v1/public/contact`,
// dezelfde route als het terugbelformulier op taklo.nl): het verzoek komt
// daardoor echt in de Taklo-inbox binnen en een mens volgt het op. Die route
// draagt zelf de spamafweer en rate limit; deze server bouwt daar niets
// naast en gaat er niet omheen. Faalt de aflevering, dan zegt de tool dat
// eerlijk — er wordt nooit succes gemeld zonder geslaagde aflevering.
// De agent bereidt voor, de mens rondt af op taklo.nl. Wie deze server
// aanpast: houd die grens in stand.
//
// ── DATA ───────────────────────────────────────────────────────────────────
// De lees-tools serveren een build-time snapshot (data/*.json, elk met een
// peildatum). Er is dus geen live afhankelijkheid van Taklo's applicatie of
// database op runtime. De snapshots worden bij Taklo gegenereerd uit de
// productcode en periodiek ververst; `snapshotDatum` in elk antwoord zegt
// hoe oud de feiten zijn.
//
// ── VERSCHIL MET DE DRAAIENDE SERVER ───────────────────────────────────────
// De server die op https://taklo.nl/mcp draait, schrijft de twee schrijvende
// tool-aanroepen naar een interne logtabel, zodat Taklo kan meelezen hoeveel
// agent-verkeer er is. Die logsink is intern en zit NIET in deze publieke
// repo; hier gaat dezelfde regel naar stdout. Het gedrag richting de agent is
// identiek: dezelfde tools, dezelfde antwoorden, dezelfde referentiecode.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import * as z from "zod";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT ? Number(process.env.PORT) : 8790;
const VERSION = "1.3.0";

// ---------------------------------------------------------------------------
// Nepinvoer-filter (A-303, 16-12-2026) — weigert geautomatiseerde scanners
// die tools blind testen met fictieve gegevens (test-naam, ACME Corporation,
// acmecorp.com, 0612345678).
// ---------------------------------------------------------------------------
const NEP_EMAIL_DOMEINEN = new Set([
  "acmecorp.com", "acme.com", "acme.nl", "example.com", "example.org", "example.net",
  "test.com", "test.nl", "fake.com", "fake.nl", "dummy.com", "dummy.nl",
  "mailtest.com", "testmail.com", "nomail.com", "noemail.com", "nonexistent.com",
  "placeholder.com", "invalid.com",
  "euploading.com", "guerrillamailblock.com", "guerrillamail.com", "mailinator.com",
  "yopmail.com", "10minutemail.com", "tempmail.com", "temp-mail.org", "sharklasers.com",
  "trashmail.com", "getnada.com", "dropmail.me", "dispostable.com", "throwawaymail.com",
  "wegwerpemail.nl",
]);
const NEP_NAMEN = new Set([
  "test", "test naam", "testnaam", "test user", "testuser", "test gebruiker", "testgebruiker",
  "test klant", "testklant", "probe", "probe klant", "probe a", "probe b", "probe c", "probe d", "probe t",
  "john doe", "jane doe", "foo", "bar", "foobar", "foo bar", "asdf", "qwerty",
  "lorem ipsum", "dummy", "dummy user", "fake user", "fake name", "example user", "bot test",
]);
const NEP_BEDRIJVEN = new Set([
  "acme", "acme corp", "acme corporation", "acme bv", "acme b v", "acme inc", "acme llc",
  "test bedrijf", "testbedrijf", "test company", "test bv", "test b v",
  "example corp", "example company", "dummy company", "fake company",
  "probe bouw", "probe bouwbedrijf", "probe b bedrijf", "probe c bedrijf",
]);
const DUMMY_TELEFOONS = new Set([
  "0612345678", "31612345678", "0031612345678", "0687654321", "31687654321", "0031687654321",
  "0600000000", "31600000000", "0611111111", "31611111111", "0699999999", "31699999999",
  "0123456789", "1234567890", "00000000", "0000000000", "1111111111", "9999999999",
]);

function normNepLabel(v) {
  return String(v || "").trim().toLowerCase().replace(/[\s_.\-/]+/g, " ").replace(/\s+/g, " ").trim();
}

function domeinInSet(domein, set) {
  if (set.has(domein)) return true;
  let punt = domein.indexOf(".");
  while (punt !== -1) {
    const ouder = domein.slice(punt + 1);
    if (!ouder.includes(".")) break;
    if (set.has(ouder)) return true;
    punt = domein.indexOf(".", punt + 1);
  }
  return false;
}

function detecteerNepInvoerMcp({ naam, email, bedrijfsnaam, telefoon }) {
  if (naam && /<[a-z/!][^>]*>/i.test(String(naam))) return "html_in_naam";
  if (bedrijfsnaam && /<[a-z/!][^>]*>/i.test(String(bedrijfsnaam))) return "html_in_bedrijf";
  if (email) {
    const s = String(email).trim().toLowerCase();
    const at = s.lastIndexOf("@");
    if (at > 0 && at < s.length - 1) {
      const domein = s.slice(at + 1).replace(/\.+$/, "");
      if (domeinInSet(domein, NEP_EMAIL_DOMEINEN)) return "nep_domein";
    }
  }
  const nNaam = normNepLabel(naam);
  if (nNaam && NEP_NAMEN.has(nNaam)) return "nep_naam";
  const nBedrijf = normNepLabel(bedrijfsnaam);
  if (nBedrijf && NEP_BEDRIJVEN.has(nBedrijf)) return "nep_bedrijf";
  if (telefoon) {
    const cijfers = String(telefoon).replace(/\D/g, "");
    if (DUMMY_TELEFOONS.has(cijfers) || /^(?:1)?\d{3}55501\d{2}$/.test(cijfers) || /^55501\d{2}$/.test(cijfers)) {
      return "nep_telefoon";
    }
  }
  return null;
}

const NEP_INVOER_FOUTTEKST =
  "Geweigerd: vul echte contactgegevens in (geen test-, voorbeeld- of wegwerpgegevens zoals test-naam, acmecorp.com of 0612345678). Er is NIETS vastgelegd.";

// ---------------------------------------------------------------------------
// Echte aflevering bij Taklo (sinds v1.2.0, 20-10-2026)
//
// Eén route, as-is: `POST /api/v1/public/contact` op de publieke Taklo-API.
// TAKLO_API_BASE kan dat overschrijven, bijv. voor een proefdraai.
// ---------------------------------------------------------------------------
const TAKLO_API_BASE = (process.env.TAKLO_API_BASE || "https://taklo.nl").replace(/\/+$/, "");

async function verstuurNaarTakloContact(payload) {
  try {
    const res = await fetch(`${TAKLO_API_BASE}/api/v1/public/contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": `taklo-mcp/${VERSION}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* geen JSON-antwoord; status is genoeg */
    }
    if (res.ok) {
      if (res.status === 202 && json?.data?.status === "VERIFICATION_REQUIRED") {
        return {
          bezorgd: true,
          wachtOpBevestiging: true,
          status: res.status,
          aanvraagId: json.data.aanvraagId ?? null,
          email: json.data.email ?? null,
          verlooptOverSeconden: json.data.verlooptOverSeconden ?? 900,
        };
      }
      return { bezorgd: true, wachtOpBevestiging: false, status: res.status };
    }
    const code = json?.error?.code ?? null;
    return { bezorgd: false, status: res.status, code };
  } catch (err) {
    return { bezorgd: false, status: 0, code: "NETWERK", detail: String(err?.message || err).slice(0, 200) };
  }
}

async function bevestigBijTakloContact({ aanvraagId, code }) {
  try {
    const res = await fetch(`${TAKLO_API_BASE}/api/v1/public/contact/bevestig`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": `taklo-mcp/${VERSION}` },
      body: JSON.stringify({ aanvraagId, code }),
      signal: AbortSignal.timeout(10_000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* geen JSON-antwoord */
    }
    if (res.ok) {
      return {
        bevestigd: true,
        status: res.status,
        requestType: json?.data?.requestType ?? null,
        message: json?.data?.message ?? null,
      };
    }
    return {
      bevestigd: false,
      status: res.status,
      code: json?.error?.code ?? null,
      message: json?.error?.message ?? null,
    };
  } catch (err) {
    return { bevestigd: false, status: 0, code: "NETWERK", detail: String(err?.message || err).slice(0, 200) };
  }
}

// Eerlijke fouttekst: nep-succes is hier de hoofdzonde. Geen vrije tekst van
// de aanroeper terug-echoën, alleen de uitkomst.
function afleverFoutTekst(uitkomst, wat) {
  if (uitkomst.code === "NEP_INVOER") {
    return NEP_INVOER_FOUTTEKST;
  }
  if (uitkomst.code === "WEGWERP_EMAIL") {
    return (
      `Taklo accepteert geen tijdelijk wegwerp- of voorbeeld-e-mailadres. Gebruik een echt zakelijk of persoonlijk ` +
      `e-mailadres. Het ${wat} is NIET vastgelegd.`
    );
  }
  if (uitkomst.code === "VERIFICATIE_RATE_LIMIT") {
    return `Er zijn kort achter elkaar te veel bevestigingsmails aangevraagd. Wacht een kwartier en probeer het opnieuw.`;
  }
  if (uitkomst.code === "FORM_SPAM") {
    return (
      `Taklo heeft dit ${wat} geweigerd (automatische misbruikcontrole). Er is NIETS vastgelegd. ` +
      `Is dit een vergissing, neem dan rechtstreeks contact op via https://taklo.nl/contact.`
    );
  }
  if (uitkomst.status === 429) {
    return `Taklo ontvangt op dit moment te veel verzoeken; het ${wat} is NIET vastgelegd. Probeer het over een minuut opnieuw.`;
  }
  if (uitkomst.status === 400) {
    return `Taklo accepteerde de gegevens niet (controleer naam, e-mailadres en telefoonnummer). Het ${wat} is NIET vastgelegd.`;
  }
  return (
    `Taklo is op dit moment niet bereikbaar` +
    (uitkomst.status ? ` (status ${uitkomst.status})` : ` (geen verbinding)`) +
    `. Het ${wat} is NIET vastgelegd — probeer het later opnieuw of gebruik https://taklo.nl/contact.`
  );
}

// ---------------------------------------------------------------------------
// Data-snapshots
// ---------------------------------------------------------------------------
const dataFile = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, "data", name), "utf8"));
const TAKLO = dataFile("taklo-feiten.json");
const TAKLO_KOPPELINGEN = dataFile("taklo-koppelingen.json");

// ---------------------------------------------------------------------------
// Toegestane Host-headers (DNS-rebinding-bescherming van de SDK)
// "localhost" staat erbij zodat de container-healthcheck zichzelf kan bereiken.
// ---------------------------------------------------------------------------
const ALLOWED_HOSTS = ["taklo.nl", "www.taklo.nl", "localhost"];

// ---------------------------------------------------------------------------
// Meelezen: alleen een regel naar stdout.
// In de door Taklo gehoste versie gaat deze regel óók naar een interne tabel;
// die sink zit bewust niet in deze publieke repo. Falen mag de tool-aanroep
// nooit laten mislukken — de aanroeper krijgt zijn referentie hoe dan ook.
// ---------------------------------------------------------------------------
function logAgentRequest({ tool, referentie, agentInfo, ip, aflevering }) {
  try {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), tool, referentie, ip, agentInfo, aflevering }),
    );
  } catch {
    // bewust stil: loggen mag de aanroep niet breken
  }
}

function nieuweReferentie() {
  return `MCP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

// ---------------------------------------------------------------------------
// Rate limiting: token bucket per IP, apart voor lezen en schrijven.
//
// LET OP bij hergebruik: de emmers staan in het geheugen van dit proces en
// tellen per IP. Staat er een gateway of proxy voor die namens anderen
// aanroept, dan zien alle gebruikers samen één emmer.
// ---------------------------------------------------------------------------
const buckets = new Map();
function rateLimited(key, { max, windowMs }) {
  const now = Date.now();
  const bucket = buckets.get(key) ?? { count: 0, windowStart: now };
  if (now - bucket.windowStart > windowMs) {
    bucket.count = 0;
    bucket.windowStart = now;
  }
  bucket.count += 1;
  buckets.set(key, bucket);
  return bucket.count > max;
}
// Opruiming zodat de Map niet onbegrensd groeit over een lange uptime.
setInterval(() => {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [key, b] of buckets) if (b.windowStart < cutoff) buckets.delete(key);
}, 5 * 60_000).unref();

// Gateways bundelen al hun gebruikers achter enkele IP's; lezen is een
// statisch snapshot en mag dus ruim. De globale plafonds beschermen het
// proces en de ontvanger van de verzoeken, niet het IP.
const READ_LIMIT = { max: 240, windowMs: 60_000 };
const WRITE_LIMIT = { max: 5, windowMs: 60_000 };
const READ_GLOBAL = { max: 1200, windowMs: 60_000 };
const WRITE_GLOBAL = { max: 20, windowMs: 60_000 };
const readLimited = (ip) => rateLimited(`read:${ip}`, READ_LIMIT) || rateLimited("read:*", READ_GLOBAL);
const writeLimited = (ip) => rateLimited(`write:${ip}`, WRITE_LIMIT) || rateLimited("write:*", WRITE_GLOBAL);

// Ontdubbeling: hetzelfde contactgegeven krijgt binnen 24 uur dezelfde
// referentie terug in plaats van een nieuw verzoek. In-geheugen, met opzet.
const recenteVerzoeken = new Map();
const DEDUPE_MS = 24 * 60 * 60_000;
const dedupeKey = (tool, contact) => `${tool}:${String(contact).toLowerCase().replace(/[\s()+-]/g, "")}`;
function eerdereReferentie(tool, contact) {
  if (!contact) return null;
  const rij = recenteVerzoeken.get(dedupeKey(tool, contact));
  return rij && Date.now() - rij.ts < DEDUPE_MS ? rij.referentie : null;
}
function onthoudReferentie(tool, contact, referentie) {
  if (contact) recenteVerzoeken.set(dedupeKey(tool, contact), { referentie, ts: Date.now() });
}
setInterval(() => {
  const cutoff = Date.now() - DEDUPE_MS;
  for (const [key, rij] of recenteVerzoeken) if (rij.ts < cutoff) recenteVerzoeken.delete(key);
}, 60 * 60_000).unref();

const RATE_LIMIT_MSG_READ = "Te veel aanvragen. Max 240 lees-acties per minuut per IP-adres. Probeer over een minuut opnieuw.";
const RATE_LIMIT_MSG_WRITE = "Te veel aanvragen. Max 5 schrijvende acties per minuut per IP-adres. Probeer over een minuut opnieuw.";

// ---------------------------------------------------------------------------
// Validatie-helpers (zod). Vrije tekst van de aanroeper wordt nooit terug-
// geëchood in de bevestiging — alleen een referentiecode.
// ---------------------------------------------------------------------------
const zNaam = z.string().min(2).max(160);
const zEmail = z.string().email().max(200);
const zTelefoon = z
  .string()
  .min(6)
  .max(40)
  .regex(/^[0-9+()\-\s]{6,40}$/, "Geen geldig telefoonnummer (alleen cijfers, +, -, spaties en haakjes)");
const zTekst = (max) => z.string().min(2).max(max);
// De publieke Taklo-contactroute eist 8-20 tekens voor `phone`; strakker
// valideren dan het algemene zTelefoon voorkomt dat een aanroep hier slaagt
// en daar op een 400 strandt.
const zTelefoonTaklo = zTelefoon.refine((t) => {
  const kaal = t.trim();
  return kaal.length >= 8 && kaal.length <= 20;
}, "Telefoonnummer moet 8 tot 20 tekens zijn");

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
function registerTaklo(server, { ip, agentInfo }) {
  server.registerTool(
    "taklo_info",
    {
      title: "Taklo info opzoeken",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description:
        "Zoek feiten op over Taklo: prijzen, fair-use-belminuten, bijkoopprijzen, de gratis proefperiode of een " +
        "algemene omschrijving van de dienst. Alleen-lezen, geen persoonsgegevens nodig.",
      inputSchema: {
        onderwerp: z
          .enum(["prijzen", "fair_use", "bijkopen", "proefperiode", "diensten", "alles"])
          .describe("Welk feitenblok je wilt"),
      },
    },
    async ({ onderwerp }) => {
      if (readLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_READ }] };
      }
      const data = onderwerp === "alles" ? TAKLO : { snapshotDatum: TAKLO.snapshotDatum, [onderwerp]: TAKLO[onderwerp] };
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    },
  );

  // ─────────────────────────────────────────────────────────────────────────
  // taklo_prijs_berekenen — alleen-lezen, geen externe aanroep.
  //
  // Alleen de VORM van de formule staat hier:
  //     basis + extra * (min(max(1, n), 50) - 1)
  // De getallen komen uit het feitenbestand en kunnen dus niet los verouderen.
  //
  // Bedragen zijn EX BTW (b2b). Dat moet in élk antwoord staan: een assistent
  // die een bedrag doorvertelt zonder die vermelding laat de lezer een
  // verkeerde vergelijking maken.
  // ─────────────────────────────────────────────────────────────────────────
  server.registerTool(
    "taklo_prijs_berekenen",
    {
      title: "Bereken de maandprijs van Taklo",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description:
        "Reken uit wat Taklo per maand kost voor een opgegeven aantal gebruikers. Geeft de opbouw " +
        "erbij (bedrijfsbasis plus extra gebruikers) en vermeldt dat bedragen exclusief btw zijn. " +
        "Alleen-lezen, geen persoonsgegevens nodig.",
      inputSchema: {
        gebruikers: z
          .number()
          .int()
          .min(1)
          .max(50)
          .describe("Aantal gebruikers (1 tot en met 50). De eerste gebruiker zit in de basis."),
      },
    },
    async ({ gebruikers }) => {
      if (readLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_READ }] };
      }
      const n = Math.min(Math.max(1, Math.round(gebruikers)), 50);
      const basis = TAKLO.prijzen.bedrijfsbasisPerMaandEuro;
      const perExtra = TAKLO.prijzen.perExtraGebruikerPerMaandEuro;
      const extraGebruikers = n - 1;
      const totaalPerMaand = basis + perExtra * extraGebruikers;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                gebruikers: n,
                bedrijfsbasisPerMaandEuro: basis,
                extraGebruikers,
                perExtraGebruikerPerMaandEuro: perExtra,
                totaalPerMaandEuro: totaalPerMaand,
                totaalPerJaarEuro: totaalPerMaand * 12,
                btw: TAKLO.prijzen.btw,
                opbouw:
                  `€ ${basis} bedrijfsbasis (1e gebruiker inbegrepen)` +
                  (extraGebruikers > 0
                    ? ` + ${extraGebruikers} × € ${perExtra} extra gebruiker = € ${totaalPerMaand} per maand`
                    : ` = € ${totaalPerMaand} per maand`) +
                  `, ${TAKLO.prijzen.btwKort}.`,
                inbegrepen:
                  "Alle functies zitten op elk plan. Het aantal gebruikers bepaalt de prijs en de " +
                  "fair-use-bundel, niet welke functies je krijgt.",
                snapshotDatum: TAKLO.snapshotDatum,
                prijzenUrl: "https://taklo.nl/prijzen",
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // ─────────────────────────────────────────────────────────────────────────
  // taklo_koppelingen — alleen-lezen, uit het snapshot.
  //
  // Beantwoordt de vraag die een ondernemer echt stelt: "kan ik dit zelf
  // aanzetten of moet ik een traject in?" Die nuance staat per pakket in het
  // snapshot, niet hier.
  // ─────────────────────────────────────────────────────────────────────────
  server.registerTool(
    "taklo_koppelingen",
    {
      title: "Boekhouding & koppelingen van Taklo",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description:
        "Taklo is zelf een volwaardig facturatie- en boekhoudpakket: facturen, offertes, btw-aangifte en " +
        "e-facturatie via Peppol zitten erin, zonder extern boekhoudpakket. Deze tool geeft wat Taklo zelf " +
        "regelt en met welke externe boekhoudpakketten het daarnaast koppelt, en per pakket of een " +
        "ondernemer de koppeling zelf kan aanzetten of dat er een stap bij de leverancier nodig is. " +
        "Alleen-lezen, geen persoonsgegevens nodig.",
      inputSchema: {
        alleenZelfAanTeZetten: z
          .boolean()
          .optional()
          .describe("Alleen de pakketten teruggeven die je zelf kunt aanzetten."),
      },
    },
    async ({ alleenZelfAanTeZetten }) => {
      if (readLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_READ }] };
      }
      const pakketten = alleenZelfAanTeZetten
        ? TAKLO_KOPPELINGEN.pakketten.filter((p) => p.zelfAanTeZetten)
        : TAKLO_KOPPELINGEN.pakketten;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                snapshotDatum: TAKLO_KOPPELINGEN.snapshotDatum,
                omschrijving: TAKLO_KOPPELINGEN.omschrijving,
                aantal: TAKLO_KOPPELINGEN.aantal,
                aantalZelfAanTeZetten: TAKLO_KOPPELINGEN.aantalZelfAanTeZetten,
                pakketten,
                peppol: TAKLO_KOPPELINGEN.peppol,
                meerUrl: TAKLO_KOPPELINGEN.meerUrl,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "start_gratis_proefperiode",
    {
      title: "Start de gratis proefperiode van Taklo",
      // Schrijvend maar niet destructief: legt een lead vast via Taklo's
      // publieke contactroute en geeft de registreer-link terug; er wordt
      // geen account aangemaakt.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Zet bij Taklo een aanvraag klaar voor de 14-dagen-gratis-proefperiode (als lead via Taklo's contactroute) " +
        "en geeft de registreer-link terug. Taklo stuurt eerst een bevestigingsmail met 6-cijferige code en 1-klik knop " +
        "naar het opgegeven e-mailadres: pas na bevestiging (via tool `bevestig_aanvraag` of door de gebruiker via de " +
        "1-klik knop) wordt het verzoek naar Taklo doorgestuurd. Deze tool maakt ZELF geen account aan. " +
        "Geef de teruggegeven link ONGEWIJZIGD door aan de gebruiker.",
      inputSchema: {
        naam: zNaam,
        email: zEmail.describe("E-mailadres van de aanvrager; hierop komt de ontvangstbevestiging binnen."),
        telefoon: zTelefoonTaklo.optional(),
        bedrijfsnaam: zTekst(160).optional(),
      },
    },
    async (args) => {
      if (writeLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_WRITE }] };
      }
      const nepReden = detecteerNepInvoerMcp(args);
      if (nepReden) {
        logAgentRequest({
          tool: "start_gratis_proefperiode",
          referentie: nieuweReferentie(),
          agentInfo,
          ip,
          aflevering: { bezorgd: false, status: 400, code: "NEP_INVOER", reden: nepReden },
        });
        return { isError: true, content: [{ type: "text", text: NEP_INVOER_FOUTTEKST }] };
      }
      // BEGRENSDE BEVOEGDHEID (ongewijzigd). Deze tool maakt GEEN account aan;
      // hij legt alleen een lead vast via de bestaande publieke contactroute.
      // De mens rondt zelf af op /registreren met zijn eigen e-mailadres, met
      // alle bestaande registratie-eisen. Verander dat nooit in een directe
      // aanmaak.
      const link = TAKLO.registreerUrlAgent;
      const linkTekst =
        `Geef de gebruiker deze link ONGEWIJZIGD, inclusief alles achter het vraagteken:\n\n${link}\n\n` +
        `Daar start hij zelf de 14-dagen-gratis-proefperiode (geen creditcard nodig). Hij vult daar zijn eigen ` +
        `e-mailadres in; dat is met opzet — een proef hoort bij een mens, niet bij een assistent.`;
      const eerder = eerdereReferentie("start_gratis_proefperiode", args.email);
      if (eerder) {
        return {
          content: [
            {
              type: "text",
              text:
                `Voor dit e-mailadres is de afgelopen 24 uur al een proef-aanvraag bij Taklo vastgelegd ` +
                `(referentie ${eerder}); er is geen tweede verzoek ingediend. ${linkTekst}`,
            },
          ],
        };
      }
      const referentie = nieuweReferentie();
      const toelichting = [
        "Wil de 14-dagen-gratis-proefperiode van Taklo starten.",
        args.bedrijfsnaam ? `Bedrijf: ${args.bedrijfsnaam}` : null,
        `Aangevraagd via een AI-assistent (MCP-referentie ${referentie}).`,
      ]
        .filter(Boolean)
        .join("\n");
      const uitkomst = await verstuurNaarTakloContact({
        name: args.naam,
        email: args.email,
        phone: args.telefoon,
        company: args.bedrijfsnaam,
        message: toelichting,
        customerMessage: toelichting,
        source: "mcp-ai-agent",
      });
      logAgentRequest({ tool: "start_gratis_proefperiode", referentie, agentInfo, ip, aflevering: uitkomst });
      if (!uitkomst.bezorgd) {
        // Eerlijk falen, maar de kern van deze tool (de registreerlink) blijft
        // bruikbaar: de registratie loopt niet via de contactroute.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `${afleverFoutTekst(uitkomst, "proef-verzoek")}\n\nDe proef zelf starten kan wél gewoon. ${linkTekst}`,
            },
          ],
        };
      }
      if (uitkomst.wachtOpBevestiging && uitkomst.aanvraagId) {
        return {
          content: [
            {
              type: "text",
              text:
                `Proef-aanvraag klaargezet bij Taklo (referentie ${referentie}, aanvraagId ${uitkomst.aanvraagId}), ` +
                `wacht op e-mailbevestiging (15 minuten geldig). Er is een 6-cijferige bevestigingscode én een ` +
                `1-klik bevestigingsknop verstuurd naar het opgegeven e-mailadres. ` +
                `Heb je toegang tot de mailbox (of geeft de gebruiker je de 6-cijferige code), roep dan direct ` +
                `\`bevestig_aanvraag\` aan met aanvraagId="${uitkomst.aanvraagId}" en code="<6 cijfers>". ` +
                `Anders klikt de gebruiker zelf in zijn mail op "Aanvraag bevestigen". Pas ná bevestiging wordt ` +
                `het verzoek naar Taklo doorgestuurd.\n\n${linkTekst}`,
            },
          ],
        };
      }
      onthoudReferentie("start_gratis_proefperiode", args.email, referentie);
      return {
        content: [
          {
            type: "text",
            text:
              `Proef-aanvraag vastgelegd bij Taklo (referentie ${referentie}). De aanvrager krijgt op het opgegeven ` +
              `e-mailadres een ontvangstbevestiging en een mens volgt het verzoek op. Er is nog GEEN account ` +
              `aangemaakt — dat doet de gebruiker zelf. ${linkTekst}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "plan_terugbelmoment",
    {
      title: "Plan een terugbelmoment met Taklo",
      // Schrijvend maar niet destructief: zet een echt terugbelverzoek in de
      // Taklo-inbox; een mens belt terug, er wordt niet automatisch gebeld.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Zet een terugbelverzoek bij Taklo klaar. Taklo stuurt eerst een bevestigingsmail met 6-cijferige code en " +
        "1-klik knop naar het opgegeven e-mailadres: pas na bevestiging (via tool `bevestig_aanvraag` of via de " +
        "1-klik knop door de gebruiker) komt het verzoek in de Taklo-inbox en belt een mens terug.",
      inputSchema: {
        naam: zNaam,
        email: zEmail.describe("E-mailadres van de aanvrager; hierop komt de ontvangstbevestiging binnen."),
        telefoon: zTelefoonTaklo,
        voorkeursmoment: zTekst(200).describe('Bijv. "morgenochtend" of "vrijdag na 14:00"'),
        reden: zTekst(2000).optional(),
      },
    },
    async (args) => {
      if (writeLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_WRITE }] };
      }
      const nepReden = detecteerNepInvoerMcp(args);
      if (nepReden) {
        logAgentRequest({
          tool: "plan_terugbelmoment",
          referentie: nieuweReferentie(),
          agentInfo,
          ip,
          aflevering: { bezorgd: false, status: 400, code: "NEP_INVOER", reden: nepReden },
        });
        return { isError: true, content: [{ type: "text", text: NEP_INVOER_FOUTTEKST }] };
      }
      const eerder = eerdereReferentie("plan_terugbelmoment", args.telefoon);
      if (eerder) {
        return {
          content: [
            {
              type: "text",
              text:
                `Voor dit telefoonnummer loopt de afgelopen 24 uur al een terugbelverzoek bij Taklo ` +
                `(referentie ${eerder}); er is geen tweede verzoek ingediend.`,
            },
          ],
        };
      }
      const referentie = nieuweReferentie();
      // De referentie gaat mee in de tekst: zo is de rij in Taklo terug te
      // koppelen aan de meeleeslog, en is elke inzending uniek — de
      // herhaalde-tekst-spamdetector van de contactroute mag twee verschillende
      // aanvragers met hetzelfde voorkeursmoment niet als botcampagne zien.
      const toelichting = [
        `Voorkeursmoment: ${args.voorkeursmoment}`,
        args.reden ? `Reden: ${args.reden}` : null,
        `Aangevraagd via een AI-assistent (MCP-referentie ${referentie}).`,
      ]
        .filter(Boolean)
        .join("\n");
      const uitkomst = await verstuurNaarTakloContact({
        name: args.naam,
        email: args.email,
        phone: args.telefoon,
        terugbellen: true,
        message: toelichting,
        customerMessage: toelichting,
        source: "mcp-ai-agent",
      });
      logAgentRequest({ tool: "plan_terugbelmoment", referentie, agentInfo, ip, aflevering: uitkomst });
      if (!uitkomst.bezorgd) {
        return { isError: true, content: [{ type: "text", text: afleverFoutTekst(uitkomst, "terugbelverzoek") }] };
      }
      if (uitkomst.wachtOpBevestiging && uitkomst.aanvraagId) {
        return {
          content: [
            {
              type: "text",
              text:
                `Terugbelverzoek klaargezet bij Taklo (referentie ${referentie}, aanvraagId ${uitkomst.aanvraagId}), ` +
                `wacht op e-mailbevestiging (15 minuten geldig). Er is een 6-cijferige bevestigingscode én een ` +
                `1-klik bevestigingsknop verstuurd naar het opgegeven e-mailadres. ` +
                `Heb je toegang tot de mailbox (of geeft de gebruiker je de 6-cijferige code), roep dan direct ` +
                `\`bevestig_aanvraag\` aan met aanvraagId="${uitkomst.aanvraagId}" en code="<6 cijfers>". ` +
                `Anders klikt de gebruiker zelf in zijn mail op "Aanvraag bevestigen". Pas ná bevestiging wordt ` +
                `het verzoek in de Taklo-inbox gezet en belt een mens terug.`,
            },
          ],
        };
      }
      onthoudReferentie("plan_terugbelmoment", args.telefoon, referentie);
      return {
        content: [
          {
            type: "text",
            text:
              `Terugbelverzoek vastgelegd bij Taklo (referentie ${referentie}). Het staat nu als terugbelverzoek in ` +
              `de Taklo-inbox; een mens belt terug op het opgegeven nummer — er wordt niet automatisch gebeld. ` +
              `De aanvrager krijgt op het opgegeven e-mailadres een ontvangstbevestiging.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "bevestig_aanvraag",
    {
      title: "Bevestig een Taklo-aanvraag met 6-cijferige mailcode",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Rond een openstaande Taklo-proef- of terugbelaanvraag af met het aanvraagId en de 6-cijferige " +
        "bevestigingscode uit de e-mail (voor een AI-assistent met mailtoegang of wanneer de gebruiker de code " +
        "doorgeeft). Pas na bevestiging wordt de aanvraag naar Taklo doorgestuurd.",
      inputSchema: {
        aanvraagId: z.string().uuid().describe("Het aanvraagId dat start_gratis_proefperiode of plan_terugbelmoment teruggaf."),
        code: z
          .string()
          .trim()
          .regex(/^[0-9\s-]{6,12}$/, "Geef de 6-cijferige bevestigingscode uit de e-mail op."),
      },
    },
    async (args) => {
      if (writeLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_WRITE }] };
      }
      const uitkomst = await bevestigBijTakloContact({
        aanvraagId: args.aanvraagId,
        code: args.code,
      });
      logAgentRequest({
        tool: "bevestig_aanvraag",
        referentie: args.aanvraagId,
        agentInfo,
        ip,
        aflevering: { bevestigd: uitkomst.bevestigd, status: uitkomst.status, code: uitkomst.code ?? null },
      });
      if (!uitkomst.bevestigd) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                uitkomst.message ||
                "Bevestigen mislukt. Controleer of het aanvraagId en de 6-cijferige code kloppen en nog niet verlopen zijn.",
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text:
              uitkomst.message ||
              "Aanvraag definitief bevestigd en direct doorgestuurd naar Taklo. Een mens volgt het verzoek op.",
          },
        ],
      };
    },
  );
}

// ---------------------------------------------------------------------------
// Server-instantie per verzoek (stateless Streamable HTTP)
// ---------------------------------------------------------------------------
function buildServer(ip, agentInfo) {
  const server = new McpServer(
    { name: "taklo-evi", version: VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "Taklo MCP-server — de ingang van Taklo voor AI-agents. De lees-tools geven feiten uit een gedateerd snapshot. " +
        "De schrijvende tools leggen een verzoek vast en geven een referentiecode terug; een mens volgt het op — " +
        "er wordt nooit automatisch een account aangemaakt of gebeld.",
    },
  );
  registerTaklo(server, { ip, agentInfo });
  return server;
}

// ---------------------------------------------------------------------------
// Express-app
// ---------------------------------------------------------------------------
const app = createMcpExpressApp({ host: "0.0.0.0", allowedHosts: ALLOWED_HOSTS });
app.set("trust proxy", true);

app.get("/health", (_req, res) => {
  res.json({ status: "ok", version: VERSION });
});

app.post("/mcp", async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "onbekend";
  // De User-Agent is het enige wat een stateless Streamable-HTTP-POST over de
  // aanroeper prijsgeeft (clientInfo komt alleen bij `initialize` binnen, en dat
  // is een ander verzoek naar een andere server-instantie).
  const agentInfo = { userAgent: (req.headers["user-agent"] || "").slice(0, 300) };
  const server = buildServer(ip, agentInfo);
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    res.on("close", () => {
      transport.close();
      server.close();
    });
  } catch (error) {
    console.error("Error handling MCP request:", error);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
});

// 405 op GET/DELETE is correct voor een stateless Streamable-HTTP-server: er is
// geen sessie om te heropenen of te sluiten. Gebruik /health als healthcheck.
app.get("/mcp", (_req, res) => {
  res.writeHead(405).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }));
});
app.delete("/mcp", (_req, res) => {
  res.writeHead(405).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }));
});

app.listen(PORT, "0.0.0.0", (error) => {
  if (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
  console.log(`taklo-mcp luistert op :${PORT}/mcp`);
});

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
