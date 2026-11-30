// Scoate LIMITA („capped") de pe colecția de programări, fără pierdere de date.
//
// O colecție capped are o mărime fixă: când e plină, MongoDB ȘTERGE SINGUR cea mai veche
// înregistrare la fiecare inserare (așa au dispărut programări viitoare). Limita nu poate
// fi scoasă direct, așa că:
//   1. copiem tot într-o colecție normală, cu aceiași indecși, și verificăm octet cu octet;
//   2. schimbăm numele: „db" → „db_capped_backup_AAAALLZZ" (rămâne ca rezervă), copia → „db";
//   3. aducem la zi orice s-a scris în fracțiunea de secundă dintre copiere și schimb.
// Aplicația folosește mereu numele „db", deci nu trebuie oprită.
//
//   node scripts/uncap.js           → doar raportează
//   node scripts/uncap.js --probe   → verifică dreptul de redenumire pe colecții de probă
//   node scripts/uncap.js --apply   → face schimbarea
const path = require("path");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("MONGODB_URI lipsește — rulează din Shell-ul Render al serviciului.");
  process.exit(2);
}

const NAME = "db";
const TMP = "db_nolimit_tmp";
let BACKUP = `db_capped_backup_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
const FIELDS = ["data", "time", "name", "surname", "email", "tel", "service"];
const { BSON } = mongoose.mongo;
// Tipurile exacte din bază (Int32 etc.) se păstrează la copiere și la comparare.
const EXACT = { promoteValues: false, promoteLongs: false };
const bytes = (doc) => Buffer.from(BSON.serialize(doc)).toString("hex");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let db;
const infoOf = async (name) => (await db.listCollections({ name }).toArray())[0];
const readAll = async (name) => db.collection(name).find({}, EXACT).sort({ $natural: 1 }).toArray();
const toMap = (docs) => new Map(docs.map((d) => [String(d._id), d]));

// Redenumire cu reîncercare la erori trecătoare (index în construcție pe colecție,
// schimb de nod primar, rețea). Erorile permanente ajung imediat la apelant.
const NAME_TAKEN = 48;
const NOT_FOUND = 26;
const PERMANENT = new Set([NAME_TAKEN, NOT_FOUND, 13, 20, 59, 72, 73, 8000]);
async function rename(from, to) {
  const end = Date.now() + 60000;
  for (;;) {
    try {
      return await db.renameCollection(from, to);
    } catch (e) {
      // Răspunsul s-a pierdut, dar redenumirea a avut loc? Atunci e gata.
      if (e.code !== NAME_TAKEN && !(await infoOf(from)) && (await infoOf(to))) return;
      if (PERMANENT.has(e.code) || Date.now() > end) throw e;
      await wait(25);
    }
  }
}

async function report() {
  const info = await infoOf(NAME);
  const docs = await readAll(NAME);
  const size = docs.reduce((n, d) => n + BSON.serialize(d).length, 0);
  const idx = await db.collection(NAME).indexes();
  console.log(
    `„${NAME}": limită=${!!(info && info.options.capped)}` +
      (info && info.options.capped ? ` (${info.options.size} octeți)` : "") +
      ` | înregistrări ${docs.length} | ${size} octeți | indecși: ${idx.map((i) => i.name).join(", ")}`
  );
  return { info, docs, idx };
}

async function probe() {
  const A = "__uncap_probe_a";
  const B = "__uncap_probe_b";
  for (const n of [A, B]) if (await infoOf(n)) await db.collection(n).drop();
  await db.createCollection(A);
  await db.collection(A).insertOne({ probe: 1 });
  await db.renameCollection(A, B);
  const ok = (await db.collection(B).countDocuments()) === 1 && !(await infoOf(A));
  await db.collection(B).drop();
  console.log(ok ? "probă: redenumirea e permisă ✓" : "probă: redenumirea NU a mers");
  if (!ok) process.exit(1);
}

