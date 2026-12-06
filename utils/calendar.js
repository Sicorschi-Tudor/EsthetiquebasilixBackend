const moment = require("moment-timezone");
const { nailDuration } = require("./calendars");

// Durata evenimentului din calendar: a serviciului de unghii, altfel o oră (estetică).
const durationOf = (b) => (Number(b && b.duration) > 0 ? Number(b.duration) : nailDuration(b && b.service) || 60);

const TZ = "Europe/Brussels";
const LOCATION = "Avenue Charles-Quint 420, 1082 Berchem-Sainte-Agathe, Bruxelles";
const CLINIC_PHONE = "02 354 57 98";
const BACKEND_BASE = "https://esthetiquebasilixbackend.onrender.com";

// Normalizează data la yyyy-MM-dd (acceptă și dd-MM-yyyy)
function normDate(d) {
  if (!d) return d;
  const s = String(d).trim();
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return s;
}

// "12h00" -> { hour: 12, minute: 0 }
function parseTime(time) {
  const [h, m] = String(time || "").split("h");
  return { hour: parseInt(h, 10) || 0, minute: parseInt(m, 10) || 0 };
}

// Momentul de start al programării, în fusul orar Bruxelles
function startMoment(data, time) {
  const dateStr = normDate(data);
  const { hour, minute } = parseTime(time);
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  return moment.tz(`${dateStr} ${hh}:${mm}`, "YYYY-MM-DD HH:mm", TZ);
}

// Format UTC (pentru DTSTAMP, care trebuie să fie în UTC): 20260613T100000Z
function utcStamp(m) {
  return m.clone().utc().format("YYYYMMDDTHHmmss") + "Z";
}

// Format „floating" — ora locală a programării FĂRĂ fus orar (fără Z). Astfel ora
// afișată e mereu cea rezervată (ex: 18h00 rămâne 18h00 pe orice telefon, indiferent
// de fusul orar al dispozitivului clientului).
function localStamp(m) {
  return m.format("YYYYMMDDTHHmmss");
}

// Escape conform RFC 5545 pentru valorile text din .ics
function escapeIcs(str) {
  return String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

// Construiește conținutul fișierului .ics (iCalendar) pentru o programare.
// DTEND = start + durata (1h la estetică; durata serviciului la manichiură) — OBLIGATORIU ca iOS/Apple Calendar să poată
// SALVA evenimentul (fără DTEND, iOS îl afișează dar nu-l salvează). În descriere se
// precizează că durata reală variază după serviciu.
// Include o notificare cu 2 zile înainte de programare.
// UID-ul evenimentului din calendarul clientei: derivat din dată + oră + email, deci
// același la confirmare și la o anulare ulterioară (calendarul îl poate recunoaște).
function icsUid({ data, time, email }) {
  return (
    `${normDate(data)}-${String(time)}-${String(email || "").replace(/[^a-zA-Z0-9]/g, "")}` +
    "@esthetiquebasilix.be"
  );
}

function buildIcs(booking) {
  const { data, time, service, name, surname } = booking;
  const start = startMoment(data, time);
  if (!start.isValid()) return null;
  const end = start.clone().add(durationOf(booking), "minutes");

  const uid = icsUid(booking);
  const summary = `Rendez-vous Esthétique Basilix — ${service}`;
  const description =
    `Bonjour ${name || ""} ${surname || ""}. Votre rendez-vous : ${service}. ` +
    `Heure : ${time}. La durée varie selon le service. Tél : ${CLINIC_PHONE}`;

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Esthetique Basilix//Booking//FR",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${utcStamp(moment())}`,
    `DTSTART:${localStamp(start)}`,
    `DTEND:${localStamp(end)}`,
    `SUMMARY:${escapeIcs(summary)}`,
    `LOCATION:${escapeIcs(LOCATION)}`,
    `DESCRIPTION:${escapeIcs(description)}`,
    "STATUS:CONFIRMED",
    "BEGIN:VALARM",
    "TRIGGER:-P2D",
    "ACTION:DISPLAY",
    "DESCRIPTION:Rappel — Rendez-vous Esthétique Basilix dans 2 jours",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ];

  return lines.join("\r\n");
}

// Anulează în calendarul clientei evenimentul trimis la confirmare (același UID,
// METHOD:CANCEL, STATUS:CANCELLED). Altfel evenimentul vechi — cu alarma lui cu 2 zile
// înainte — rămâne în telefon chiar dacă programarea a fost anulată sau mutată.
function buildCancelIcs(booking) {
  const { data, time, service } = booking;
  const start = startMoment(data, time);
  if (!start.isValid()) return null;
  const end = start.clone().add(durationOf(booking), "minutes");

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Esthetique Basilix//Booking//FR",
    "CALSCALE:GREGORIAN",
    "METHOD:CANCEL",
    "BEGIN:VEVENT",
    `UID:${icsUid(booking)}`,
    `DTSTAMP:${utcStamp(moment())}`,
    `DTSTART:${localStamp(start)}`,
    `DTEND:${localStamp(end)}`,
    "SEQUENCE:1",
    "STATUS:CANCELLED",
    `SUMMARY:${escapeIcs(`ANNULÉ — Rendez-vous Esthétique Basilix — ${service}`)}`,
    `LOCATION:${escapeIcs(LOCATION)}`,
    `DESCRIPTION:${escapeIcs(`Ce rendez-vous (${time}) a été annulé. Tél : ${CLINIC_PHONE}`)}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.join("\r\n");
}

// Construiește un link „Ajouter à Google Agenda" pre-completat.
function buildGoogleCalendarUrl(booking) {
  const { data, time, service } = booking;
  const start = startMoment(data, time);
  if (!start.isValid()) return null;
  const end = start.clone().add(durationOf(booking), "minutes");

  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: `Rendez-vous Esthétique Basilix — ${service}`,
    // oră „floating" (fără Z) → Google afișează 18h00 pe orice fus orar
    dates: `${localStamp(start)}/${localStamp(end)}`,
    details: `Service : ${service}\nHeure : ${time}. La durée varie selon le service.\nTél : ${CLINIC_PHONE}`,
    location: LOCATION,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// Construiește URL-ul către endpoint-ul backend care servește fișierul .ics cu
// Content-Type text/calendar. Pe iOS/Mac, deschiderea acestui URL adaugă evenimentul
// direct în Apple Calendar (spre deosebire de descărcarea unui blob, care nu merge pe iOS).
function buildIcsUrl(booking) {
  const { data, time, service, name, surname, email } = booking;
  const params = new URLSearchParams({
    data: String(data || ""),
    time: String(time || ""),
    service: String(service || ""),
    name: String(name || ""),
    surname: String(surname || ""),
    email: String(email || ""),
  });
  return `${BACKEND_BASE}/ics?${params.toString()}`;
}

module.exports = { buildIcs, buildCancelIcs, icsUid, buildGoogleCalendarUrl, buildIcsUrl };
