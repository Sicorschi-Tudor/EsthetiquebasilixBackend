const mongoose = require("mongoose");

// Programările meșterului de unghii: un calendar SEPARAT de cel de estetică (colecția
// „db"). Fiecare programare ocupă intervalul [time, time + duration); intervalele nu se
// suprapun (verificat în controller). Indexul unic împiedică în plus două programări cu
// același început.
const nailBookingSchema = new mongoose.Schema(
  {
    data: { type: String, required: true },
    email: { type: String, required: true },
    name: { type: String, required: true },
    service: { type: String, required: true },
    surname: { type: String, required: true },
    tel: { type: String, required: true },
    time: { type: String, required: true }, // ora de început, ex. „14h15"
    duration: { type: Number }, // durata serviciului (minute), ex. 65
  },
  { collection: "bookings_ongles" }
);

nailBookingSchema.index({ data: 1, time: 1 }, { unique: true });

module.exports = mongoose.model("NailBooking", nailBookingSchema);
