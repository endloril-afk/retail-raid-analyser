// Analyse du jeu de chaque joueur (toutes spés) : sorts lancés avec leurs rangs, procs (gagnés, dépensés sur quel sort,
// perdus), buffs à entretenir. Les mêmes calculs servent pour nos joueurs et pour les meilleurs joueurs du monde
// de la même spé, qui servent de référence.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

// Procs et effets « prochain sort » : un buff gagné puis dépensé par un sort (ou perdu à expiration).
export const PROCS = {
  "Clearcasting": 15, // druide, mage, chaman élémentaire : Omen of Clarity, Arcane Concentration, Elemental Focus
  "Inner Focus": 0,
  "Infusion of Light": 15,
  "Divine Favor": 0,
  "Nature's Swiftness": 0,
  "Shadow Trance": 10, // démoniste : Nightfall, à dépenser sur Shadow Bolt
  "Presence of Mind": 0,
};
// Buffs à garder actifs (sur soi, ou posés par le joueur sur un allié pour Oath of Light).
export const ENTRETIEN = ["Water Shield", "Lightning Shield", "Inner Fire", "Slice and Dice", "Oath of Light", "Battle Shout", "Flurry", "Enrage", "Seal of Wisdom", "Moonkin Form"];
const SUIVIS = [...Object.keys(PROCS), ...ENTRETIEN];
// Filtre Warcraft Logs (guillemets doubles : certains noms ont une apostrophe) ; à échapper avec esc() dans une requête.
export const FILTRE_BUFFS = `ability.name in (${SUIVIS.map((n) => `"${n}"`).join(", ")})`;
const esc = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const DUREE_MIN = 45000; // pulls trop courts ignorés (ms)

// Construit l'analyse d'un joueur à partir des événements de son combat.
//   casts : événements « cast » du joueur ; buffs : événements de buffs suivis dont il est la source ;
//   montants : abilities de sa ligne de tableau (dégâts ou soins) ; AB : gameID → {name, icon}
export function analyserJoueur({ casts, buffs, montants, AB, debut, fin, id }) {
  const duree = Math.max(1, fin - debut);
  const sorts = {};
  for (const e of casts) {
    const nom = AB[e.abilityGameID]?.name || `Sort ${e.abilityGameID}`;
    const s = (sorts[nom] ||= { n: 0, r: {} });
    s.n++;
    s.r[e.abilityGameID] = (s.r[e.abilityGameID] || 0) + 1;
  }
  let total = 0;
  for (const a of montants || []) total += a.total || 0;
  for (const a of montants || []) if (a.total) (sorts[a.name] ||= { n: 0, r: {} }).m = (sorts[a.name].m || 0) + a.total;

  // Procs : appliqué → retiré. Dépensé si un sort du joueur est lancé dans les 300 ms, perdu sinon.
  const procs = {};
  const ouverts = {};
  const castsT = casts.map((e) => ({ t: e.timestamp, nom: AB[e.abilityGameID]?.name || `Sort ${e.abilityGameID}` }));
  const sortProche = (t) => {
    let best = null;
    for (const c of castsT) { const d = Math.abs(c.t - t); if (d <= 300 && (!best || d < best.d)) best = { d, nom: c.nom }; }
    return best?.nom || null;
  };
  // Entretien : intervalles où le buff est actif.
  const actifs = {}, intervalles = {};
  for (const e of buffs.sort((a, b) => a.timestamp - b.timestamp)) {
    const nom = AB[e.abilityGameID]?.name;
    if (!nom) continue;
    if (nom in PROCS && e.targetID === id) {
      const p = (procs[nom] ||= { gagnes: 0, depenses: {}, perdus: 0, ecrases: 0 });
      if (e.type === "applybuff") { p.gagnes++; ouverts[nom] = e.timestamp; }
      else if (e.type === "refreshbuff") { p.gagnes++; p.ecrases++; ouverts[nom] = e.timestamp; }
      else if (e.type === "removebuff") {
        const s = sortProche(e.timestamp);
        if (s) p.depenses[s] = (p.depenses[s] || 0) + 1; else p.perdus++;
        delete ouverts[nom];
      }
    }
    if (ENTRETIEN.includes(nom)) {
      const k = nom + ">" + e.targetID;
      if ((e.type === "applybuff" || e.type === "refreshbuff") && actifs[k] == null) actifs[k] = e.timestamp;
      else if (e.type === "removebuff") { (intervalles[nom] ||= []).push([actifs[k] ?? debut, e.timestamp]); delete actifs[k]; }
    }
  }
  for (const [k, t] of Object.entries(actifs)) (intervalles[k.split(">")[0]] ||= []).push([t, fin]);
  const entretien = {};
  for (const [nom, iv] of Object.entries(intervalles)) {
    iv.sort((a, b) => a[0] - b[0]);
    let couvert = 0, cur = null;
    for (const [a0, b0] of iv) {
      const a = Math.max(a0, debut), b = Math.min(b0, fin);
      if (b <= a) continue;
      if (!cur || a > cur[1]) { if (cur) couvert += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b);
    }
    if (cur) couvert += cur[1] - cur[0];
    entretien[nom] = Math.round((couvert / duree) * 1000) / 1000;
  }
  return { d: Math.round(duree / 100) / 10, total, sorts, procs, entretien };
}

