// Raid Recap en automatique (GitHub Actions) : aucune intervention de Claude, seulement l'API Warcraft Logs.
//   node moteur/auto.mjs scan          nouveaux rapports de raid (ou rapports qui ont grandi) → analyse → site
//   node moteur/auto.mjs top           recalcul des références du top mondial pour nos boss (mercredi matin)
//   node moteur/auto.mjs rapport CODE  analyse forcée d'un rapport précis
// Variables : WCL_CLIENT_ID, WCL_CLIENT_SECRET (secrets du dépôt),
// RR_SOURCES : comptes et guildes Warcraft Logs à surveiller, ex. « user:262942,guild:838054 ».
import { readFile, writeFile, mkdir, cp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { makeClient } from "./wcl.js";
import { construireRaids } from "./recap.js";
import { chargerTop } from "./top.js";
import { makeSite } from "./site.js";
import { chargerJeuRef } from "./jeu.js";

const ICI = path.dirname(fileURLToPath(import.meta.url)); // dossier moteur/ du dépôt
const RACINE = path.resolve(ICI, ".."); // racine du dépôt = racine du site GitHub Pages
const FICHIER_ETAT = path.join(ICI, "etat.json");
// Dossier de travail séparé des modèles (moteur/site) : données des raids et site généré.
const TRAVAIL = path.join(ICI, "travail");
const FICHIER_RAIDS = path.join(TRAVAIL, "donnees", "raids.json");
const DOSSIER_TOP = path.join(ICI, "cache", "top");
// Raids suivis : expression sur le nom de zone Warcraft Logs (Midnight saison 3 par défaut).
const RAIDS = new RegExp(process.env.RR_RAIDS || "Worldcore|Gearhold", "i");
const SOURCES = (process.env.RR_SOURCES || "guild:768009,character:72358181").split(",").map((s) => s.trim().split(":")).filter(([t, id]) => /^(user|guild|character)$/.test(t) && +id);
const JOURS_MAX = +(process.env.RR_JOURS_MAX || 10); // rapports plus anciens ignorés
const QUOTA_MIN = 150; // on s'arrête avant d'épuiser le quota horaire

const ids = { clientId: process.env.WCL_CLIENT_ID, clientSecret: process.env.WCL_CLIENT_SECRET };
const wcl = makeClient(ids);
const site = makeSite(TRAVAIL);
const log = (...a) => console.log(new Date().toLocaleString("fr-FR", { timeZone: "Europe/Paris" }), "|", ...a);

const lireJson = async (f, def) => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return def; } };

// Au premier passage, raids.json n'existe pas dans le dépôt : on le reconstruit depuis le donnees.js publié.
async function amorcer() {
  const f = FICHIER_RAIDS;
  if (await lireJson(f, null)) return;
  // Ancien emplacement (moteur/donnees) : repris tel quel.
  const ancien = await lireJson(path.join(ICI, "donnees", "raids.json"), null);
  if (ancien) {
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, JSON.stringify(ancien));
    await rm(path.join(ICI, "donnees"), { recursive: true, force: true });
    log(`Reprise de ${Object.keys(ancien).length} raids depuis moteur/donnees.`);
    return;
  }
  try {
    const ctx = { window: {} };
    vm.runInNewContext(await readFile(path.join(RACINE, "donnees.js"), "utf8"), ctx);
    const raids = {};
    for (const s of ctx.window.SOIREES || []) for (const r of s.raids) raids[r.code] = r;
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, JSON.stringify(raids));
    log(`Amorçage : ${Object.keys(raids).length} raids repris du site publié.`);
  } catch (e) { log("Amorçage impossible :", e.message); }
}

// Rapports Retail : API principale (www). Un personnage n'a pas de liste de rapports à lui :
// on prend ses rapports récents (characterData.recentReports).
async function listerRapports() {
  const vus = new Map();
  const champs = "data { code title startTime endTime zone { name } }";
  for (const [type, id] of SOURCES) {
    const q = type === "character"
      ? `query { characterData { character(id: ${id}) { recentReports(limit: 25) { ${champs} } } } }`
      : `query { reportData { reports(${type}ID: ${id}, limit: 25) { ${champs} } } }`;
    try {
      const d = await wcl.gql(q);
      const brut = type === "character" ? d.characterData?.character?.recentReports?.data : d.reportData?.reports?.data;
      const L = (brut || []).filter((r) => RAIDS.test(r.zone?.name || ""));
      log(`${type} ${id} : ${L.length} rapport(s) de raid suivis.`);
      for (const r of L) vus.set(r.code, r);
    } catch (e) { log(`Liste ${type} ${id} :`, e.message); }
  }
  return [...vus.values()];
}

