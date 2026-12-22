// Référence « top 10 » : moyenne des 10 meilleurs kills d'un boss (classement vitesse de Warcraft Logs),
// une seule fois par guilde. Mis en cache quelques jours pour ménager le quota de l'API.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { resumerPull, SUIVIES } from "./recap.js";

// La liste des mécaniques suivies fait partie de la clé du cache : si elle change, le top est recalculé.
const CLE_SUIVI = createHash("sha1").update([...SUIVIES].sort().join("|")).digest("hex").slice(0, 8);

const VALIDITE_MS = (+process.env.RR_TOP_VALIDITE_JOURS || 3) * 24 * 3600 * 1000;
const NB = 10;
const ROLES = { tanks: "Tank", healers: "Soins", dps: "DPS" };

const tables = (id) => `
      fights(fightIDs: [${id}]) { id startTime endTime kill }
      pd: playerDetails(fightIDs: [${id}])
      dd: table(fightIDs: [${id}], dataType: DamageDone)
      hl: table(fightIDs: [${id}], dataType: Healing)
      dt: table(fightIDs: [${id}], dataType: DamageTaken)`; // les morts viennent du classement (moins de quota)

// Résumé d'un kill du top : mêmes calculs que pour nos pulls.
function resumer(rep) {
  const fight = rep.fights?.[0];
  if (!fight) return null;
  const roles = {};
  const pd = rep.pd?.data?.playerDetails || {};
  for (const [liste, role] of Object.entries(ROLES)) for (const p of pd[liste] || []) roles[p.name] = role;
  const t = { dd: rep.dd?.data, hl: rep.hl?.data, dt: rep.dt?.data };
  const d = resumerPull(t, { ...fight, kill: true }, roles, 0);
  const caps = {};
  for (const [cap, parJoueur] of Object.entries(d.parCapacite || {})) {
    let tot = 0, horsTank = 0, touches = 0;
    for (const [nom, v] of Object.entries(parJoueur)) {
      tot += v;
      if (v > 0) touches++;
      if ((d.joueurs.find((j) => j.nom === nom)?.role || "DPS") !== "Tank") horsTank += v;
    }
    caps[cap] = { tot, horsTank, touches };
  }
  return { duree: d.tempsCombat, degats: d.degats, soins: d.soins, subis: d.subis, morts: d.morts, joueurs: d.joueurs.length, caps };
}

// Moyenne des kills du top ; les valeurs « par minute » sont la moyenne des taux de chaque kill.
function moyenne(kills) {
  const n = kills.length;
  const moy = (f) => kills.reduce((s, k) => s + f(k), 0) / n;
  const parMin = (f) => moy((k) => f(k) / (k.duree / 60));
  const noms = new Set(kills.flatMap((k) => Object.keys(k.caps)));
  const caps = {};
  for (const c of noms) {
    const v = (k, cle) => k.caps[c]?.[cle] || 0;
    caps[c] = {
      tot: moy((k) => v(k, "tot")), totMin: parMin((k) => v(k, "tot")),
      horsTank: moy((k) => v(k, "horsTank")), horsTankMin: parMin((k) => v(k, "horsTank")),
      touches: moy((k) => v(k, "touches")),
    };
  }
  return {
    n,
    duree: moy((k) => k.duree),
    joueurs: moy((k) => k.joueurs),
    degats: moy((k) => k.degats), degatsMin: parMin((k) => k.degats),
    soins: moy((k) => k.soins), soinsMin: parMin((k) => k.soins),
    subis: moy((k) => k.subis), subisMin: parMin((k) => k.subis),
    morts: moy((k) => k.morts),
    caps,
  };
}

// compo = { t, h, d } : nombre de tanks, soigneurs et DPS de notre groupe.
// On garde d'abord les kills à composition identique ; s'il en manque, les plus proches (écart total ≤ 2).
export async function chargerTop(wcl, encounterID, difficulte, dossierCache, compo = null, { forcer = false } = {}) {
  const cle = compo ? `-${compo.t}t${compo.h}h${compo.d}d` : "";
  const fichier = path.join(dossierCache, `${encounterID}-${difficulte}${cle}-${CLE_SUIVI}.json`);
  try {
    const c = JSON.parse(await readFile(fichier, "utf8"));
    if (!forcer && Date.now() - c.date < VALIDITE_MS) return c;
  } catch {}

  const ecart = (k) => compo ? Math.abs((k.tanks || 0) - compo.t) + Math.abs((k.healers || 0) - compo.h) + Math.abs((k.melee || 0) + (k.ranged || 0) - compo.d) : 0;
  const parGuilde = new Map(); // meilleur kill de chaque guilde : composition la plus proche, puis le plus rapide
  let rang = 0;
  for (let page = 1; page <= (compo ? 6 : 1); page++) {
    const r = await wcl.gql(`query { worldData { encounter(id: ${encounterID}) { fightRankings(metric: speed, difficulty: ${difficulte}, page: ${page}) } } }`);
    const fr = r.worldData?.encounter?.fightRankings;
    for (const k of fr?.rankings || []) {
      if (!k.report?.code) continue;
      const g = k.guild?.id ?? `sans-guilde-${k.report.code}`;
      const e = ecart(k);
      const deja = parGuilde.get(g);
      if (!deja || e < deja.e) parGuilde.set(g, { k, e, rang });
      rang++;
    }
    const exacts = [...parGuilde.values()].filter((x) => x.e === 0).length;
    if (exacts >= NB || !fr?.hasMorePages) break;
  }
  const candidats = [...parGuilde.values()].filter((x) => x.e <= (compo ? 2 : 0)).sort((a, b) => a.e - b.e || a.rang - b.rang);
  const choisis = candidats.slice(0, NB).map((x) => ({ ...x.k, ecartCompo: x.e }));
  if (!choisis.length) return null;

  const kills = [];
  for (let i = 0; i < choisis.length; i += 2) {
    const lot = choisis.slice(i, i + 2);
    const champs = lot.map((k, j) => `r${j}: report(code: "${k.report.code}") { ${tables(k.report.fightID)} }`).join("\n");
    let d;
    try { d = await wcl.gql(`query { reportData { ${champs} } }`); } catch { continue; } // rapport devenu privé, etc.
    lot.forEach((k, j) => {
      const x = d.reportData?.[`r${j}`] && resumer(d.reportData[`r${j}`]);
      if (x) kills.push({ ...x, morts: k.deaths ?? x.morts, guilde: k.guild?.name || "?", compo: { t: k.tanks || 0, h: k.healers || 0, d: (k.melee || 0) + (k.ranged || 0) }, ecartCompo: k.ecartCompo });
    });
  }
  if (!kills.length) return null;
  const res = { date: Date.now(), encounterID, difficulte, compo, guildes: kills.map((k) => k.guilde), kills: kills.map((k) => ({ guilde: k.guilde, compo: k.compo, ecart: k.ecartCompo, duree: k.duree })), exacts: kills.filter((k) => !k.ecartCompo).length, ...moyenne(kills) };
  await mkdir(dossierCache, { recursive: true });
  await writeFile(fichier, JSON.stringify(res));
  return res;
}