// Aduce în colecția nouă ce s-a scris în cea veche după copiere (creări, editări, ștergeri).
async function catchUp(copied, startedAt) {
  const oldNow = toMap(await readAll(BACKUP));
  const fresh = db.collection(NAME);
  const audit = db.collection("booking_audit");
  const out = { added: 0, updated: 0, removed: 0, conflicts: [] };
  const same = (doc, was) => doc && bytes(doc) === bytes(was);

  for (const [id, doc] of oldNow) {
    const was = copied.get(id);
    if (!was) {
      try {
        await fresh.insertOne(doc);
        out.added++;
        copied.set(id, doc);
      } catch (e) {
        if (e.code !== 11000) throw e;
        const there = await fresh.findOne({ _id: doc._id }, EXACT);
        if (!there) out.conflicts.push({ id, why: "slot taken in the new collection" });
        copied.set(id, doc);
      }
    } else if (bytes(doc) !== bytes(was)) {
      const there = await fresh.findOne({ _id: doc._id }, EXACT);
      if (same(there, was)) {
        try {
          await fresh.replaceOne({ _id: doc._id }, doc);
          out.updated++;
        } catch (e) {
          if (e.code !== 11000) throw e;
          out.conflicts.push({ id, why: "edited slot taken in the new collection" });
        }
      } else if (!same(there, doc)) {
        out.conflicts.push({ id, why: "edited in both collections" });
      }
      copied.set(id, doc);
    }
  }
  for (const [id, was] of [...copied]) {
    if (oldNow.has(id)) continue;
    // Lipsește din vechea colecție: ștearsă de aplicație (are rând de audit) sau dată
    // afară de limită (atunci o PĂSTRĂM în colecția nouă).
    const byApp = await audit.findOne({ action: "delete", bookingId: was._id, at: { $gte: startedAt } });
    if (!byApp) continue;
    const there = await fresh.findOne({ _id: was._id }, EXACT);
    if (same(there, was)) {
      await fresh.deleteOne({ _id: was._id });
      out.removed++;
    }
    copied.delete(id);
  }
  return out;
}

// Pune copia la locul colecției „db". Dacă o scriere din exact acest moment a creat din
// nou „db", o punem deoparte (nu se pierde) și încercăm iar; la final o aducem la loc.
async function putInPlace() {
  for (let n = 1; ; n++) {
    try {
      await rename(TMP, NAME);
      break;
    } catch (e) {
      if (e.code !== NAME_TAKEN || n > 200) throw e;
      try {
        await rename(NAME, `${TMP}_side${Date.now()}_${n}`);
      } catch (x) {
        if (x.code !== NAME_TAKEN && (await infoOf(NAME))) throw x;
      }
    }
  }
  const sides = (await db.listCollections().toArray()).map((c) => c.name).filter((n) => n.startsWith(`${TMP}_side`));
  for (const side of sides) {
    const late = await readAll(side);
    let kept = true;
    for (const d of late) {
      try {
        await db.collection(NAME).insertOne(d);
      } catch (e) {
        if (e.code !== 11000) throw e;
        if (await db.collection(NAME).findOne({ _id: d._id })) continue;
        kept = false;
        console.error(`⚠ CONFLICT: ${d._id} scrisă în timpul schimbului pe un slot deja ocupat (păstrată în „${side}")`);
      }
    }
    if (kept) await drop(side);
    if (late.length) console.log(`scrieri din timpul schimbului aduse la loc: ${late.length}`);
  }
}

// Ștergerea unei colecții AUXILIARE (niciodată „db" sau rezerva), cu reîncercare.
async function drop(name) {
  if (!name.startsWith(TMP)) throw new Error(`refuz să șterg „${name}"`);
  const end = Date.now() + 30000;
  for (;;) {
    try {
      return await db.collection(name).drop();
    } catch (e) {
      if (!(await infoOf(name))) return;
      if (Date.now() > end) throw e;
      await wait(50);
    }
  }
}

