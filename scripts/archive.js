// Arhivarea programărilor trecute, pornită manual.
//   node scripts/archive.js                 → doar raportează (nu schimbă nimic)
//   node scripts/archive.js --apply         → mută programările trecute în arhivă
//   node scripts/archive.js --restore <id>  → readuce o programare din arhivă
// Conexiunea vine DOAR din variabila de mediu MONGODB_URI (pe Render e deja setată).
const path = require("path");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("MONGODB_URI lipsește — rulează din Shell-ul Render al serviciului.");
  process.exit(2);
}

(async () => {
  await mongoose.connect(uri, { dbName: process.env.MONGODB_DB || "esthetiquebasilixdb" });
  const { archivePastBookings, restoreArchived } = require("../utils/bookingArchive");
  const ArchivedBooking = require("../Models/ArchivedBookingModel");
  const TaskModel = require("../Models/TaskModels");
  const NailBooking = require("../Models/NailBookingModel");

  const at = process.argv.indexOf("--restore");
  if (at > 0) {
    console.log(JSON.stringify(await restoreArchived(process.argv[at + 1])));
  } else if (process.argv.includes("--apply")) {
    console.log("rezultat:", JSON.stringify(await archivePastBookings({ limit: Infinity })));
  } else {
    console.log("verificare (nimic schimbat):", JSON.stringify(await archivePastBookings({ dryRun: true })));
  }
  console.log(
    "active:", await TaskModel.countDocuments(),
    "| unghii active:", await NailBooking.countDocuments(),
    "| în arhivă:", await ArchivedBooking.countDocuments()
  );
  await mongoose.disconnect();
})().catch((e) => {
  console.error("EROARE:", e.message);
  process.exit(1);
});
