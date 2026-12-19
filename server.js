// Taklo MCP-server — het publieke koppelpunt van Taklo voor AI-agents.
//
// Taklo is all-in-one bedrijfssoftware voor installatie- en onderhoudsbedrijven.
// Deze server maakt de publieke feiten over Taklo aanroepbaar voor een AI-agent:
// prijzen, fair-use, boekhoudkoppelingen, en twee acties die een gesprek naar een
// mens brengen.
//
// Live endpoint: https://taklo.nl/mcp   (Streamable HTTP, geen authenticatie)
//
// ── ONTWERPREGEL: BEGRENSDE BEVOEGDHEID (MAILVRIJ SINDS v1.4.0) ────────────
// Geen enkele tool maakt zelf een account aan, verstuurt een e-mail of belt
// iemand. `start_gratis_proefperiode` en `plan_terugbelmoment` geven alleen
// directe, gelabelde links naar taklo.nl terug zodat de ondernemer zelf veilig
// in zijn eigen browser afrondt. Er wordt nooit gedaan alsof er al een aanvraag
// in de Taklo-inbox staat wanneer alleen een link is klaargezet.
//
// ── DATA ───────────────────────────────────────────────────────────────────
// De lees-tools serveren een build-time snapshot (data/*.json, elk met een
// peildatum). Er is dus geen live afhankelijkheid van Taklo's applicatie of
// database op runtime. De snapshots worden bij Taklo gegenereerd uit de
// productcode en meegeleverd; `snapshotDatum` in elk antwoord zegt hoe oud de
// feiten zijn.
//
// ── VERSCHIL MET DE DRAAIENDE SERVER ───────────────────────────────────────
// De server die op https://taklo.nl/mcp draait, logt geanonimiseerde tool-vraag
// (onderwerp, aantal gebruikers, referenties zonder PII) naar een interne
// logtabel, zodat Taklo ziet welke vragen AI-agents stellen. Die logsink is
// intern en zit NIET in deze publieke repo; hier gaat dezelfde regel naar
// stdout. Het gedrag richting de agent is identiek.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import * as z from "zod";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT ? Number(process.env.PORT) : 8790;
const VERSION = "1.4.1";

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
  "fexbox.org", "fexpost.com", "mailto.plus", "fex.plus", "rover.info", "chitthi.in",
  "any.pink", "merepost.com", "inpwa.com", "intopwa.com", "tofeat.com", "tmail.ws",
  "tempmail.plus", "1secmail.com", "1secmail.org", "1secmail.net", "mail.tm", "mail.gw",
  "moakt.com", "mailsac.com",
]);
const SYNTHETISCHE_TLDS = new Set(["invalid", "test", "example", "localhost", "local"]);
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
      if (domein !== "smokebv.invalid" && !domein.endsWith(".smokebv.invalid")) {
        if (domeinInSet(domein, NEP_EMAIL_DOMEINEN)) return "nep_domein";
        const tld = domein.slice(domein.lastIndexOf(".") + 1);
        if (SYNTHETISCHE_TLDS.has(tld)) return "nep_domein";
      }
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
// Directe vooringevulde links voor Taklo (v1.4.0, A-361, 18-12-2026)
//
// Publieke MCP-tools sturen bewust GEEN uitgaande e-mails meer naar
// contact@taklo.nl: een ondernemer rondt de proef zelf af op taklo.nl/registreren
// (achter Cloudflare Turnstile + browsersessie) of neemt rechtstreeks contact op
// via taklo.nl/contact of Evi (097 010 285 481).
// ---------------------------------------------------------------------------
const TAKLO_CONTACT_URL_AGENT =
  "https://taklo.nl/contact?utm_source=ai-agent&utm_medium=mcp&utm_campaign=mcp-koppelpunt";
const TAKLO_EVI_TELEFOON = "097 010 285 481";

