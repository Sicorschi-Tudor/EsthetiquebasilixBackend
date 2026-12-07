const PriceModel = require("../Models/PriceModels");

// Prețurile inițiale ale meșterului de unghii (secțiunea „Manucure & Onglerie" de pe site).
// Se adaugă O SINGURĂ DATĂ, doar dacă în „Preturi" nu există încă niciun rând „ongles-…";
// după aceea se modifică din admin („Prix & Offres"), ca toate celelalte prețuri.
// Același conținut e și pe site (src/utils/ongles.ts), afișat cât timp lipsesc din admin.
const NAIL_PRICE_GROUPS = [
  {
    serviceId: "ongles-manucure",
    group: "Ongles – Manucure & Vernis Semi-Permanent",
    rows: [
      { label: "Manucure simple (soin des ongles et des cuticules)", basePrice: 30, note: "(30 min)" },
      { label: "Pose de vernis semi-permanent", basePrice: 40, note: "(60 min)" },
    ],
  },
  {
    serviceId: "ongles-extensions",
    group: "Ongles – Extensions – Capsules (Tips) & Pop-it",
    rows: [
      { label: "Pose complète avec capsules (tips)", basePrice: 60, note: "(60 min)" },
      { label: "Pose complète Pop-it – Taille courte", basePrice: 70, note: "(120 min)" },
      { label: "Pose complète Pop-it – Taille moyenne", basePrice: 80, note: "(150 min)" },
      { label: "Pose complète Pop-it – Taille longue", basePrice: 90, note: "(180 min)" },
    ],
  },
  {
    serviceId: "ongles-entretien",
    group: "Ongles – Entretien & Dépose",
    rows: [
      { label: "Retouche / Remplissage (gel)", basePrice: 55, note: "(60 min)" },
      { label: "Dépose complète (gel) avec soin", basePrice: 25, note: "(30 min)" },
    ],
  },
  {
    serviceId: "ongles-options",
    group: "Ongles – Options Supplémentaires",
    rows: [
      { label: "Supplément French manucure", priceText: "+ 10 €" },
      { label: "Supplément Baby-boomer", priceText: "+ 10 €" },
    ],
  },
];

const buildNailDefaultPrices = () =>
  NAIL_PRICE_GROUPS.flatMap((g) =>
    g.rows.map((r, i) => ({
      kind: "price",
      serviceId: g.serviceId,
      group: g.group,
      label: r.label,
      basePrice: r.basePrice == null ? null : r.basePrice,
      priceText: r.priceText || "",
      promoPrice: null,
      promoText: "",
      promoActive: false,
      note: r.note || "",
      order: i + 1,
    }))
  );

// Doar adaugă (nu modifică și nu șterge nimic). Non-fatal.
async function ensureNailDefaultPrices() {
  try {
    if (await PriceModel.exists({ kind: "price", serviceId: /^ongles-/ })) return 0;
    const docs = buildNailDefaultPrices();
    await PriceModel.insertMany(docs);
    console.log(`💅 Nail prices: ${docs.length} default rows added`);
    return docs.length;
  } catch (e) {
    console.error("Nail default prices failed:", e.message);
    return 0;
  }
}

module.exports = { NAIL_PRICE_GROUPS, buildNailDefaultPrices, ensureNailDefaultPrices };
