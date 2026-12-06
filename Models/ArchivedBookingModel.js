const mongoose = require("mongoose");

// Arhiva programărilor trecute (vezi utils/bookingArchive.js). Lista activă rămâne
// mică și rapidă, iar istoricul nu se pierde. _id = _id-ul rezervării; toate câmpurile
// sunt păstrate exact cum erau în lista activă.
const archivedBookingSchema = new mongoose.Schema(
  {
    _id: mongoose.Schema.Types.ObjectId,
    data: String,
    time: String,
    name: String,
    surname: String,
    email: String,
    tel: String,
    service: String,
    archivedAt: { type: Date, default: Date.now },
    calendar: String, // "ongles" pentru unghii; lipsă = estetică
  },
  { collection: "bookings_archive", versionKey: false, strict: false }
);

archivedBookingSchema.index({ data: 1 });

module.exports = mongoose.model("ArchivedBooking", archivedBookingSchema);