async function apply() {
  let startedAt = new Date(Date.now() - 5000);
  let copied;
  const backups = (await db.listCollections().toArray()).map((c) => c.name).filter((n) => n.startsWith("db_capped_backup_"));

  if (backups.length && (await infoOf(TMP))) {
    // O rulare anterioară a fost întreruptă între cele două redenumiri: continuăm schimbul.
    BACKUP = backups.sort().pop();
    console.log(`reiau un schimb întrerupt (rezerva „${BACKUP}")`);
    startedAt = new Date(Date.now() - 60 * 60 * 1000);
    copied = toMap(await readAll(TMP));
    await putInPlace();
  } else {
    const { info, idx } = await report();
    if (!info) throw new Error(`colecția „${NAME}" nu există`);
    if (!info.options.capped) {
      console.log("Colecția nu are limită — nimic de făcut.");
      return;
    }
    if (await infoOf(BACKUP)) throw new Error(`rezerva „${BACKUP}" există deja — mă opresc, nu suprascriu nimic`);
    if (await infoOf(TMP)) {
      await drop(TMP); // doar copia unei rulări întrerupte înainte de schimb
      console.log("copia neterminată a unei rulări anterioare a fost înlăturată");
    }

    // 1. Colecția nouă, fără limită, cu aceiași indecși (inclusiv indexul unic anti-dublură).
    await db.createCollection(TMP);
    for (const { v, ns, key, ...opts } of idx) {
      if (opts.name !== "_id_") await db.collection(TMP).createIndex(key, opts);
    }
    if ((await infoOf(TMP)).options.capped) throw new Error("colecția nouă are limită");

    // 2. Copiere + verificare octet cu octet. Ștergem copia și ne oprim la orice diferență.
    const docs = await readAll(NAME);
    if (docs.length) await db.collection(TMP).insertMany(docs, { ordered: true });
    copied = toMap(docs);
    const back = toMap(await readAll(TMP));
    const diff = [...copied].filter(([id, d]) => !back.has(id) || bytes(back.get(id)) !== bytes(d)).length;
    if (back.size !== copied.size || diff) {
      await drop(TMP);
      throw new Error(`copia nu e identică (${copied.size} vs ${back.size}, diferite ${diff}) — nimic schimbat`);
    }
    console.log(`copie identică octet cu octet: ${back.size} înregistrări`);

    // 3. Schimbul de nume.
    const t0 = Date.now();
    await rename(NAME, BACKUP);
    try {
      await putInPlace();
    } catch (e) {
      if (!(await infoOf(NAME))) {
        await rename(BACKUP, NAME); // înapoi la starea inițială
        throw new Error(`schimbul a eșuat (${e.message}) — am revenit la colecția veche`);
      }
      throw new Error(`schimb neterminat (${e.message}) — rulează din nou --apply, continuă de unde a rămas`);
    }
    console.log(`schimb făcut în ${Date.now() - t0} ms`);
  }

  // 4. La zi cu ce s-a scris între copiere și schimb (două treceri).
  for (const pauseMs of [300, 3000]) {
    await wait(pauseMs);
    const r = await catchUp(copied, startedAt);
    console.log(`la zi: adăugate ${r.added}, actualizate ${r.updated}, șterse ${r.removed}, conflicte ${JSON.stringify(r.conflicts)}`);
  }

  // 5. Verificarea finală.
  const { info: after, idx: idx2 } = await report();
  const now = toMap(await readAll(NAME));
  // Lipsă = era în rezervă, nu e în colecția nouă și nu a fost ștearsă de aplicație între timp.
  const lost = [];
  for (const [id, d] of toMap(await readAll(BACKUP))) {
    if (now.has(id)) continue;
    const byApp = await db.collection("booking_audit").findOne({ action: "delete", bookingId: d._id, at: { $gte: startedAt } });
    if (!byApp) lost.push(id);
  }
  const uniqueOk = idx2.some((i) => i.unique && i.key.data === 1 && i.key.time === 1);
  if (after.options.capped || !uniqueOk || lost.length) {
    throw new Error(`verificare finală: limită=${!!after.options.capped}, index unic=${uniqueOk}, lipsesc ${lost.length}`);
  }
  console.log(`GATA ✓ fără limită, index unic activ, nicio înregistrare lipsă. Rezerva: „${BACKUP}".`);
}

// Închiderea ferestrei de terminal sau Ctrl+C nu trebuie să oprească schimbul la jumătate.
for (const sig of ["SIGHUP", "SIGINT", "SIGTERM", "SIGPIPE"]) process.on(sig, () => {});

(async () => {
  await mongoose.connect(uri, {
    dbName: process.env.MONGODB_DB || "esthetiquebasilixdb",
    autoIndex: false,
    autoCreate: false,
    readPreference: "primary",
  });
  db = mongoose.connection.db;
  if (process.argv.includes("--apply")) await apply();
  else if (process.argv.includes("--probe")) await probe();
  else {
    const { docs } = await report();
    const bad = docs.filter((d) => FIELDS.some((f) => typeof d[f] !== "string")).length;
    console.log(`verificare (nimic schimbat). Înregistrări cu câmpuri neobișnuite: ${bad}. Rezerva s-ar numi „${BACKUP}".`);
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error("EROARE:", e.message);
  process.exit(1);
});
