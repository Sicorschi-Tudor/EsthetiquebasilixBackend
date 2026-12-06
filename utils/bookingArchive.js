const mongoose = require("mongoose");
const moment = require("moment-timezone");
const { CALENDAR_IDS, DEFAULT_CALENDAR, modelOf } = require("./calendars");
const ArchivedBooking = require("../Models/ArchivedBookingModel");
const BookingSnapshot = require("../Models/BookingSnapshotModel");
const BookingAudit = require("../Models/BookingAuditModel");
const { TZ, BOOKING_FIELDS, canonicalDate, pickBooking } = require("./bookingRules");

// Programările trecute sunt MUTATE (nu șterse) din lista activă în „bookings_archive".
// Ordinea pașilor face imposibilă pierderea unei programări: întâi copia în arhivă,
// apoi recitirea copiei, și abia apoi ștergerea din lista activă — condiționată de
// EXACT starea copiată (dacă salonul a mutat-o între timp pe o dată nouă, rămâne activă).
const BATCH = 50;
// Limită pe rulare: o eroare neprevăzută nu poate goli lista activă dintr-o dată.
const MAX_PER_RUN = Number(process.env.ARCHIVE_MAX_PER_RUN) || 200;
// Ceas greșit pe server → nu arhivăm nimic (ar putea muta programări viitoare).
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;

// Se arhivează zilele DINAINTE de ieri (ora Bruxelles-ului): programările de ieri rămân
// în lista activă, pentru că panoul de administrare le afișează.
const archiveBefore = (now = moment()) => moment(now).tz(TZ).subtract(1, "day").format("YYYY-MM-DD");

const brusselsToday = (now = moment()) => moment(now).tz(TZ).format("YYYY-MM-DD");

// O dată care nu poate fi citită exact nu e arhivată niciodată.
const isArchivable = (b, before) => {
  const d = canonicalDate(b && b.data);
  return !!d && d < before;
};

const sameState = (a, b) => !!a && !!b && BOOKING_FIELDS.every((f) => a[f] === b[f]);

// Filtru care se potrivește DOAR cu rezervarea exact în starea citită.
const exactFilter = (b) =>
  BOOKING_FIELDS.reduce((q, f) => ({ ...q, [f]: b[f] === undefined ? { $exists: false } : b[f] }), { _id: b._id });

const byId = (docs) => new Map(docs.map((d) => [String(d._id), d]));

async function assertClock() {
  const { localTime } = await mongoose.connection.db.admin().command({ hello: 1 });
  const skew = Math.abs(Date.now() - new Date(localTime).getTime());
  if (!(skew <= MAX_CLOCK_SKEW_MS)) throw new Error(`clock differs from the database by ${Math.round(skew / 1000)}s`);
}

// Mută un lot. Întoarce id-urile mutate efectiv și câte au rămas active (schimbate între timp).
async function moveBatch(cal, batch) {
  const Model = modelOf(cal);
  const archivedAt = new Date();
  // Programările de unghii păstrează în arhivă calendarul lor (pentru o eventuală readucere).
  const tag = cal === DEFAULT_CALENDAR ? {} : { calendar: cal };
  // 1. Copia în arhivă (idempotentă: o rulare întreruptă poate fi reluată oricând).
  await ArchivedBooking.collection.bulkWrite(
    batch.map((b) => ({
      replaceOne: { filter: { _id: b._id }, replacement: { ...b, archivedAt, ...tag }, upsert: true },
    })),
    { ordered: false }
  );
  // 2. Recitirea copiilor: doar ce e cu adevărat în arhivă, identic, merge mai departe.
  const copies = byId(await ArchivedBooking.collection.find({ _id: { $in: batch.map((b) => b._id) } }).toArray());
  const copied = batch.filter((b) => sameState(copies.get(String(b._id)), b));
  if (!copied.length) return { moved: [], changed: 0, failed: batch.length };
  // 3. Ștergerea din lista activă, doar dacă rezervarea e exact cum a fost copiată.
  await Model.collection.bulkWrite(
    copied.map((b) => ({ deleteOne: { filter: exactFilter(b) } })),
    { ordered: false }
  );
  // 4. Cele schimbate între timp au rămas active → copia lor din arhivă nu mai are rost.
  const ids = copied.map((b) => b._id);
  const still = new Set((await Model.find({ _id: { $in: ids } }).select({ _id: 1 }).lean()).map((d) => String(d._id)));
  if (still.size) {
    await ArchivedBooking.deleteMany({ _id: { $in: ids.filter((id) => still.has(String(id))) }, archivedAt });
  }
  const moved = ids.filter((id) => !still.has(String(id)));
  // 5. Detectorul nu le mai urmărește (nu sunt „dispărute", sunt arhivate).
  await BookingSnapshot.deleteMany({ _id: { $in: moved } });
  return { moved, changed: still.size, failed: batch.length - copied.length };
}

