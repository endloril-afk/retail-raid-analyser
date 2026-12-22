// Schémas de placement : dessins de principe faits pour la guilde (pas à l'échelle).
// Coordonnées sur une grille de 100 × 70. Éléments :
//   salle  : "rond" | "rect"
//   p      : pions d'un rôle  { t:"p", r:"T"|"H"|"D"|"M", pts:[[x,y],…] }
//   boss   : { t:"boss", x, y, l }            add : { t:"add", x, y, l }
//   zone   : cercle { t:"zone", x, y, r, c:"danger"|"sur"|"eau"|"info", l }
//   rect   : { t:"rect", x, y, w, h, c, l }
//   cone   : { t:"cone", x, y, dir (degrés, 0 = droite, 90 = bas), r, a (ouverture), c, l }
//   fleche : { t:"fleche", x1, y1, x2, y2, c, l }
//   ecart  : anneau pointillé d'écartement { t:"ecart", x, y, r }
//   txt    : { t:"txt", x, y, l }
window.PLACEMENTS = {
  // Schémas du raid de la saison 3, par fiche de boss (même identifiant que dans guides.js).
};
