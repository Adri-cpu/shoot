/**
 * shoot — Synchronisation confidentielle via Gist privé GitHub (Token personnel uniquement)
 * Fusion déterministe par identifiant unique (id), révision monotone (rev / updatedAt),
 * registre de suppressions (deletedIds / isDeleted) et synchronisation des rôles personnalisés.
 */

const CONFIG_STORAGE_KEY = 'shoot_gh_config_v1';
const GIST_FILENAME = 'shoot_portfolio_journal.json';

export function defaultConfig() {
  return { token: '', gistId: '' };
}

export function loadGitHubConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return defaultConfig();
    const parsed = JSON.parse(raw);
    return {
      token: (parsed.token || '').trim(),
      gistId: (parsed.gistId || '').trim()
    };
  } catch {
    return defaultConfig();
  }
}

export function saveGitHubConfig(cfg) {
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({
    token: (cfg.token || '').trim(),
    gistId: (cfg.gistId || '').trim()
  }));
}

export function clearGitHubConfig() {
  localStorage.removeItem(CONFIG_STORAGE_KEY);
}

export function isGitHubConfigured(cfg = loadGitHubConfig()) {
  return Boolean(cfg && cfg.token && cfg.token.trim());
}

function pickWinningEntry(a, b) {
  const revA = Number(a.rev || 1);
  const revB = Number(b.rev || 1);
  if (revA !== revB) {
    return revA > revB ? a : b;
  }
  const timeA = Date.parse(a.updatedAt || 0) || 0;
  const timeB = Date.parse(b.updatedAt || 0) || 0;
  if (timeA !== timeB) {
    return timeA > timeB ? a : b;
  }
  if (Boolean(a.isDeleted) !== Boolean(b.isDeleted)) {
    return a.isDeleted ? a : b;
  }
  return a;
}

export function normalizeRecord(raw) {
  const startDate = String(raw.startDate || '').slice(0, 10);
  const rawEnd = String(raw.endDate || startDate).slice(0, 10);
  const endDate = rawEnd && rawEnd >= startDate ? rawEnd : startDate;
  const roles = Array.isArray(raw.roles)
    ? Array.from(new Set(raw.roles.map((r) => String(r || '').trim()).filter(Boolean)))
    : [];
  return {
    id: String(raw.id),
    rev: Number(raw.rev || 1),
    client: String(raw.client || '').trim(),
    subtitle: String(raw.subtitle || '').trim(),
    startDate,
    endDate,
    isAlternative: Boolean(raw.isAlternative),
    roles,
    hasBts: Boolean(raw.hasBts),
    hasFinal: Boolean(raw.hasFinal),
    note: String(raw.note || '').trim(),
    updatedAt: raw.updatedAt || '1970-01-01T00:00:00.000Z',
    isDeleted: Boolean(raw.isDeleted)
  };
}

