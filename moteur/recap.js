import { readFileSync } from "node:fs";
import vm from "node:vm";
import { jeuDuCombat } from "./jeu.js";

// Capacités suivies par les fiches de boss (guides.js, partagé avec le site).
function chargerGuides() {
  try {
    const ctx = { window: {} };
    vm.runInNewContext(readFileSync(new URL("./site/guides.js", import.meta.url), "utf8"), ctx);
    return ctx.window.GUIDES || [];
  } catch {
    return [];
  }
}
export const SUIVIES = new Set(chargerGuides().flatMap((g) => (g.analyse || []).flatMap((a) => [a.capacite, ...(a.alias || [])])));

// Analyse d'un raid : combats de boss uniquement (les donjons et le trash sont exclus).
// Chaque pull est résumé séparément ; le récapitulatif du raid est la somme des pulls.
const DIFFICULTES = { 1: "LFR", 2: "Normal", 3: "Normal", 4: "Héroïque", 5: "Mythique" };
const SOINS = new Set(["Restoration", "Holy", "Discipline", "Mistweaver", "Preservation"]);
const TANKS = new Set(["Protection", "Guardian", "Blood", "Brewmaster", "Vengeance"]);
const ROLES = { tanks: "Tank", healers: "Soins", dps: "DPS" };

// Un combat de boss de raid : encounterID > 0 et difficulté de raid (les donjons sont en 10 et plus).
// Retail : seules les difficultés listées dans RR_DIFFS sont gardées (ex. "4,5" = Héroïque et Mythique).
const DIFFS = process.env.RR_DIFFS ? new Set(process.env.RR_DIFFS.split(",").map(Number)) : null;
export const estBossDeRaid = (f) => f.encounterID > 0 && f.difficulty > 0 && f.difficulty < 10 && (!DIFFS || DIFFS.has(f.difficulty));

const TABLES = [
  { key: "dd", dataType: "DamageDone" },
  { key: "hl", dataType: "Healing" },
  { key: "dt", dataType: "DamageTaken" },
  { key: "dta", dataType: "DamageTaken", extra: "viewBy: Ability" },
  { key: "de", dataType: "Deaths" },
];