// Citirea completă a unui calendar, reluată dacă e întreruptă de o ștergere simultană
// (ex. pe o colecție cu limită, sau un cursor închis de server).
const RETRYABLE = new Set([43, 136, 175]); // CursorNotFound, CappedPositionLost, QueryPlanKilled
async function readCalendar(cal) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await modelOf(cal).collection.find().toArray();
    } catch (e) {
      if (!RETRYABLE.has(e.code) || attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 50 * attempt));
    }
  }
}

// Ce e de arhivat într-un calendar: programările trecute, de la cea mai veche.
async function pastIn(cal, before) {
  const all = await readCalendar(cal);
  const past = all
    .filter((b) => isArchivable(b, before))
    .sort((a, b) => canonicalDate(a.data).localeCompare(canonicalDate(b.data)) || (String(a._id) < String(b._id) ? -1 : 1));
  // O programare pe care detectorul o știe încă viitoare a fost mutată pe o zi trecută în
  // ultimele minute: rămâne activă până o vede detectorul (și anunță clinica).
  const snaps = byId(await BookingSnapshot.find({ _id: { $in: past.map((b) => b._id) } }).select({ data: 1 }).lean());
  const ready = past.filter((b) => {
    const s = snaps.get(String(b._id));
    return !s || isArchivable(s, before);
  });
  return { all, past, ready };
}

let running = false;
async function archivePastBookings({ limit = MAX_PER_RUN, dryRun = false, now } = {}) {
  if (running) return { skipped: "already running" };
  running = true;
  try {
    await assertClock();
    const before = archiveBefore(now);
    const result = { before, active: 0, past: 0, waiting: 0, unreadable: 0, moved: 0, changed: 0, failed: 0, byCalendar: {} };
    let left = limit;
    for (const cal of CALENDAR_IDS) {
      const { all, past, ready } = await pastIn(cal, before);
      const r = {
        active: all.length,
        past: past.length,
        waiting: past.length - ready.length,
        unreadable: all.filter((b) => !canonicalDate(b.data)).length,
        moved: 0,
        changed: 0,
        failed: 0,
      };
      if (!dryRun) {
        // O copie rămasă în arhivă de la o rulare întreruptă, pentru o rezervare care e din
        // nou activă și viitoare, e depășită: adevărul e în lista activă.
        const upcoming = all.filter((b) => !isArchivable(b, before)).map((b) => b._id);
        if (upcoming.length) await ArchivedBooking.deleteMany({ _id: { $in: upcoming } });

        const todo = ready.slice(0, Math.max(0, left));
        for (let i = 0; i < todo.length; i += BATCH) {
          const m = await moveBatch(cal, todo.slice(i, i + BATCH));
          r.moved += m.moved.length;
          r.changed += m.changed;
          r.failed += m.failed;
        }
        left -= r.moved;
      }
      result.byCalendar[cal] = r;
      for (const k of ["active", "past", "waiting", "unreadable", "moved", "changed", "failed"]) result[k] += r[k];
    }
    return dryRun ? { ...result, dryRun: true } : result;
  } finally {
    running = false;
  }
}

// Rularea automată de noapte: nu aruncă erori (programările rămân pur și simplu active).
async function runNightlyArchive() {
  try {
    const r = await archivePastBookings();
    if (r.skipped) return;
    console.log(
      `[archive] moved ${r.moved} past bookings (before ${r.before}); left for next run: ${r.past - r.moved}` +
        (r.unreadable ? `; unreadable dates (never archived): ${r.unreadable}` : "")
    );
    if (r.failed) console.error(`[archive] ⚠ ${r.failed} copies could not be verified — kept active`);
  } catch (e) {
    console.error("[archive] run failed, bookings stay active:", e.message);
  }
}

// Readuce o programare din arhivă în lista activă (ex. arhivată din greșeală). Slotul
// trebuie să fie liber: indexul unic refuză o dublură.
async function restoreArchived(id) {
  const doc = await ArchivedBooking.collection.findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
  if (!doc) return { restored: false, reason: "not in archive" };
  const { archivedAt, calendar, ...booking } = doc;
  const Model = modelOf(calendar);
  try {
    await Model.collection.insertOne(booking);
    await BookingAudit.create({
      action: "create",
      bookingId: booking._id,
      ...pickBooking(booking),
      source: "archive",
      calendar: calendar || DEFAULT_CALENDAR,
      emailSent: false,
      note: "restored from archive",
    });
  } catch (e) {
    if (e.code !== 11000) throw e;
    // Deja activă cu același _id → doar curățăm copia; altfel slotul e ocupat de altcineva.
    if (!(await Model.collection.findOne({ _id: booking._id }))) return { restored: false, reason: "slot already taken" };
  }
  await ArchivedBooking.deleteOne({ _id: booking._id });
  return { restored: true };
}

module.exports = {
  archivePastBookings,
  runNightlyArchive,
  restoreArchived,
  archiveBefore,
  isArchivable,
  brusselsToday,
  assertClock,
};