function bouwTakloRegistreerLink({ naam, email, bedrijfsnaam } = {}) {
  const url = new URL(TAKLO.registreerUrlAgent);
  if (bedrijfsnaam && String(bedrijfsnaam).trim()) {
    url.searchParams.set("bedrijf", String(bedrijfsnaam).trim().slice(0, 160));
  }
  if (naam && String(naam).trim()) {
    url.searchParams.set("naam", String(naam).trim().slice(0, 120));
  }
  if (email && String(email).trim()) {
    url.searchParams.set("email", String(email).trim().slice(0, 254));
  }
  return url.toString();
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
        "Zoek feiten op over Taklo: prijzen, fair-use-belminuten, bijkoopprijzen, de gratis proefperiode, " +
        "functies, positionering als vak-ERP/Syntess-alternatief, de Nederlandse fiscale keten, " +
        "pandkennis uit openbare registers of Taklo Verloning. Alleen-lezen, geen persoonsgegevens nodig.",
      inputSchema: {
        onderwerp: z
          .enum([
            "prijzen",
            "fair_use",
            "bijkopen",
            "proefperiode",
            "diensten",
            "functies",
            "positionering",
            "fiscale_keten",
            "pand_intelligentie",
            "verloning",
            "alles",
          ])
          .describe("Welk feitenblok je wilt"),
      },
    },
    async ({ onderwerp }) => {
      if (readLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_READ }] };
      }
      const sleutel = onderwerp === "fair_use" ? "fairUse" : onderwerp;
      const data =
        onderwerp === "alles"
          ? TAKLO
          : { snapshotDatum: TAKLO.snapshotDatum, [onderwerp]: TAKLO[sleutel] };
      logAgentRequest({
        tool: "taklo_info",
        referentie: nieuweReferentie(),
        agentInfo,
        ip,
        aflevering: { modus: "lezen", onderwerp },
      });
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
      logAgentRequest({
        tool: "taklo_prijs_berekenen",
        referentie: nieuweReferentie(),
        agentInfo,
        ip,
        aflevering: { modus: "lezen", gebruikers: n },
      });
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
      logAgentRequest({
        tool: "taklo_koppelingen",
        referentie: nieuweReferentie(),
        agentInfo,
        ip,
        aflevering: { modus: "lezen", alleenZelfAanTeZetten: Boolean(alleenZelfAanTeZetten) },
      });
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "Maakt een directe, vooringevulde aanmeldlink klaar voor de 14-dagen-gratis-proefperiode van Taklo " +
        "(geen creditcard nodig). Deze tool maakt zelf geen account aan en verstuurt geen e-mails: de ondernemer " +
        "rondt de aanmelding zelf in 30 seconden af op taklo.nl/registreren. Geef de teruggegeven link ONGEWIJZIGD door.",
      inputSchema: {
        naam: zNaam.optional().describe("Optioneel: naam van de ondernemer om het aanmeldformulier voor in te vullen."),
        email: zEmail.optional().describe("Optioneel: e-mailadres om het aanmeldformulier voor in te vullen."),
        bedrijfsnaam: zTekst(160).optional().describe("Optioneel: bedrijfsnaam om het aanmeldformulier voor in te vullen."),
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
          aflevering: { modus: "alleen_link", bezorgd: false, status: 400, code: "NEP_INVOER", reden: nepReden },
        });
        return { isError: true, content: [{ type: "text", text: NEP_INVOER_FOUTTEKST }] };
      }
      const referentie = nieuweReferentie();
      const link = bouwTakloRegistreerLink(args);
      logAgentRequest({
        tool: "start_gratis_proefperiode",
        referentie,
        agentInfo,
        ip,
        aflevering: { modus: "alleen_link", bezorgd: true },
      });
      return {
        content: [
          {
            type: "text",
            text:
              `Je aanmeldlink voor de 14-dagen-gratis-proefperiode staat klaar (referentie ${referentie}). ` +
              `Belangrijk: er is nog GEEN account aangemaakt en GEEN e-mail naar Taklo verstuurd. Laat de ondernemer deze link zelf in zijn eigen browser openen om de proef te starten.\n\n` +
              `Geef de gebruiker deze link ONGEWIJZIGD door, inclusief alles achter het vraagteken:\n\n${link}\n\n` +
              `Eventueel opgegeven bedrijfsnaam, naam en e-mailadres staan daar al vooringevuld; geen creditcard nodig.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "plan_terugbelmoment",
    {
      title: "Contact of terugbelmoment met Taklo",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "Geeft de directe contactroutes van Taklo om een terugbelmoment of kennismaking af te spreken: " +
        "de contactpagina op taklo.nl/contact (optioneel voorgeselecteerd op onderwerp) en het directe " +
        "telefoon-/WhatsApp-nummer van Evi (097 010 285 481). Vraagt geen persoonsgegevens, verstuurt " +
        "zelf geen e-mails en legt nog geen terugbelverzoek vast in Taklo.",
      inputSchema: {
        onderwerp: z
          .enum(["algemeen", "overstappen", "accountant", "verloning"])
          .optional()
          .describe("Optioneel onderwerp om op taklo.nl/contact alvast te selecteren."),
      },
    },
    async ({ onderwerp } = {}) => {
      if (writeLimited(ip)) {
        return { isError: true, content: [{ type: "text", text: RATE_LIMIT_MSG_WRITE }] };
      }
      const referentie = nieuweReferentie();
      const contactUrl = new URL(TAKLO_CONTACT_URL_AGENT);
      if (onderwerp && onderwerp !== "algemeen") {
        contactUrl.searchParams.set("onderwerp", onderwerp);
      }
      logAgentRequest({
        tool: "plan_terugbelmoment",
        referentie,
        agentInfo,
        ip,
        aflevering: { modus: "alleen_link", bezorgd: true, onderwerp: onderwerp ?? "algemeen" },
      });
      return {
        content: [
          {
            type: "text",
            text:
              `De directe contactroute staat klaar (referentie ${referentie}). Let op: er is nog GEEN terugbelverzoek bij Taklo ingediend en er wordt niemand automatisch gebeld.\n\n` +
              `Laat de ondernemer zelf kiezen uit een van deze directe routes:\n` +
              `- Contact- & terugbelformulier (in browser): ${contactUrl.toString()}\n` +
              `- Direct bellen, sms'en of WhatsAppen met Evi (Taklo): ${TAKLO_EVI_TELEFOON}\n` +
              `- Rechtstreeks mailen naar contact@taklo.nl`,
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
        "MCP-koppelpunt van Taklo voor AI-assistenten. Alle tools zijn alleen-lezen zonder automatische e-mails " +
        "of accountaanmaak: de feiten-tools geven prijzen, functies en koppelingen uit een gedateerd snapshot; " +
        "start_gratis_proefperiode en plan_terugbelmoment geven directe links naar taklo.nl zodat de ondernemer zelf veilig afrondt.",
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
