const TaskModel = require("../Models/TaskModels");
const NailBooking = require("../Models/NailBookingModel");

// Calendarele salonului: fiecare meșter are calendarul lui. La estetică: o programare
// pe oră (sloturi fixe de o oră). La unghii: intervale după durata serviciului, care nu
// se pot suprapune. Între cei doi meșteri nu există nicio legătură.
const CALENDARS = {
  esthetique: { id: "esthetique", label: "Esthétique", model: TaskModel },
  ongles: { id: "ongles", label: "Ongles", model: NailBooking },
};
const CALENDAR_IDS = Object.keys(CALENDARS);
const DEFAULT_CALENDAR = "esthetique";

// Serviciile meșterului de unghii, cu durata fiecăruia (minute). Numele trebuie să fie
// EXACT cele din site (src/utils/ongles.ts) și din panoul admin (src/lib/ongles.ts);
// orice alt serviciu e la estetică (o oră fixă, ca înainte).
const NAIL_SERVICE_LIST = [
  { service: "Manucure simple", duration: 30 },
  { service: "Pose de vernis semi-permanent", duration: 60 },
  { service: "Pose complète avec capsules (tips)", duration: 60 },
  { service: "Pose complète Pop-it – Taille courte", duration: 120 },
  { service: "Pose complète Pop-it – Taille moyenne", duration: 150 },
  { service: "Pose complète Pop-it – Taille longue", duration: 180 },
  { service: "Retouche / Remplissage (gel)", duration: 60 },
  { service: "Dépose complète (gel) avec soin", duration: 30 },
];
const NAIL_SERVICES = NAIL_SERVICE_LIST.map((s) => s.service);