// Résumé d'un pull à partir de ses tables Warcraft Logs.
export function resumerPull(t, fight, roles, coupureWipe) {
  const joueurs = new Map();
  const j = (e) => {
    if (!joueurs.has(e.name)) {
      const spe = (e.icon || "").split("-")[1] || "";
      joueurs.set(e.name, { nom: e.name, classe: e.type, spe, ilvl: e.itemLevel || undefined, degats: 0, soins: 0, surSoins: 0, subis: 0, evites: 0, morts: 0 });
    }
    return joueurs.get(e.name);
  };
  const entrees = (k) => t?.[k]?.entries || [];
  const duree = Math.max(1, (fight.endTime || 0) - (fight.startTime || 0));
  for (const e of entrees("dd")) Object.assign(j(e), { degats: e.total || 0, actifD: Math.min(1, (e.activeTime || 0) / duree) });
  for (const e of entrees("hl")) Object.assign(j(e), { soins: e.total || 0, surSoins: e.overheal || 0, actifS: Math.min(1, (e.activeTime || 0) / duree) });
  // Dégâts subis par joueur, et détail par joueur des capacités suivies par les fiches de boss.
  const parCapacite = {};
  // Évitables : capacités « évitable » de la fiche (toujours), et frappes de tank / « évitable hors tank » (comptées pour les non-tanks).
  const gb = guideDuBoss(fight.name, fight.difficulty);
  const EV = new Set(), HT = new Set();
  for (const m of gb?.mecas || []) (m.type === "evitable" ? EV : m.type === "evitable_hors_tank" || m.type === "tank" ? HT : new Set()).add(m.nom);
  for (const r of gb?.analyse || []) for (const n of [r.capacite, ...(r.alias || [])]) (r.regle === "evitable" ? EV : r.regle === "hors_tank" ? HT : new Set()).add(n);
  for (const e of entrees("dt")) {
    const x = j(e);
    x.subis = e.total || 0;
    x._ev = 0; x._ht = 0;
    for (const a of e.abilities || []) {
      if (EV.has(a.name)) x._ev += a.total || 0; else if (HT.has(a.name)) x._ht += a.total || 0;
    }
    for (const a of e.abilities || []) {
      if (!SUIVIES.has(a.name) || !a.total) continue;
      const c = (parCapacite[a.name] ||= {});
      c[e.name] = (c[e.name] || 0) + a.total;
    }
  }

  // Morts : sur un wipe, seules les N premières comptent (coupure Warcraft Logs) ; sur un kill, toutes.
  // Un même joueur ne meurt qu'une fois par pull : la 2e « mort » d'un prêtre est la fin de son Esprit de rédemption.
  const vus = new Set();
  const morts = [...entrees("de")].sort((a, b) => a.timestamp - b.timestamp).filter((e) => !vus.has(e.name) && vus.add(e.name));
  // Coup fatal : celui de Warcraft Logs, sinon le dernier coup reçu, sinon la capacité qui lui a fait le plus de dégâts.
  const coupFatal = (e) => {
    if (e.killingBlow?.name) return e.killingBlow.name;
    const ev = (e.events || []).filter((x) => x.type === "damage" && x.ability?.name);
    if (ev.length) return ev[ev.length - 1].ability.name;
    const ab = [...(e.damage?.abilities || [])].sort((a, b) => (b.total || 0) - (a.total || 0))[0];
    return ab?.name || "Inconnue";
  };
  const mortsListe = morts.map((e, i) => ({
    t: Math.max(0, Math.round((e.timestamp - fight.startTime) / 1000)),
    nom: e.name,
    classe: e.type,
    capacite: coupFatal(e),
    comptee: !!fight.kill || i < coupureWipe,
  }));
  const coups = new Map();
  for (const m of mortsListe.filter((m) => m.comptee)) {
    if (joueurs.has(m.nom)) joueurs.get(m.nom).morts++;
    coups.set(m.capacite, (coups.get(m.capacite) || 0) + 1);
  }
  for (const x of joueurs.values()) {
    // La spé relevée sur ce combat prime : un joueur peut changer de rôle en cours de soirée.
    const r0 = roles[x.nom], heur = x.soins > x.degats ? "Soins" : "DPS";
    x.role = SOINS.has(x.spe) ? "Soins" : TANKS.has(x.spe) ? "Tank" : r0 === "Soins" ? heur : r0 || heur;
    x.soinsH = x.role === "Soins" ? x.soins : 0;
    x.surSoinsH = x.role === "Soins" ? x.surSoins : 0;
    x.evites = (x._ev || 0) + (x.role !== "Tank" ? x._ht || 0 : 0);
    delete x._ev; delete x._ht;
  }

  // Dégâts subis par capacité, fusionnés par nom ; source gardée seulement si c'est un boss ou un monstre.
  const sorts = {};
  for (const e of entrees("dta")) {
    if (!e.guid || e.guid < 10 || !e.abilityIcon) continue; // ignore la mêlée (guid 1)
    const x = sorts[e.name];
    if (!x || (e.total || 0) > x.total) sorts[e.name] = { id: e.guid, icone: e.abilityIcon, total: e.total || 0 };
  }
  const caps = new Map();
  for (const e of entrees("dta")) {
    const src = (e.sources || []).find((s) => s.type === "Boss" || s.type === "NPC")?.name || "";
    const c = caps.get(e.name) || { nom: e.name, total: 0, source: src };
    c.total += e.total || 0;
    if (!c.source) c.source = src;
    caps.set(e.name, c);
  }

  const liste = [...joueurs.values()].sort((a, b) => b.degats - a.degats);
  const somme = (k) => liste.reduce((s, x) => s + x[k], 0);
  return {
    tempsCombat: Math.max(1, Math.round((fight.endTime - fight.startTime) / 1000)),
    degats: somme("degats"),
    soins: somme("soins"),
    surSoins: somme("surSoins"),
    subis: somme("subis"),
    evites: somme("evites"),
    morts: mortsListe.filter((m) => m.comptee).length,
    joueurs: liste,
    capacites: [...caps.values()].sort((a, b) => b.total - a.total).slice(0, 10),
    coupsFatals: [...coups.entries()].sort((a, b) => b[1] - a[1]).map(([nom, n]) => ({ nom, n })),
    mortsListe,
    parCapacite,
    sorts,
  };
}

