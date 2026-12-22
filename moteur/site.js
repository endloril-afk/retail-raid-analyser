// Stockage des raids analysés et génération du site statique (index.html + app.js + donnees.js).
import { mkdir, readFile, writeFile, copyFile, access } from "node:fs/promises";
import vm from "node:vm";
import path from "node:path";
import { regrouperSoirees } from "./recap.js";

const MODELE = new URL("./site/", import.meta.url);

export function makeSite(dossier) {
  const fichierRaids = path.join(dossier, "donnees", "raids.json");
  const dossierSite = path.join(dossier, "site");

  async function lire() {
    try {
      return JSON.parse(await readFile(fichierRaids, "utf8"));
    } catch {
      return {};
    }
  }
  async function ecrire(raids) {
    await mkdir(path.dirname(fichierRaids), { recursive: true });
    await writeFile(fichierRaids, JSON.stringify(raids));
  }

  // Portraits des boss : copiés une fois dans site/boss/ pour ne pas dépendre d'un site tiers à l'affichage.
  async function portraits() {
    const ctx = { window: {} };
    try { vm.runInNewContext(await readFile(new URL("guides.js", MODELE), "utf8"), ctx); } catch { return; }
    const dossier = path.join(dossierSite, "boss");
    await mkdir(dossier, { recursive: true });
    for (const g of ctx.window.GUIDES || []) {
      if (!g.portrait) continue;
      const f = path.join(dossier, `${g.portrait}.jpg`);
      try { await access(f); continue; } catch {}
      try {
        const r = await fetch(`https://assets.rpglogs.com/img/warcraft/bosses/${g.portrait}-icon.jpg`, { headers: { "User-Agent": "RaidRecap/1.0 (site de guilde)" } });
        if (r.ok) await writeFile(f, Buffer.from(await r.arrayBuffer()));
      } catch {}
    }
  }

  async function generer() {
    const raids = await lire();
    const soirees = regrouperSoirees(Object.values(raids));
    await mkdir(dossierSite, { recursive: true });
    const version = Date.now().toString(36);
    const index = (await readFile(new URL("index.html", MODELE), "utf8")).replaceAll("__VERSION__", version);
    await writeFile(path.join(dossierSite, "index.html"), index);
    await copyFile(new URL("app.js", MODELE), path.join(dossierSite, "app.js"));
    await copyFile(new URL("guides.js", MODELE), path.join(dossierSite, "guides.js"));
    await copyFile(new URL("placements.js", MODELE), path.join(dossierSite, "placements.js"));
    await copyFile(new URL("jeu.js", MODELE), path.join(dossierSite, "jeu.js"));
    await writeFile(path.join(dossierSite, "donnees.js"), `window.SOIREES = ${JSON.stringify(soirees)};\n`);
    await writeFile(path.join(dossierSite, ".nojekyll"), "");
    await portraits();
    return { soirees: soirees.length, raids: Object.keys(raids).length, dossier: dossierSite };
  }

  return {
    generer,
    async ajouter(liste) {
      const raids = await lire();
      const L = Array.isArray(liste) ? liste : [liste];
      const rapport = L[0].rapport || L[0].code;
      for (const k of Object.keys(raids)) if (k === rapport || k.startsWith(rapport + "~")) delete raids[k];
      for (const raid of L) raids[raid.code] = raid;
      await ecrire(raids);
      return generer();
    },
    async retirer(code) {
      const raids = await lire();
      const cles = Object.keys(raids).filter((k) => k === code || k.startsWith(code + "~"));
      const existait = cles.length > 0;
      for (const k of cles) delete raids[k];
      await ecrire(raids);
      return { existait, ...(await generer()) };
    },
    async liste() {
      return Object.values(await lire())
        .sort((a, b) => a.debut - b.debut)
        .map((r) => ({ code: r.code, zone: r.zone, date: new Date(r.debut).toISOString(), boss: r.bosses.length }));
    },
    generer,
    dossierSite,
  };
}