// Comparare tolerantă: majuscule, diacritice, apostrof/cratimă și spații nu contează.
const norm = (s) =>
  String(s == null ? "" : s)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’`]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
const NAIL_SET = new Set(NAIL_SERVICES.map(norm));
const NAIL_DURATION = new Map(NAIL_SERVICE_LIST.map((s) => [norm(s.service), s.duration]));

// Programul meșterului de unghii (același ca al salonului): începe cel mai devreme la
// 10h00 și se termină cel târziu la 19h00; orele de început din 15 în 15 minute.
const NAIL_DAY_START = 10 * 60;
const NAIL_DAY_END = 19 * 60;
const NAIL_STEP = 15;

// Durata (minute) unui serviciu de unghii, sau null pentru estetică.
const nailDuration = (service) => NAIL_DURATION.get(norm(service)) || null;

// „14h15" / „14:15" / „14h" → minute de la miezul nopții (sau null).
function timeToMinutes(time) {
  const m = /^(\d{1,2})(?:[h:.](\d{2})?)?$/.exec(String(time == null ? "" : time).trim().toLowerCase().replace(/\s+/g, ""));
  if (!m) return null;
  const h = +m[1];
  const min = m[2] ? +m[2] : 0;
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
const minutesToTime = (n) => `${String(Math.floor(n / 60)).padStart(2, "0")}h${String(n % 60).padStart(2, "0")}`;

// Ora de început a unei programări la unghii, în forma canonică „HHhMM" — sau null
// dacă nu e în program (pas de 15 min, între 10h00 și ora la care serviciul se
// termină până la 19h00).
function canonicalNailTime(time, duration) {
  const start = timeToMinutes(time);
  if (start == null || start % NAIL_STEP !== 0) return null;
  if (start < NAIL_DAY_START || start + (duration || 0) > NAIL_DAY_END) return null;
  return minutesToTime(start);
}

// Intervalul unei programări la unghii (minute), după durata salvată sau a serviciului.
function nailInterval(b) {
  const start = timeToMinutes(b && b.time);
  if (start == null) return null;
  const duration = Number(b.duration) > 0 ? Number(b.duration) : nailDuration(b.service) || 60;
  return { start, end: start + duration };
}
const overlaps = (a, b) => !!a && !!b && a.start < b.end && b.start < a.end;

// „14h15 – 15h20" pentru o programare la unghii; ora simplă pentru estetică.
function timeLabel(b) {
  if (!b) return "";
  const d = Number(b.duration) > 0 ? Number(b.duration) : nailDuration(b.service);
  const start = timeToMinutes(b.time);
  if (!d || start == null) return String(b.time || "");
  return `${minutesToTime(start)} – ${minutesToTime(start + d)}`;
}

const isCalendarId = (id) => Object.prototype.hasOwnProperty.call(CALENDARS, id);
const calendarOfService = (service) => (NAIL_SET.has(norm(service)) ? "ongles" : DEFAULT_CALENDAR);
const modelOf = (id) => (isCalendarId(id) ? CALENDARS[id] : CALENDARS[DEFAULT_CALENDAR]).model;
const calendarLabel = (id) => (isCalendarId(id) ? CALENDARS[id] : CALENDARS[DEFAULT_CALENDAR]).label;

// Unde e o programare (id-urile sunt unice în toate calendarele)?
async function findBookingAnywhere(id) {
  for (const cal of CALENDAR_IDS) {
    const doc = await CALENDARS[cal].model.findById(id).lean();
    if (doc) return { calendar: cal, doc };
  }
  return null;
}

async function existsAnywhere(id) {
  for (const cal of CALENDAR_IDS) if (await CALENDARS[cal].model.exists({ _id: id })) return true;
  return false;
}

// Adresa meșterului de unghii: variabila de mediu NAIL_TECH_EMAIL (pe Render), altfel
// adresa ei. Setată explicit goală („") → emailul separat către meșter nu pleacă.
const DEFAULT_NAIL_TECH_EMAIL = "manucure.basilix@gmail.com";
const nailTechEmail = () =>
  String(process.env.NAIL_TECH_EMAIL == null ? DEFAULT_NAIL_TECH_EMAIL : process.env.NAIL_TECH_EMAIL).trim();

// Perioade în care miercurile SUNT disponibile (excepție de la „miercurea nu lucrează"),
// cerută de salon: decembrie 2026. Din ianuarie 2027 miercurile sunt din nou închise.
// Aceeași listă e pe site (src/utils/ongles.ts) și în admin (src/lib/ongles.ts).
const NAIL_OPEN_WEDNESDAYS = [["2026-12-01", "2026-12-31"]];

// ---- Zilele în care meșterul de manichiură NU lucrează (doar programările la unghii) ----
// În fiecare miercuri + perioadele de mai jos (inclusiv capetele). Estetica nu e afectată.
// Aceeași listă e pe site (src/utils/ongles.ts) și în admin (src/lib/ongles.ts).
const NAIL_CLOSED_RANGES = [
  ["2027-01-15", "2027-01-21"],
  ["2027-02-09", "2027-02-11"],
];
// data: "YYYY-MM-DD" sau "DD-MM-YYYY"
function isNailClosedDay(data) {
  const s = String(data || "").trim();
  let iso = s;
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
  if (m) iso = `${m[3]}-${m[2]}-${m[1]}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [y, mo, d] = iso.split("-").map(Number);
  if (new Date(Date.UTC(y, mo - 1, d)).getUTCDay() === 3 && !NAIL_OPEN_WEDNESDAYS.some(([from, to]) => iso >= from && iso <= to)) return true; // miercuri (în afară de excepții)
  return NAIL_CLOSED_RANGES.some(([from, to]) => iso >= from && iso <= to);
}

module.exports = {
  NAIL_CLOSED_RANGES,
  NAIL_OPEN_WEDNESDAYS,
  isNailClosedDay,
  CALENDARS,
  CALENDAR_IDS,
  DEFAULT_CALENDAR,
  NAIL_SERVICES,
  NAIL_SERVICE_LIST,
  NAIL_DAY_START,
  NAIL_DAY_END,
  NAIL_STEP,
  nailDuration,
  timeToMinutes,
  minutesToTime,
  canonicalNailTime,
  nailInterval,
  overlaps,
  timeLabel,
  isCalendarId,
  calendarOfService,
  modelOf,
  calendarLabel,
  findBookingAnywhere,
  existsAnywhere,
  nailTechEmail,
};