// Somme de plusieurs pulls (récap d'un boss ou d'un raid).
// Soutien des soigneurs (mana récupéré par source, consommables), additionné sur plusieurs combats.
function fusionSoutien(details) {
  const S = {};
  for (const d of details) for (const [nom, s] of Object.entries(d.soutien || {})) {
    const y = (S[nom] ||= { mana: {}, pull: {}, utilises: {}, icones: {}, combats: 0 });
    y.combats++;
    Object.assign(y.icones, s.icones || {});
    for (const [k, v] of Object.entries(s.mana || {})) y.mana[k] = (y.mana[k] || 0) + v;
    for (const k of s.pull || []) y.pull[k] = (y.pull[k] || 0) + 1;
    for (const [k, v] of Object.entries(s.utilises || {})) y.utilises[k] = (y.utilises[k] || 0) + v;
  }
  return S;
}

export function agreger(details) {
  const joueurs = new Map();
  const caps = new Map();
  const coups = new Map();
  let T = 0;
  for (const d of details) {
    T += d.tempsCombat;
    for (const x of d.joueurs) {
      const y = joueurs.get(x.nom) || { ...x, degats: 0, soins: 0, surSoins: 0, subis: 0, evites: 0, morts: 0, soinsH: 0, surSoinsH: 0, nRoles: {} };
      for (const k of ["degats", "soins", "surSoins", "subis", "evites", "morts", "soinsH", "surSoinsH"]) y[k] += x[k] || 0;
      y.nRoles[x.role] = (y.nRoles[x.role] || 0) + 1;
      joueurs.set(x.nom, y);
    }
    for (const c of d.capacites) {
      const y = caps.get(c.nom) || { ...c, total: 0 };
      y.total += c.total;
      caps.set(c.nom, y);
    }
    for (const c of d.coupsFatals) coups.set(c.nom, (coups.get(c.nom) || 0) + c.n);
  }
  // Rôle de la soirée : celui tenu sur le plus de combats.
  for (const y of joueurs.values()) { y.role = Object.entries(y.nRoles).sort((p, q) => q[1] - p[1])[0][0]; delete y.nRoles; }
  const liste = [...joueurs.values()].sort((a, b) => b.degats - a.degats);
  const somme = (k) => liste.reduce((s, x) => s + x[k], 0);
  return {
    tempsCombat: Math.max(1, T),
    soutien: fusionSoutien(details),
    degats: somme("degats"),
    soins: somme("soins"),
    surSoins: somme("surSoins"),
    subis: somme("subis"),
    evites: somme("evites"),
    morts: [...coups.values()].reduce((s, n) => s + n, 0),
    joueurs: liste,
    capacites: [...caps.values()].sort((a, b) => b.total - a.total).slice(0, 10),
    coupsFatals: [...coups.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([nom, n]) => ({ nom, n })),
  };
}

// Une fiche peut être propre à une difficulté (diffId 4 = Héroïque, 5 = Mythique) : elle passe avant la fiche générale.
function guideDuBoss(nom, diff) {
  const n = (nom || "").toLowerCase();
  const L = chargerGuides().filter((x) => [x.nom, ...(x.logs || [])].some((l) => l && l.toLowerCase() === n));
  return L.find((x) => diff && x.diffId === diff) || L.find((x) => !x.diffId) || null;
}

function zoneDuBoss(nom) {
  const n = (nom || "").toLowerCase();
  const g = chargerGuides().find((x) => [x.nom, ...(x.logs || [])].some((l) => l && l.toLowerCase() === n));
  return g ? g.raid : null;
}