export function mergeDatabases(localDB, remoteDB) {
  // 1. Registre des suppressions
  const tombstones = new Map();
  const ingestTombstones = (db) => {
    const dict = db?.deletedIds || {};
    for (const [id, meta] of Object.entries(dict)) {
      const incoming = typeof meta === 'object' && meta !== null
        ? { rev: Number(meta.rev || 1), deletedAt: meta.deletedAt || '1970-01-01T00:00:00.000Z' }
        : { rev: 1, deletedAt: String(meta) };
      const cur = tombstones.get(id);
      if (
        !cur ||
        incoming.rev > cur.rev ||
        (incoming.rev === cur.rev && (Date.parse(incoming.deletedAt) || 0) > (Date.parse(cur.deletedAt) || 0))
      ) {
        tombstones.set(id, incoming);
      }
    }
    for (const item of (db?.entries || [])) {
      if (item?.id && item.isDeleted) {
        const incoming = {
          rev: Number(item.rev || 1),
          deletedAt: item.updatedAt || '1970-01-01T00:00:00.000Z'
        };
        const cur = tombstones.get(String(item.id));
        if (
          !cur ||
          incoming.rev > cur.rev ||
          (incoming.rev === cur.rev && (Date.parse(incoming.deletedAt) || 0) > (Date.parse(cur.deletedAt) || 0))
        ) {
          tombstones.set(String(item.id), incoming);
        }
      }
    }
  };

  ingestTombstones(remoteDB);
  ingestTombstones(localDB);

  // 2. Fusion entrée par entrée
  const byId = new Map();

  for (const rItem of (remoteDB?.entries || [])) {
    if (rItem && rItem.id) {
      const norm = normalizeRecord(rItem);
      byId.set(norm.id, norm);
    }
  }

  for (const lItem of (localDB?.entries || [])) {
    if (!lItem || !lItem.id) continue;
    const normLocal = normalizeRecord(lItem);
    const existing = byId.get(normLocal.id);
    if (!existing) {
      byId.set(normLocal.id, normLocal);
    } else {
      byId.set(normLocal.id, pickWinningEntry(normLocal, existing));
    }
  }

  // 3. Application des suppressions
  for (const [id, tomb] of tombstones.entries()) {
    const entry = byId.get(id);
    if (entry) {
      const entryTime = Date.parse(entry.updatedAt || 0) || 0;
      const tombTime = Date.parse(tomb.deletedAt || 0) || 0;
      if (tomb.rev > entry.rev || (tomb.rev === entry.rev && tombTime >= entryTime)) {
        byId.set(id, {
          ...entry,
          isDeleted: true,
          rev: tomb.rev,
          updatedAt: tomb.deletedAt
        });
      }
    }
  }

  const mergedEntries = Array.from(byId.values()).sort((a, b) => {
    const da = a.startDate || '';
    const db = b.startDate || '';
    if (da !== db) return da < db ? -1 : 1;
    return String(a.id).localeCompare(String(b.id));
  });

  const deletedIdsObj = {};
  for (const [id, meta] of tombstones.entries()) {
    deletedIdsObj[id] = meta;
  }

  // 4. Synchronisation des rôles personnalisés et de leur état d'archivage / suppression
  const roleMetaMap = new Map();
  const ingestRoles = (db) => {
    if (!db) return;
    if (Array.isArray(db.knownRoles)) {
      for (const rawName of db.knownRoles) {
        const name = String(rawName || '').trim();
        if (!name) continue;
        if (!roleMetaMap.has(name)) {
          roleMetaMap.set(name, { archived: false, deleted: false, updatedAt: '1970-01-01T00:00:00.000Z' });
        }
      }
    }
    if (Array.isArray(db.archivedRoles)) {
      for (const rawName of db.archivedRoles) {
        const name = String(rawName || '').trim();
        if (!name) continue;
        const cur = roleMetaMap.get(name);
        if (!cur || cur.updatedAt === '1970-01-01T00:00:00.000Z') {
          roleMetaMap.set(name, { archived: true, deleted: false, updatedAt: '1970-01-01T00:00:01.000Z' });
        }
      }
    }
    if (db.roleMeta && typeof db.roleMeta === 'object') {
      for (const [rawName, meta] of Object.entries(db.roleMeta)) {
        const name = String(rawName || '').trim();
        if (!name || !meta || typeof meta !== 'object') continue;
        const incoming = {
          archived: Boolean(meta.archived),
          deleted: Boolean(meta.deleted),
          updatedAt: meta.updatedAt || '1970-01-01T00:00:00.000Z'
        };
        const cur = roleMetaMap.get(name);
        if (!cur || (Date.parse(incoming.updatedAt) || 0) >= (Date.parse(cur.updatedAt) || 0)) {
          roleMetaMap.set(name, incoming);
        }
      }
    }
  };

  ingestRoles(remoteDB);
  ingestRoles(localDB);

  // Tout rôle attaché à une fiche active reste présent dans le catalogue
  for (const item of mergedEntries) {
    if (!item.isDeleted && Array.isArray(item.roles)) {
      for (const rawRole of item.roles) {
        const name = String(rawRole || '').trim();
        if (!name) continue;
        const cur = roleMetaMap.get(name);
        if (!cur) {
          roleMetaMap.set(name, {
            archived: false,
            deleted: false,
            updatedAt: item.updatedAt || '1970-01-01T00:00:00.000Z'
          });
        } else if (cur.deleted) {
          roleMetaMap.set(name, { ...cur, deleted: false });
        }
      }
    }
  }

  const roleMetaObj = {};
  const knownRolesArr = [];
  const archivedRolesArr = [];

  for (const [name, meta] of Array.from(roleMetaMap.entries()).sort((a, b) => a[0].localeCompare(b[0], 'fr'))) {
    roleMetaObj[name] = meta;
    if (!meta.deleted) {
      knownRolesArr.push(name);
      if (meta.archived) {
        archivedRolesArr.push(name);
      }
    }
  }

  return {
    schemaVersion: 1,
    knownRoles: knownRolesArr,
    archivedRoles: archivedRolesArr,
    roleMeta: roleMetaObj,
    deletedIds: deletedIdsObj,
    entries: mergedEntries
  };
}