// Données de jeu de tous les joueurs d'un combat (une requête, deux listes d'événements, avec pagination).
export async function jeuDuCombat(wcl, code, f, AB, acteurs, tables) {
  if (f.endTime - f.startTime < DUREE_MIN) return null;
  const tous = async (dataType, filtre) => {
    let start = f.startTime, out = [];
    for (let page = 0; page < 5 && start != null; page++) {
      const r = await wcl.gql(`query { reportData { report(code: "${code}") { events(fightIDs: [${f.id}], startTime: ${start}, endTime: ${f.endTime}, dataType: ${dataType}, hostilityType: Friendlies, filterExpression: "${esc(filtre)}", limit: 10000) { data nextPageTimestamp } } } }`);
      const ev = r.reportData?.report?.events;
      out = out.concat(ev?.data || []);
      start = ev?.nextPageTimestamp ?? null;
    }
    return out;
  };
  const casts = await tous("Casts", 'type = "cast"');
  const buffs = await tous("Buffs", FILTRE_BUFFS);
  const parActeur = (L, champ) => { const m = {}; for (const e of L) (m[e[champ]] ||= []).push(e); return m; };
  const C = parActeur(casts, "sourceID"), B = parActeur(buffs, "sourceID");
  const res = {};
  for (const [id, a] of Object.entries(acteurs)) {
    if (!C[id]) continue;
    const ligne = (t) => (tables?.[t]?.entries || tables?.[t]?.data?.entries || []).find((e) => e.name === a.nom);
    const montants = (ligne("hl")?.total || 0) > (ligne("dd")?.total || 0) ? ligne("hl")?.abilities : ligne("dd")?.abilities;
    res[a.nom] = analyserJoueur({ casts: C[id], buffs: B[id] || [], montants, AB, debut: f.startTime, fin: f.endTime, id: +id });
  }
  return res;
}

