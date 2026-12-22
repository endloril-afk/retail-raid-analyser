// Client Warcraft Logs API v2 (OAuth client credentials + GraphQL).
const TOKEN_URL = "https://www.warcraftlogs.com/oauth/token";
const API_URL = process.env.WCL_API_URL || "https://www.warcraftlogs.com/api/v2/client";

let cachedToken = null; // { value, expiresAt }

async function getToken(clientId, clientSecret) {
  if (!clientId || !clientSecret) {
    throw new Error(
      "Identifiants Warcraft Logs manquants. Renseigne « Client ID » et « Client Secret » dans les réglages de l'extension (créés sur https://www.warcraftlogs.com/api/clients/)."
    );
  }
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    throw new Error(`Warcraft Logs a refusé les identifiants (HTTP ${res.status}). Vérifie Client ID / Client Secret.`);
  }
  const json = await res.json();
  cachedToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 };
  return cachedToken.value;
}

export function makeClient({ clientId, clientSecret, apiUrl = API_URL }) {
  async function gql(query, variables = {}) {
    const token = await getToken(clientId, clientSecret);
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 429) throw new Error("Quota horaire Warcraft Logs atteint. Réessaie après la remise à zéro (voir recap_statut).");
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.errors) {
      const msg = json.errors?.map((e) => e.message).join(" ; ") || `HTTP ${res.status}`;
      throw new Error(`Erreur API Warcraft Logs : ${msg}`);
    }
    return json.data;
  }

  async function quota() {
    const d = await gql(`{ rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn } }`);
    const r = d.rateLimitData;
    return {
      limite: r.limitPerHour,
      restants: Math.round(r.limitPerHour - r.pointsSpentThisHour),
      reset_min: Math.ceil(r.pointsResetIn / 60),
    };
  }

  async function fetchReport(code) {
    const d = await gql(
      `query($code: String!) { reportData { report(code: $code) {
        code title startTime endTime
        zone { id name }
        guild { name server { name } }
        owner { name }
        fights(killType: Encounters) {
          id encounterID name kill startTime endTime bossPercentage fightPercentage difficulty size lastPhase
        }
        masterData { actors(type: "Player") { id name subType server } }
      } } }`,
      { code }
    );
    const report = d.reportData?.report;
    if (!report) throw new Error(`Rapport « ${code} » introuvable ou privé.`);
    return report;
  }

  // Récupère des tables par lots (alias GraphQL) pour économiser les requêtes.
  async function fetchTables(code, fightIds, specs, batchSize = 8) {
    const out = {}; // out[fightId][specKey] = data
    for (let i = 0; i < fightIds.length; i += batchSize) {
      const batch = fightIds.slice(i, i + batchSize);
      const fields = [];
      for (const id of batch) {
        for (const s of specs) {
          if (s.only && !s.only.includes(id)) continue;
          fields.push(`${s.key}_${id}: table(fightIDs: [${id}], dataType: ${s.dataType}${s.extra ? ", " + s.extra : ""})`);
        }
      }
      if (!fields.length) continue;
      const d = await gql(`query($code: String!) { reportData { report(code: $code) { ${fields.join("\n")} } } }`, { code });
      const rep = d.reportData.report;
      for (const [alias, value] of Object.entries(rep)) {
        const m = alias.match(/^(.+)_(\d+)$/);
        if (!m) continue;
        const [, key, id] = m;
        (out[id] ||= {})[key] = value?.data ?? value;
      }
    }
    return out;
  }

  return { gql, quota, fetchReport, fetchTables };
}

// Accepte un code brut ou une URL warcraftlogs.com/reports/<code>.
export function parseReportCode(input) {
  const s = String(input || "").trim();
  const m = s.match(/reports\/([A-Za-z0-9]{16})/) || s.match(/^([A-Za-z0-9]{16})$/);
  if (!m) throw new Error(`« ${s} » n'est pas un code ou une URL de rapport Warcraft Logs valide.`);
  return m[1];
}