function buildHeaders(token) {
  return {
    'Authorization': 'Bearer ' + token.trim(),
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

export async function syncWithGitHub(localDB, config = loadGitHubConfig()) {
  if (!isGitHubConfigured(config)) {
    throw new Error('Token GitHub manquant.');
  }

  let gistId = (config.gistId || '').trim();

  // Recherche automatique d'un Gist privé existant
  if (!gistId) {
    const listResp = await fetch('https://api.github.com/gists?per_page=100', {
      headers: buildHeaders(config.token),
      cache: 'no-store'
    });
    if (!listResp.ok) {
      throw new Error(`Erreur GitHub (${listResp.status}) : vérifie ton Token (permission gist).`);
    }
    const gists = await listResp.json();
    const found = gists.find((g) => g.files && g.files[GIST_FILENAME]);
    if (found) {
      gistId = found.id;
      config.gistId = gistId;
      saveGitHubConfig(config);
    }
  }

  // Création initiale du Gist privé s'il n'existe pas encore
  if (!gistId) {
    const normalizedInitial = mergeDatabases(localDB, null);
    const createResp = await fetch('https://api.github.com/gists', {
      method: 'POST',
      headers: { ...buildHeaders(config.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        description: 'shoot — Journal synchronisé',
        public: false,
        files: {
          [GIST_FILENAME]: { content: JSON.stringify(normalizedInitial, null, 2) }
        }
      })
    });
    if (!createResp.ok) {
      throw new Error(`Impossible de créer le Gist privé (${createResp.status}).`);
    }
    const created = await createResp.json();
    config.gistId = created.id;
    saveGitHubConfig(config);
    return normalizedInitial;
  }

  // Lecture de la base distante
  const getResp = await fetch(`https://api.github.com/gists/${gistId}?t=${Date.now()}`, {
    headers: buildHeaders(config.token),
    cache: 'no-store'
  });

  if (getResp.status === 404) {
    config.gistId = '';
    saveGitHubConfig(config);
    return await syncWithGitHub(localDB, config);
  }

  if (!getResp.ok) {
    throw new Error(`Impossible de lire le Gist (${getResp.status}).`);
  }

  const gistData = await getResp.json();
  const fileObj = gistData.files?.[GIST_FILENAME];

  let remoteDB = null;
  if (fileObj) {
    let rawContent = fileObj.content;
    if (fileObj.truncated && fileObj.raw_url) {
      const rawResp = await fetch(fileObj.raw_url, { cache: 'no-store' });
      rawContent = await rawResp.text();
    }
    if (rawContent) {
      remoteDB = JSON.parse(rawContent);
    }
  }

  const merged = remoteDB ? mergeDatabases(localDB, remoteDB) : mergeDatabases(localDB, null);
  const serializedMerged = JSON.stringify(merged, null, 2);
  const serializedRemote = remoteDB ? JSON.stringify(remoteDB, null, 2) : '';

  if (serializedRemote !== serializedMerged) {
    const patchResp = await fetch(`https://api.github.com/gists/${gistId}`, {
      method: 'PATCH',
      headers: { ...buildHeaders(config.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: {
          [GIST_FILENAME]: { content: serializedMerged }
        }
      })
    });
    if (!patchResp.ok) {
      throw new Error(`Échec de mise à jour du Gist (${patchResp.status}).`);
    }
  }

  return merged;
}