export async function construireRaids(wcl, code, { coupureWipe = 4, top = null, jeu = false } = {}) {
  const report = await wcl.fetchReport(code);
  const fights = (report.fights || []).filter(estBossDeRaid);
  if (!fights.length) throw new Error(`Aucun combat de boss de raid dans le rapport ${code}.`);
  const ids = fights.map((f) => f.id);

  // Rôles : liste de playerDetails où le joueur a passé le plus de combats.
  const d = await wcl.gql(`query($code: String!) { reportData { report(code: $code) { pd: playerDetails(fightIDs: [${ids.join(",")}]) } } }`, { code });
  const roles = {};
  const pd = d.reportData.report.pd?.data?.playerDetails || {};
  const poids = {};
  for (const [liste, role] of Object.entries(ROLES)) {
    for (const p of pd[liste] || []) {
      const n = (p.specs || []).reduce((s, x) => s + (x.count || 0), 0);
      if (!(p.name in poids) || n > poids[p.name]) {
        poids[p.name] = n;
        roles[p.name] = role;
      }
    }
  }

  // Tables combat par combat, par petits lots (les réponses de Warcraft Logs sont volumineuses).
  const tables = await wcl.fetchTables(code, ids, TABLES, 3);

  // Classements Warcraft Logs (percentile par spé, kills seulement) : dégâts pour DPS et tanks, soins pour les soigneurs.
  const parse = {};
  const kills = fights.filter((f) => f.kill).map((f) => f.id);
  if (kills.length) {
    try {
      const rq = await wcl.gql(`query { reportData { report(code: "${code}") { d: rankings(fightIDs: [${kills}], playerMetric: dps) h: rankings(fightIDs: [${kills}], playerMetric: hps) } } }`);
      const rep = rq.reportData?.report || {};
      for (const [cle, role] of [["d", ["dps", "tanks"]], ["h", ["healers"]]])
        for (const f of rep[cle]?.data || [])
          for (const r of role)
            for (const c of f.roles?.[r]?.characters || [])
              ((parse[f.fightID] ||= {})[c.name] = c.rankPercent);
    } catch {}
  }

  // Dissipations : pour chaque débuff à retirer (règle « dissipation » des fiches), chaque application,
  // qui l'a retiré et au bout de combien de temps. Événements Warcraft Logs, quelques points de quota par pull.
  const acteurs = Object.fromEntries((report.masterData?.actors || []).map((a) => [a.id, { nom: a.name, classe: a.subType }]));
  const dissip = {};
  const aSuivre = fights.map((f) => ({ f, regles: (guideDuBoss(f.name, f.difficulty)?.analyse || []).filter((r) => r.regle === "dissipation") })).filter((x) => x.regles.length);
  for (let i = 0; i < aSuivre.length; i += 3) {
    const lot = aSuivre.slice(i, i + 3);
    const champs = lot.map(({ f, regles }) => {
      const noms = regles.map((r) => `'${r.capacite.replace(/'/g, "\\'")}'`).join(", ");
      return `b${f.id}: events(fightIDs: [${f.id}], dataType: Debuffs, hostilityType: Friendlies, filterExpression: "ability.name in (${noms})", limit: 2000) { data }
        d${f.id}: events(fightIDs: [${f.id}], dataType: Dispels, limit: 2000) { data }`;
    }).join("\n");
    let r;
    try { r = (await wcl.gql(`query { reportData { report(code: "${code}") { ${champs} } } }`)).reportData?.report || {}; } catch { continue; }
    for (const { f, regles } of lot) {
      const deb = r[`b${f.id}`]?.data || [], dis = r[`d${f.id}`]?.data || [];
      const idsCap = {}; // abilityGameID -> nom de la règle (déduit des applications)
      const ouverts = new Map(), res = {};
      const nomCap = (id) => idsCap[id];
      // Les événements ne portent que l'identifiant : on associe chaque identifiant au nom via le filtre (un seul nom par lot le plus souvent).
      if (regles.length === 1) for (const e of deb) idsCap[e.abilityGameID] = regles[0].capacite;
      else {
        try {
          const q = await wcl.gql(`query { reportData { report(code: "${code}") { masterData { abilities { gameID name } } } } }`);
          for (const a of q.reportData?.report?.masterData?.abilities || []) if (regles.some((x) => x.capacite === a.name)) idsCap[a.gameID] = a.name;
        } catch {}
      }
      for (const e of deb) {
        const cap = nomCap(e.abilityGameID); if (!cap) continue;
        const cle = `${cap}|${e.targetID}`;
        if (e.type === "applydebuff") ouverts.set(cle, e.timestamp);
        else if (e.type === "removedebuff" && ouverts.has(cle)) {
          const debut = ouverts.get(cle); ouverts.delete(cle);
          const d = dis.find((x) => x.targetID === e.targetID && x.extraAbilityGameID === e.abilityGameID && Math.abs(x.timestamp - e.timestamp) <= 150);
          (res[cap] ||= []).push({ cible: acteurs[e.targetID]?.nom || "?", duree: Math.round((e.timestamp - debut) / 100) / 10, par: d ? acteurs[d.sourceID]?.nom || "?" : null, classePar: d ? acteurs[d.sourceID]?.classe : null });
        }
      }
      for (const [cle, debut] of ouverts) { // jamais retiré avant la fin du combat (ou la mort)
        const [cap, cible] = cle.split("|");
        (res[cap] ||= []).push({ cible: acteurs[cible]?.nom || "?", duree: Math.round(((f.endTime || debut) - debut) / 100) / 10, par: null, classePar: null });
      }
      dissip[f.id] = res;
    }
  }

  // Éloignement (règle « eloignement », ex. Soul Rip) : à la fin du débuff, distance de chaque ciblé au boss
  // et au reste des ciblés de la même vague, d'après les positions des événements Warcraft Logs.
  const eloign = {};
  const aMesurer = fights.map((f) => ({ f, regles: (guideDuBoss(f.name, f.difficulty)?.analyse || []).filter((r) => r.regle === "eloignement") })).filter((x) => x.regles.length);
  for (const { f, regles } of aMesurer) {
    try {
      const noms = regles.map((r) => `'${r.capacite}'`).join(", ");
      const eclats = regles.map((r) => r.eclat).filter(Boolean).map((n) => `'${n}'`).join(", ");
      const q = await wcl.gql(`query { reportData { report(code: "${code}") { events(fightIDs: [${f.id}], dataType: Debuffs, hostilityType: Friendlies, filterExpression: "ability.name in (${noms})", limit: 1000) { data }${eclats ? `
        eclats: events(fightIDs: [${f.id}], dataType: DamageTaken, hostilityType: Friendlies, filterExpression: "ability.name in (${eclats})", limit: 2000) { data }` : ""} } } }`);
      const ev = q.reportData?.report?.events?.data || [];
      // Éclats (ex. Fractured Soul) : dégâts de zone autour de chaque ciblé quand l'âme se détache.
      // Un ciblé qui touche quelqu'un d'autre était trop collé.
      const eclatsEv = (q.reportData?.report?.eclats?.data || []).filter((e) => e.type === "damage" && e.sourceID !== e.targetID);
      // Vagues : regroupées par instant de fin (à 300 ms près).
      const vagues = [];
      let boss = null;
      for (const e of ev) {
        if (e.type === "applydebuff") boss ??= e.sourceID;
        if (e.type !== "removedebuff") continue;
        let v = vagues.find((x) => Math.abs(x.t - e.timestamp) < 300);
        if (!v) vagues.push((v = { t: e.timestamp, cibles: [] }));
        if (!v.cibles.includes(e.targetID)) v.cibles.push(e.targetID);
      }
      if (!vagues.length) continue;
      const champs = vagues.map((v, i) => `v${i}: events(fightIDs: [${f.id}], startTime: ${v.t - 2500}, endTime: ${v.t + 150}, dataType: All, includeResources: true, limit: 3000) { data }`).join("\n");
      const r = (await wcl.gql(`query { reportData { report(code: "${code}") { ${champs} } } }`)).reportData?.report || {};
      const res = [];
      vagues.forEach((v, i) => {
        const pos = {}; // dernière position connue de chaque acteur avant la fin du débuff
        for (const e of r[`v${i}`]?.data || []) {
          if (e.x == null || e.timestamp > v.t + 150) continue;
          const a = e.resourceActor === 2 ? e.targetID : e.sourceID;
          if (!pos[a] || pos[a].t <= e.timestamp) pos[a] = { x: e.x / 100, y: e.y / 100, t: e.timestamp };
        }
        const pb = pos[boss];
        const pts = v.cibles.filter((c) => pos[c]).map((c) => ({ c, ...pos[c] }));
        const cx = pts.reduce((s, p) => s + p.x, 0) / (pts.length || 1), cy = pts.reduce((s, p) => s + p.y, 0) / (pts.length || 1);
        // Carte : position de tout le raid (et du boss) au moment où les âmes apparaissent.
        const carte = pb ? { boss: { x: Math.round(pb.x), y: Math.round(pb.y) }, raid: Object.entries(pos).filter(([a]) => acteurs[a]).map(([a, p]) => ({ nom: acteurs[a].nom, classe: acteurs[a].classe, x: Math.round(p.x), y: Math.round(p.y), cible: v.cibles.includes(+a) })) } : null;
        const touches = eclatsEv.filter((e) => e.timestamp >= v.t - 300 && e.timestamp <= v.t + 2000 && v.cibles.includes(e.sourceID));
        res.push({ vague: i + 1, carte, joueurs: v.cibles.map((c) => {
          const p = pos[c];
          const voisins = Object.entries(pos).filter(([a]) => +a !== c && acteurs[a]).map(([, q]) => Math.hypot(p.x - q.x, p.y - q.y));
          return { nom: acteurs[c]?.nom || "?", classe: acteurs[c]?.classe,
            dBoss: p && pb ? Math.round(Math.hypot(p.x - pb.x, p.y - pb.y)) : null,
            dGroupe: p && pts.length > 1 ? Math.round(Math.hypot(p.x - cx, p.y - cy)) : null,
            dVoisin: p && voisins.length ? Math.round(Math.min(...voisins) * 10) / 10 : null,
            touche: eclats ? [...new Set(touches.filter((e) => e.sourceID === c).map((e) => acteurs[e.targetID]?.nom).filter(Boolean))] : undefined };
        }) });
      });
      eloign[f.id] = { [regles[0].capacite]: res };
    } catch {}
  }

  // Adds (règle « adds », ex. tréants de Bandalar) : dégâts des adds sur chaque joueur, et durée de vie de chaque vague
  // (de la première invocation à la mort du dernier add).
  const adds = {};
  const aCompter = fights.map((f) => ({ f, regles: (guideDuBoss(f.name, f.difficulty)?.analyse || []).filter((r) => r.regle === "adds") })).filter((x) => x.regles.length);
  for (const { f, regles } of aCompter) {
    try {
      const champs = regles.map((r, i) => `d${i}: table(fightIDs: [${f.id}], dataType: DamageTaken, hostilityType: Friendlies, filterExpression: "source.name = '${r.source}'")
        m${i}: events(fightIDs: [${f.id}], dataType: Deaths, hostilityType: Enemies, filterExpression: "target.name = '${r.source}'", limit: 500) { data }
        c${i}: events(fightIDs: [${f.id}], dataType: Casts, hostilityType: Enemies, filterExpression: "ability.name = '${r.capacite}'", limit: 200) { data }`).join("\n");
      const r = (await wcl.gql(`query { reportData { report(code: "${code}") { ${champs} } } }`)).reportData?.report || {};
      const res = {};
      regles.forEach((rg, i) => {
        const coups = {};
        for (const e of r[`d${i}`]?.data?.entries || []) if (e.total) coups[e.name] = e.total;
        const s = (t) => Math.round((t - f.startTime) / 100) / 10;
        // Vagues : invocations espacées de plus de 20 s.
        const debuts = [];
        for (const e of (r[`c${i}`]?.data || []).filter((e) => e.type === "cast")) if (!debuts.length || e.timestamp - debuts.at(-1).dernier > 20000) debuts.push({ t: e.timestamp, dernier: e.timestamp }); else debuts.at(-1).dernier = e.timestamp;
        const morts = (r[`m${i}`]?.data || []).filter((e) => e.type === "death").map((e) => e.timestamp);
        const vagues = debuts.map((v, k) => {
          const suite = debuts[k + 1]?.t ?? Infinity;
          const m = morts.filter((t) => t >= v.t && t < suite);
          const complete = m.length >= (rg.nombre || 1);
          return { debut: s(v.t), fin: complete ? s(Math.max(...m)) : null, tues: m.length, coupee: !complete && suite !== Infinity };
        });
        res[rg.capacite] = { coups, vagues };
      });
      adds[f.id] = res;
    } catch {}
  }

  // Interruptions (règle « interruption », ex. Shriek) : incantations commencées, coupées (et par qui), passées.
  const interr = {};
  const aCouper = fights.map((f) => ({ f, regles: (guideDuBoss(f.name, f.difficulty)?.analyse || []).filter((r) => r.regle === "interruption") })).filter((x) => x.regles.length);
  for (const { f, regles } of aCouper) {
    try {
      const noms = regles.map((r) => `'${r.capacite}'`).join(", ");
      const r = (await wcl.gql(`query { reportData { report(code: "${code}") {
        c: events(fightIDs: [${f.id}], dataType: Casts, hostilityType: Enemies, filterExpression: "ability.name in (${noms})", limit: 500) { data }
        i: events(fightIDs: [${f.id}], dataType: Interrupts, limit: 500) { data } } } }`)).reportData?.report || {};
      const casts = r.c?.data || [];
      const res = {};
      for (const rg of regles) {
        // Les identifiants du sort, pris sur les incantations relevées (le nom est filtré côté Warcraft Logs).
        const ids = new Set(casts.map((e) => e.abilityGameID));
        const coupes = (r.i?.data || []).filter((e) => e.type === "interrupt" && ids.has(e.extraAbilityGameID)).map((e) => acteurs[e.sourceID]?.nom).filter(Boolean);
        res[rg.capacite] = { lances: casts.filter((e) => e.type === "begincast").length, passes: casts.filter((e) => e.type === "cast").length, coupes };
      }
      interr[f.id] = res;
    } catch {}
  }

  // Soutien des soigneurs : mana récupéré par source (événements de ressource « mana ») et consommables
  // (auras de type élixir, flacon, nourriture au pull ; potions et runes de mana pendant le combat).
  const soutien = {};
  const jeuParFight = {};
  try {
    const qa = await wcl.gql(`query { reportData { report(code: "${code}") { masterData { abilities { gameID name icon } } } } }`);
    const AB = Object.fromEntries((qa.reportData?.report?.masterData?.abilities || []).map((x) => [x.gameID, x]));
    // Jeu de chaque joueur (sorts, rangs, procs, entretien) : seulement à la demande (moteur automatique).
    if (jeu) for (const f of fights) { try { const r = await jeuDuCombat(wcl, code, f, AB, acteurs, tables[f.id]); if (r) jeuParFight[f.id] = r; } catch {} }
    for (const f of fights) {
      try {
        const r = (await wcl.gql(`query { reportData { report(code: "${code}") {
          m: events(fightIDs: [${f.id}], dataType: Resources, filterExpression: "resourceChangeType = 0", limit: 10000) { data }
          ci: events(fightIDs: [${f.id}], dataType: CombatantInfo, limit: 100) { data } } } }`)).reportData?.report || {};
        const S = {};
        const de = (id) => (S[acteurs[id]?.nom] ||= { mana: {}, pull: [], utilises: {}, icones: {} });
        for (const e of r.m?.data || []) {
          if (e.type !== "resourcechange" || !acteurs[e.targetID]) continue;
          const ab = AB[e.abilityGameID], nom = ab?.name || `Sort ${e.abilityGameID}`, gain = (e.resourceChange || 0) - (e.waste || 0);
          if (gain <= 0) continue;
          const s = de(e.targetID);
          s.mana[nom] = (s.mana[nom] || 0) + gain;
          if (ab?.icon) s.icones[nom] = ab.icon;
          if (/^inv_/.test(ab?.icon || "") && e.sourceID === e.targetID) s.utilises[nom] = (s.utilises[nom] || 0) + 1;
        }
        for (const e of r.ci?.data || []) {
          if (!acteurs[e.sourceID]) continue;
          const s = de(e.sourceID);
          const au = (e.auras || []).filter((x) => /^inv_/.test(x.icon || "") && !/xp boost/i.test(x.name || ""));
          s.pull = [...new Set(au.map((x) => x.name))];
          for (const x of au) s.icones[x.name] = x.icon;
        }
        soutien[f.id] = S;
      } catch {}
    }
  } catch {}

  // Un même rapport peut couvrir plusieurs raids (ex. Onyxia puis le Mont Hyjal) : un raid par zone.
  const parZone = new Map();
  for (const f of fights) {
    const zone = zoneDuBoss(f.name) || report.zone?.name || report.title || "Raid";
    if (!parZone.has(zone)) parZone.set(zone, []);
    parZone.get(zone).push(f);
  }
  const raids = [];
  for (const [zone, fz] of parZone) {
    const bosses = new Map();
    const details = [];
    for (const f of fz) {
      const detail = resumerPull(tables[f.id] || {}, f, roles, coupureWipe);
      if (parse[f.id]) detail.parse = parse[f.id];
      if (dissip[f.id]) detail.dissip = dissip[f.id];
      if (eloign[f.id]) detail.eloign = eloign[f.id];
      if (adds[f.id]) detail.adds = adds[f.id];
      if (interr[f.id]) detail.interr = interr[f.id];
      if (jeuParFight[f.id]) detail.jeu = jeuParFight[f.id];
      if (soutien[f.id]) detail.soutien = Object.fromEntries(Object.entries(soutien[f.id]).filter(([nom]) => detail.joueurs.some((j) => j.nom === nom && j.role === "Soins")));
      details.push(detail);
      const cle = `${f.encounterID}-${f.difficulty}`;
      if (!bosses.has(cle)) bosses.set(cle, { nom: f.name, enc: f.encounterID, diffId: f.difficulty, difficulte: DIFFICULTES[f.difficulty] || `Difficulté ${f.difficulty}`, pulls: [] });
      bosses.get(cle).pulls.push({ pv: f.kill ? 0 : Number(f.bossPercentage ?? 100), d: detail.tempsCombat, kill: !!f.kill, morts: detail.morts, detail });
    }
    const sorts = {};
    for (const d of details) {
      for (const [nom, x] of Object.entries(d.sorts || {})) if (!sorts[nom] || x.total > sorts[nom].total) sorts[nom] = x;
      delete d.sorts;
    }
    for (const x of Object.values(sorts)) delete x.total;
    // Référence : moyenne des 10 meilleurs kills de chaque boss (si disponible).
    if (top) for (const b of bosses.values()) {
      // Notre composition : celle du kill, sinon celle du pull avec le plus de joueurs.
      const ref = b.pulls.find((p) => p.kill) || [...b.pulls].sort((x, y) => y.detail.joueurs.length - x.detail.joueurs.length)[0];
      const n = (role) => ref.detail.joueurs.filter((j) => j.role === role).length;
      b.compo = { t: n("Tank"), h: n("Soins"), d: n("DPS") };
      try { b.top = await top(b.enc, b.diffId, b.compo); } catch { b.top = null; }
    }
    const diffs = [...new Set([...bosses.values()].map((b) => b.difficulte))];
    raids.push({
      code: parZone.size > 1 ? `${code}~${zone}` : code,
      rapport: code,
      debut: report.startTime + Math.min(...fz.map((f) => f.startTime || 0)),
      zone,
      guilde: report.guild?.name || "",
      diff: diffs.join(" / "),
      coupureWipe,
      sorts,
      recap: agreger(details),
      bosses: [...bosses.values()],
    });
  }
  return raids;
}

// Regroupe les raids par soirée (date à Paris), du plus ancien au plus récent.
export function regrouperSoirees(raids) {
  const jour = (ms) => new Date(ms).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  const parJour = new Map();
  for (const r of [...raids].sort((a, b) => a.debut - b.debut)) {
    const k = jour(r.debut);
    if (!parJour.has(k)) parJour.set(k, { date: k, raids: [] });
    const L = parJour.get(k).raids;
    const pulls = (x) => x.bosses.reduce((s, b) => s + b.pulls.length, 0);
    const i = L.findIndex((x) => x.zone === r.zone);
    if (i < 0) L.push(r);
    else if (pulls(r) > pulls(L[i])) L[i] = r; // deux logs du même raid ce soir-là : on garde le plus complet
  }
  return [...parJour.values()];
}