// Rapports ajoutés à la main (lien donné dans la conversation) : suivis 2 jours, au cas où ils grandissent encore.
async function rapportsManuels(etat) {
  const L = [];
  etat.manuels = (etat.manuels || []).filter((m) => m.ajout > Date.now() - 2 * 864e5);
  for (const m of etat.manuels) {
    try {
      const r = (await wcl.gql(`query { reportData { report(code: "${m.code}") { code startTime endTime zone { name } } } }`)).reportData?.report;
      if (r) L.push(r);
    } catch (e) { log(`Rapport manuel ${m.code} :`, e.message); }
  }
  return L;
}

async function quotaOk() {
  try { const q = await wcl.quota(); log(`Quota Warcraft Logs : ${q.restants}/${q.limite} (remise à zéro dans ${q.reset_min} min)`); return q.restants >= QUOTA_MIN; }
  catch { return true; }
}

async function analyser(code) {
  const liste = await construireRaids(wcl, code, {
    coupureWipe: 4,
    jeu: true,
    top: (enc, diff, compo) => chargerTop(wcl, enc, diff, DOSSIER_TOP, compo),
  });
  await site.ajouter(liste);
  log(`Analysé ${code} : ${liste.map((r) => `${r.zone} (${r.bosses.length} boss)`).join(", ")}`);
  return liste;
}

// Références de jeu des meilleurs joueurs, pour chaque spé vue dans nos raids (cache 8 jours).
// Calculées petit à petit, dans la limite du quota : au plus « max » nouvelles par passage.
async function referencesJeu(raids, { forcer = false, max = 8 } = {}) {
  const cibles = new Map();
  for (const r of raids) for (const b of r.bosses) {
    if (!b.enc || !b.diffId) continue;
    const groupes = {};
    for (const p of b.pulls) for (const j of p.detail?.joueurs || []) {
      if (!j.spe || !j.classe || !p.detail?.jeu?.[j.nom]) continue;
      const k = `${b.enc}|${b.diffId}|${j.classe}|${j.spe}`;
      (groupes[k] ||= { enc: b.enc, diff: b.diffId, classe: j.classe, spe: j.spe, role: j.role, ilvls: [] }).ilvls.push(j.ilvl || 0);
    }
    for (const [k, g] of Object.entries(groupes)) cibles.set(k, g);
  }
  let faits = 0;
  for (const g of cibles.values()) {
    const fichier = path.join(DOSSIER_TOP, `jeu-${g.enc}-${g.diff}-${g.classe}-${g.spe}.json`.replace(/\s+/g, ""));
    const deja = await lireJson(fichier, null);
    if (!forcer && deja && Date.now() - deja.date < (+process.env.RR_TOP_VALIDITE_JOURS || 3) * 864e5) continue;
    if (faits >= max) break;
    if (!(await quotaOk())) { log("Quota trop bas : références de jeu reportées."); break; }
    const il = g.ilvls.filter(Boolean).sort((a, b) => a - b);
    try {
      const ref = await chargerJeuRef(wcl, { ...g, ilvl: il.length ? il[il.length >> 1] : null }, DOSSIER_TOP, { forcer: true });
      log(`Référence de jeu ${g.classe} ${g.spe} (boss ${g.enc}) : ${ref?.n ?? 0} joueurs.`);
      faits++;
    } catch (e) { log(`Référence de jeu ${g.classe} ${g.spe} :`, e.message); }
  }
  return faits;
}

// Toutes les références en cache, regroupées pour le site (window.REFS_JEU).
async function ecrireReferences() {
  const out = {};
  try {
    for (const f of await readdir(DOSSIER_TOP)) {
      if (!f.startsWith("jeu-")) continue;
      const r = await lireJson(path.join(DOSSIER_TOP, f), null);
      if (r) out[`${r.enc}|${r.diff}|${r.classe}|${r.spe}`] = r;
    }
  } catch {}
  await writeFile(path.join(TRAVAIL, "site", "references.js"), "window.REFS_JEU = " + JSON.stringify(out) + ";\n");
  return Object.keys(out).length;
}

// Copie le site généré (moteur/site) à la racine du dépôt, servie par GitHub Pages.
async function publierLocal() {
  await ecrireReferences().catch((e) => log("Références :", e.message));
  const src = path.join(TRAVAIL, "site");
  for (const e of await readdir(src)) await cp(path.join(src, e), path.join(RACINE, e), { recursive: true });
}

