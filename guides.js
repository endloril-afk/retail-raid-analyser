// Fiches des boss Retail (Midnight saison 3), rédigées pour la guilde avec nos propres mots.
// Une fiche par boss et par difficulté : diffId 4 = Héroïque, 5 = Mythique (les stratégies diffèrent).
// Lien vers le guide complet dans chaque fiche. Les noms de capacités restent en anglais pour
// correspondre à ceux des logs Warcraft Logs.
//
// Types de mécanique :
//   evitable        : dégâts qu'on peut éviter entièrement (se déplacer, s'écarter, sortir de zone)
//   evitable_hors_tank : évitable pour tout le monde sauf le tank qui l'encaisse
//   interrompre     : sort à interrompre
//   dissiper        : débuff à dissiper (au bon endroit / au bon moment)
//   tank            : mécanique de tank (changement de tank, défensifs)
//   encaisser       : dégâts de raid inévitables, à soigner
//   position        : placement / écartement
//   adds            : monstres à gérer
//   bonus           : effet utile au raid (ses « dégâts subis » sont normaux)
window.GUIDES = [
  // Les fiches du raid de la saison 3 (The Worldcore) seront ajoutées à sa sortie.
];

// Règles d'analyse par fiche (mêmes règles que le site Forever : evitable, hors_tank, dissipation, interruption, adds, volume…)
(function () {
  const A = {};

  // Compléments des fiches : mécaniques absentes, conseils de rôle et erreurs fréquentes.
  const C = {};

  const ROLES = { tank: "tank", soins: "soins", distance: "distance", melee: "melee" };
  for (const g of window.GUIDES) {
    if (A[g.id]) {
      // Une mécanique suivie en « dissipation » remplace ses autres règles (une seule tuile par débuff).
      const PRIO = ["dissipation", "interruption"];
      const dis = new Set(A[g.id].filter((r) => PRIO.includes(r.regle)).map((r) => r.capacite));
      g.analyse = A[g.id].filter((r) => PRIO.includes(r.regle) || !dis.has(r.capacite));
    }
    const c = C[g.id];
    if (!c) continue;
    const deja = new Set(g.mecas.map((m) => m.nom));
    for (const [nom, type, note] of c.mecas || []) if (!deja.has(nom)) g.mecas.push({ nom, type, note });
    for (const [k, l] of Object.entries(c.roles || {})) (g.roles[ROLES[k]] ||= []).push(...l);
    g.erreurs = c.erreurs || [];
  }
})();

// Portrait de chaque boss : identifiant de rencontre Warcraft Logs (image Blizzard servie par Warcraft Logs).
(function () {
  const P = {};
  for (const g of window.GUIDES) if (P[g.id]) g.portrait = P[g.id];
})();