// ── Référence : les meilleurs joueurs du monde de la même spé, sur le même boss, au stuff proche ──
const mediane = (t) => { const s = t.filter((x) => x != null).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export function agregerReference(analyses) {
  const ref = { n: analyses.length, sorts: {}, procs: {}, entretien: {} };
  const noms = new Set(analyses.flatMap((a) => Object.keys(a.sorts)));
  for (const nom of noms) {
    const cpm = analyses.map((a) => (a.sorts[nom]?.n || 0) / (a.d / 60));
    const part = analyses.map((a) => (a.total ? (a.sorts[nom]?.m || 0) / a.total : null));
    const principaux = analyses.map((a) => { const r = a.sorts[nom]?.r || {}; return Object.entries(r).sort((x, y) => y[1] - x[1])[0]?.[0]; }).filter(Boolean);
    const compte = {};
    for (const id of principaux) compte[id] = (compte[id] || 0) + 1;
    const [rang, n] = Object.entries(compte).sort((x, y) => y[1] - x[1])[0] || [];
    const utilisent = analyses.filter((a) => a.sorts[nom]?.n).length;
    ref.sorts[nom] = { cpm: mediane(cpm), part: mediane(part), utilisent, rang: rang ? +rang : null, rangPart: n ? n / principaux.length : null };
  }
  for (const nom of new Set(analyses.flatMap((a) => Object.keys(a.procs)))) {
    const L = analyses.map((a) => a.procs[nom]).filter(Boolean);
    const dep = {};
    let totDep = 0, totGain = 0, totPerdu = 0;
    for (const p of L) { totGain += p.gagnes; totPerdu += p.perdus; for (const [s, k] of Object.entries(p.depenses)) { dep[s] = (dep[s] || 0) + k; totDep += k; } }
    ref.procs[nom] = { parMin: mediane(analyses.map((a) => (a.procs[nom]?.gagnes || 0) / (a.d / 60))), perdus: totGain ? totPerdu / totGain : null,
      depenses: Object.fromEntries(Object.entries(dep).map(([s, k]) => [s, k / (totDep || 1)])) };
  }
  for (const nom of new Set(analyses.flatMap((a) => Object.keys(a.entretien)))) ref.entretien[nom] = mediane(analyses.map((a) => a.entretien[nom] ?? 0));
  return ref;
}

const VALIDITE = () => (+process.env.RR_TOP_VALIDITE_JOURS || 3) * 864e5;
const SPE_WCL = { "Beast Mastery": "BeastMastery" };

// Référence pour une spé sur un boss. Mise en cache (fichier par boss, difficulté, classe et spé).
export async function chargerJeuRef(wcl, { enc, diff, classe, spe, role, ilvl }, dossier, { forcer = false, max = 6 } = {}) {
  const fichier = path.join(dossier, `jeu-${enc}-${diff}-${classe}-${spe}.json`.replace(/\s+/g, ""));
  if (!forcer) { try { const c = JSON.parse(await readFile(fichier, "utf8")); if (Date.now() - c.date < VALIDITE()) return c; } catch {} }
  const metric = role === "Soins" ? "hps" : "dps";
  const r = await wcl.gql(`query { worldData { encounter(id: ${enc}) { characterRankings(className: "${classe}", specName: "${SPE_WCL[spe] || spe}", metric: ${metric}, difficulty: ${diff}, page: 1) } } }`);
  let L = r.worldData?.encounter?.characterRankings?.rankings || [];
  if (!L.length) return null;
  // Stuff proche du nôtre d'abord (± 2 niveaux d'objet), puis le plus proche ; un joueur par guilde.
  const vus = new Set();
  L = L.filter((x) => { const g = x.guild?.id || x.name; if (vus.has(g)) return false; vus.add(g); return true; });
  const proches = ilvl ? L.filter((x) => Math.abs((x.bracketData || 0) - ilvl) <= 2) : L;
  const choisis = (proches.length >= 3 ? proches : [...L].sort((a, b) => Math.abs((a.bracketData || 0) - (ilvl || 0)) - Math.abs((b.bracketData || 0) - (ilvl || 0)))).slice(0, max);
  const analyses = [], joueurs = [];
  for (const x of choisis) {
    try {
      const filtreNom = `source.name = "${x.name}"`;
      const q = await wcl.gql(`query { reportData { report(code: "${x.report.code}") {
        masterData { abilities { gameID name icon } }
        fights(fightIDs: [${x.report.fightID}]) { id startTime endTime }
        t: table(fightIDs: [${x.report.fightID}], dataType: ${role === "Soins" ? "Healing" : "DamageDone"})
        c: events(fightIDs: [${x.report.fightID}], dataType: Casts, filterExpression: "${esc(filtreNom + ' and type = "cast"')}", limit: 10000) { data }
        b: events(fightIDs: [${x.report.fightID}], dataType: Buffs, filterExpression: "${esc(filtreNom + " and " + FILTRE_BUFFS)}", limit: 10000) { data } } } }`);
      const rep = q.reportData?.report;
      const f = rep?.fights?.[0];
      if (!f) continue;
      const AB = Object.fromEntries((rep.masterData?.abilities || []).map((a) => [a.gameID, a]));
      const ligne = (rep.t?.data?.entries || []).find((e) => e.name === x.name);
      const casts = rep.c?.data || [];
      const id = casts[0]?.sourceID ?? ligne?.id;
      analyses.push(analyserJoueur({ casts, buffs: rep.b?.data || [], montants: ligne?.abilities, AB, debut: f.startTime, fin: f.endTime, id }));
      joueurs.push({ nom: x.name, guilde: x.guild?.name, ilvl: x.bracketData, montant: Math.round(x.amount) });
    } catch {}
  }
  if (!analyses.length) return null;
  const ref = { date: Date.now(), enc, diff, classe, spe, role, ilvl, joueurs, ...agregerReference(analyses) };
  await mkdir(dossier, { recursive: true });
  await writeFile(fichier, JSON.stringify(ref));
  return ref;
}