// Empreinte des modèles du site (moteur/site) : quand l'extension envoie une nouvelle version,
// le site est régénéré même sans nouveau rapport.
async function empreinteModeles() {
  const h = createHash("sha1");
  for (const f of (await readdir(path.join(ICI, "site"))).sort()) h.update(f).update(await readFile(path.join(ICI, "site", f)));
  return h.digest("hex");
}

async function scan() {
  const etat = await lireJson(FICHIER_ETAT, { rapports: {} });
  const limite = Date.now() - JOURS_MAX * 864e5;
  const auto = (await listerRapports()).filter((r) => r.startTime > limite);
  const L = [...new Map([...auto, ...(await rapportsManuels(etat))].map((r) => [r.code, r])).values()];
  log(`${L.length} rapport(s) de raid à vérifier.`);
  let fait = 0;
  for (const r of L.sort((a, b) => a.startTime - b.startTime)) {
    if (etat.rapports[r.code] === r.endTime) continue; // déjà analysé dans cet état
    if (!(await quotaOk())) { log("Quota trop bas : la suite au prochain passage."); break; }
    try { await analyser(r.code); etat.rapports[r.code] = r.endTime; fait++; }
    catch (e) { log(`Échec ${r.code} :`, e.message); }
  }
  const nRef = await referencesJeu(Object.values(await lireJson(FICHIER_RAIDS, {}))).catch(() => 0);
  if (nRef && !fait) fait = -1;
  const emp = await empreinteModeles().catch(() => null);
  if (fait === -1 || (!fait && emp && emp !== etat.modeles)) { await site.generer(); fait = -1; log("Site régénéré (modèles ou références de jeu)."); }
  if (fait) await publierLocal();
  if (emp) etat.modeles = emp;
  etat.dernierScan = new Date().toISOString();
  await writeFile(FICHIER_ETAT, JSON.stringify(etat, null, 1));
  log(fait > 0 ? `${fait} rapport(s) ajouté(s) ou mis à jour.` : fait ? "Site régénéré avec les nouveaux modèles." : "Rien de nouveau.");
}

// Mercredi matin : références du top recalculées pour chaque boss que la guilde a joué ces 30 derniers jours,
// avec la composition de notre dernier passage. Elles restent valables jusqu'au mercredi suivant.
async function top() {
  const raids = Object.values(await lireJson(FICHIER_RAIDS, {}));
  const recentsJeu = raids.filter((r) => r.debut > Date.now() - 30 * 864e5);
  const recents = raids.filter((r) => r.debut > Date.now() - 30 * 864e5).sort((a, b) => a.debut - b.debut);
  const cibles = new Map();
  for (const r of recents) for (const b of r.bosses) if (b.enc && b.diffId) cibles.set(`${b.enc}-${b.diffId}`, b);
  log(`${cibles.size} boss à rafraîchir.`);
  for (const b of cibles.values()) {
    if (!(await quotaOk())) { log("Quota trop bas : arrêt, le reste sera calculé à la demande."); break; }
    try { const t = await chargerTop(wcl, b.enc, b.diffId, DOSSIER_TOP, b.compo, { forcer: true }); log(`Top ${b.nom} : ${t?.n ?? 0} kills de référence.`); }
    catch (e) { log(`Top ${b.nom} :`, e.message); }
  }
  // Références de jeu des meilleurs joueurs pour chaque spé de la guilde (le reste au fil des passages).
  const n = await referencesJeu(recentsJeu, { forcer: true, max: 60 }).catch(() => 0);
  if (n) { await site.generer(); await publierLocal(); }
}

const [mode = "scan", arg] = process.argv.slice(2);
await amorcer();
if (mode === "scan") await scan();
else if (mode === "top") await top();
else if (mode === "rapport" && arg) {
  const code = (arg.match(/reports\/([A-Za-z0-9]{16})/) || [, arg])[1];
  await analyser(code);
  await publierLocal();
  const etat = await lireJson(FICHIER_ETAT, { rapports: {} });
  etat.rapports[code] = (await wcl.gql(`query { reportData { report(code: "${code}") { endTime } } }`).catch(() => null))?.reportData?.report?.endTime ?? "forcé";
  etat.manuels = [...(etat.manuels || []).filter((m) => m.code !== code), { code, ajout: Date.now() }];
  await writeFile(FICHIER_ETAT, JSON.stringify(etat, null, 1));
} else { console.error("Usage : auto.mjs scan | top | rapport CODE"); process.exit(1); }
