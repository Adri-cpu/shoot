/**
 * shoot — Application principale (iPhone, iPad, Mac)
 * Recensement des tournages, rôles cumulables, photos BTS et produits finaux.
 */

import {
  loadGitHubConfig,
  saveGitHubConfig,
  clearGitHubConfig,
  isGitHubConfigured,
  mergeDatabases,
  normalizeRecord,
  syncWithGitHub
} from './github-sync.js?v=1';

const LOCAL_DB_KEY = 'shoot_local_db_v1';

const MONTHS_SHORT_FR = [
  'janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin',
  'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'
];

const MONTHS_LONG_FR = [
  'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
  'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'
];

const state = {
  db: loadLocalDatabase(),
  filters: {
    query: '',
    year: '',
    role: '',
    finalStatus: '', // '' | 'missing' | 'saved'
    btsStatus: '',   // '' | 'yes' | 'no'
    entryType: '',   // '' | 'shoot' | 'alt'
    sortDesc: true
  },
  form: {
    editingId: null,
    selectedRoles: new Set(),
    hasBts: false,
    hasFinal: false
  },
  isSyncing: false,
  syncQueued: false,
  toastTimer: null
};

function emptyDatabase() {
  return {
    schemaVersion: 1,
    knownRoles: [],
    archivedRoles: [],
    roleMeta: {},
    deletedIds: {},
    entries: []
  };
}

function loadLocalDatabase() {
  try {
    const raw = localStorage.getItem(LOCAL_DB_KEY);
    if (!raw) return emptyDatabase();
    const parsed = JSON.parse(raw);
    return mergeDatabases(parsed, null);
  } catch {
    return emptyDatabase();
  }
}

function saveLocalDatabase() {
  localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(state.db));
}

function generateUUID() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function nextMonotonicISO(previousISO = '') {
  const prevMs = Date.parse(previousISO || '') || 0;
  const nowMs = Date.now();
  return new Date(Math.max(nowMs, prevMs + 1)).toISOString();
}

function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function foldText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function parseISODateParts(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3])
  };
}

function computeDurationDays(startDate, endDate) {
  const p1 = parseISODateParts(startDate);
  const p2 = parseISODateParts(endDate || startDate);
  if (!p1) return 1;
  if (!p2) return 1;
  const t1 = Date.UTC(p1.year, p1.month - 1, p1.day);
  const t2 = Date.UTC(p2.year, p2.month - 1, p2.day);
  const diff = Math.round((t2 - t1) / 86400000) + 1;
  return diff >= 1 ? diff : 1;
}

function formatDateRangeFR(startDate, endDate) {
  const p1 = parseISODateParts(startDate);
  if (!p1) return startDate || '';
  const p2 = parseISODateParts(endDate || startDate) || p1;

  const d1 = String(p1.day).padStart(2, '0');
  const d2 = String(p2.day).padStart(2, '0');
  const m1 = MONTHS_SHORT_FR[p1.month - 1] || '';
  const m2 = MONTHS_SHORT_FR[p2.month - 1] || '';

  if (p1.year === p2.year && p1.month === p2.month && p1.day === p2.day) {
    return `${d1} ${m1} ${p1.year}`;
  }
  if (p1.year === p2.year && p1.month === p2.month) {
    return `${d1} → ${d2} ${m1} ${p1.year}`;
  }
  if (p1.year === p2.year) {
    return `${d1} ${m1} → ${d2} ${m2} ${p1.year}`;
  }
  return `${d1} ${m1} ${p1.year} → ${d2} ${m2} ${p2.year}`;
}

function activeEntries() {
  return (state.db.entries || []).filter((e) => e && !e.isDeleted);
}

// ==========================================================================
// GESTION DES RÔLES PERSONNALISÉS (CRÉATION, ARCHIVAGE, SUPPRESSION D'INUTILISÉS)
// ==========================================================================

function getArchivedRolesSet() {
  const set = new Set(state.db.archivedRoles || []);
  const meta = state.db.roleMeta || {};
  for (const [name, info] of Object.entries(meta)) {
    if (info && typeof info === 'object') {
      if (info.deleted) set.delete(name);
      else if (info.archived) set.add(name);
      else set.delete(name);
    }
  }
  return set;
}

function getKnownActiveAndArchivedRoles() {
  const roles = new Set(state.db.knownRoles || []);
  for (const e of activeEntries()) {
    (e.roles || []).forEach((r) => r && roles.add(r));
  }
  const meta = state.db.roleMeta || {};
  for (const [name, info] of Object.entries(meta)) {
    if (info && info.deleted) {
      // Vérifie qu'aucune fiche active ne l'utilise
      const used = activeEntries().some((e) => (e.roles || []).includes(name));
      if (!used) roles.delete(name);
    }
  }
  return Array.from(roles).sort((a, b) => a.localeCompare(b, 'fr'));
}

function countRoleUsage(roleName) {
  let count = 0;
  for (const e of activeEntries()) {
    if ((e.roles || []).includes(roleName)) count += 1;
  }
  return count;
}

function setRoleArchived(name, shouldArchive) {
  if (!name) return;
  if (!state.db.roleMeta || typeof state.db.roleMeta !== 'object') {
    state.db.roleMeta = {};
  }
  const prevTime = state.db.roleMeta[name]?.updatedAt;
  state.db.roleMeta[name] = {
    archived: Boolean(shouldArchive),
    deleted: false,
    updatedAt: nextMonotonicISO(prevTime)
  };
  state.db = mergeDatabases(state.db, null);
  saveLocalDatabase();
  refreshFilterOptions();
  renderSettingsRoles();
  renderSettingsStats();
  if (!document.getElementById('modal-entry').classList.contains('hidden')) {
    renderFormRolePills();
  }
  if (isGitHubConfigured()) {
    triggerSync(false);
  }
}

function deleteUnusedRole(name) {
  if (!name || countRoleUsage(name) > 0) return;
  if (!state.db.roleMeta || typeof state.db.roleMeta !== 'object') {
    state.db.roleMeta = {};
  }
  const prevTime = state.db.roleMeta[name]?.updatedAt;
  state.db.roleMeta[name] = {
    archived: false,
    deleted: true,
    updatedAt: nextMonotonicISO(prevTime)
  };
  state.form.selectedRoles.delete(name);
  state.db = mergeDatabases(state.db, null);
  saveLocalDatabase();
  refreshFilterOptions();
  renderSettingsRoles();
  renderSettingsStats();
  if (!document.getElementById('modal-entry').classList.contains('hidden')) {
    renderFormRolePills();
  }
  if (isGitHubConfigured()) {
    triggerSync(false);
  }
}

// ==========================================================================
// FILTRAGE & RECHERCHE
// ==========================================================================

function matchesSearchQuery(entry, foldedQ, rawQ) {
  if (!foldedQ) return true;
  if (foldText(entry.client).includes(foldedQ)) return true;
  if (foldText(entry.subtitle).includes(foldedQ)) return true;
  if (foldText(entry.note).includes(foldedQ)) return true;
  if ((entry.roles || []).some((r) => foldText(r).includes(foldedQ))) return true;
  if (entry.isAlternative && foldText('hors tournage alternatif').includes(foldedQ)) return true;

  const formattedDate = foldText(formatDateRangeFR(entry.startDate, entry.endDate));
  if (formattedDate.includes(foldedQ)) return true;
  if ((entry.startDate || '').includes(rawQ) || (entry.endDate || '').includes(rawQ)) return true;

  const p1 = parseISODateParts(entry.startDate);
  if (p1) {
    const slashFull = `${String(p1.day).padStart(2, '0')}/${String(p1.month).padStart(2, '0')}/${p1.year}`;
    const slashShort = `${String(p1.day).padStart(2, '0')}/${String(p1.month).padStart(2, '0')}/${String(p1.year).slice(-2)}`;
    const monthLong = foldText(MONTHS_LONG_FR[p1.month - 1] || '');
    if (slashFull.includes(rawQ) || slashShort.includes(rawQ) || monthLong.includes(foldedQ)) {
      return true;
    }
  }
  return false;
}

function getFilteredEntries() {
  const all = activeEntries();
  const rawQ = state.filters.query.trim();
  const foldedQ = foldText(rawQ);

  const filtered = all.filter((e) => {
    if (state.filters.year) {
      const y1 = (e.startDate || '').slice(0, 4);
      const y2 = (e.endDate || e.startDate || '').slice(0, 4);
      if (y1 !== state.filters.year && y2 !== state.filters.year) return false;
    }
    if (state.filters.role) {
      if (!(e.roles || []).includes(state.filters.role)) return false;
    }
    if (state.filters.finalStatus === 'saved') {
      if (!e.hasFinal) return false;
    } else if (state.filters.finalStatus === 'missing') {
      // Les événements hors tournage ne réclament pas de master vidéo par défaut
      if (e.hasFinal || e.isAlternative) return false;
    }
    if (state.filters.btsStatus === 'yes') {
      if (!e.hasBts) return false;
    } else if (state.filters.btsStatus === 'no') {
      if (e.hasBts) return false;
    }
    if (state.filters.entryType === 'shoot') {
      if (e.isAlternative) return false;
    } else if (state.filters.entryType === 'alt') {
      if (!e.isAlternative) return false;
    }
    if (!matchesSearchQuery(e, foldedQ, rawQ)) return false;
    return true;
  });

  filtered.sort((a, b) => {
    const da = a.startDate || '';
    const db = b.startDate || '';
    if (da !== db) {
      return state.filters.sortDesc ? (da > db ? -1 : 1) : (da < db ? -1 : 1);
    }
    const ea = a.endDate || da;
    const eb = b.endDate || db;
    if (ea !== eb) {
      return state.filters.sortDesc ? (ea > eb ? -1 : 1) : (ea < eb ? -1 : 1);
    }
    return String(a.client).localeCompare(String(b.client), 'fr');
  });

  return filtered;
}

function hasAnyActiveFilter() {
  return Boolean(
    state.filters.query.trim() ||
    state.filters.year ||
    state.filters.role ||
    state.filters.finalStatus ||
    state.filters.btsStatus ||
    state.filters.entryType
  );
}

// ==========================================================================
// RENDU DE L'INTERFACE PRINCIPALE
// ==========================================================================

function refreshFilterOptions() {
  const all = activeEntries();

  // Années disponibles
  const yearSel = document.getElementById('filter-year');
  const prevYear = state.filters.year;
  const yearsSet = new Set();
  for (const e of all) {
    if (e.startDate && e.startDate.length >= 4) yearsSet.add(e.startDate.slice(0, 4));
    if (e.endDate && e.endDate.length >= 4) yearsSet.add(e.endDate.slice(0, 4));
  }
  const years = Array.from(yearsSet).sort((a, b) => b.localeCompare(a));
  yearSel.innerHTML = '<option value="">Toutes années</option>' +
    years.map((y) => `<option value="${escapeHTML(y)}">${escapeHTML(y)}</option>`).join('');
  if (years.includes(prevYear)) {
    yearSel.value = prevYear;
  } else {
    state.filters.year = '';
    yearSel.value = '';
  }

  // Rôles disponibles (avec compteur d'occurrences pour le portfolio)
  const roleSel = document.getElementById('filter-role');
  const prevRole = state.filters.role;
  const allRoles = getKnownActiveAndArchivedRoles();
  const archivedSet = getArchivedRolesSet();

  const roleCounts = new Map();
  for (const e of all) {
    for (const r of (e.roles || [])) {
      roleCounts.set(r, (roleCounts.get(r) || 0) + 1);
    }
  }

  const activeRoles = allRoles.filter((r) => !archivedSet.has(r));
  const archivedRoles = allRoles.filter((r) => archivedSet.has(r));

  let roleHTML = '<option value="">Tous rôles</option>';
  roleHTML += activeRoles
    .map((r) => `<option value="${escapeHTML(r)}">${escapeHTML(r)} (${roleCounts.get(r) || 0})</option>`)
    .join('');

  if (archivedRoles.length > 0) {
    roleHTML += '<optgroup label="Archivés">' +
      archivedRoles
        .map((r) => `<option value="${escapeHTML(r)}">${escapeHTML(r)} (${roleCounts.get(r) || 0})</option>`)
        .join('') +
      '</optgroup>';
  }

  roleSel.innerHTML = roleHTML;
  if (allRoles.includes(prevRole)) {
    roleSel.value = prevRole;
  } else {
    state.filters.role = '';
    roleSel.value = '';
  }
}

function updateFilterVisualStates() {
  document.getElementById('filter-year').classList.toggle('active', Boolean(state.filters.year));
  document.getElementById('filter-role').classList.toggle('active', Boolean(state.filters.role));
  document.getElementById('filter-final').classList.toggle('active', Boolean(state.filters.finalStatus));
  document.getElementById('filter-bts').classList.toggle('active', Boolean(state.filters.btsStatus));
  document.getElementById('filter-type').classList.toggle('active', Boolean(state.filters.entryType));

  const sortBtn = document.getElementById('btn-sort-order');
  sortBtn.textContent = state.filters.sortDesc ? 'Récents ↓' : 'Anciens ↑';

  document.getElementById('btn-clear-search').classList.toggle('hidden', !state.filters.query.length);
  document.getElementById('btn-reset-filters').classList.toggle('hidden', !hasAnyActiveFilter());
}

function renderHeaderSummary(filtered, all) {
  const sumEl = document.getElementById('header-summary');
  if (!all.length) {
    sumEl.textContent = '0 tournage';
    return;
  }

  const isFiltered = hasAnyActiveFilter();
  if (isFiltered) {
    const days = filtered.reduce((acc, e) => acc + computeDurationDays(e.startDate, e.endDate), 0);
    const label = filtered.length <= 1 ? 'fiche' : 'fiches';
    sumEl.textContent = `${filtered.length} sur ${all.length} ${label} · ${days} j.`;
    return;
  }

  const realShoots = all.filter((e) => !e.isAlternative);
  const altEvents = all.filter((e) => e.isAlternative);
  const shootDays = realShoots.reduce((acc, e) => acc + computeDurationDays(e.startDate, e.endDate), 0);

  const shootWord = realShoots.length <= 1 ? 'tournage' : 'tournages';
  let text = `${realShoots.length} ${shootWord} · ${shootDays} j.`;
  if (altEvents.length > 0) {
    text += ` (+${altEvents.length} hors tournage)`;
  }
  sumEl.textContent = text;
}

function renderEntriesList() {
  const all = activeEntries();
  const filtered = getFilteredEntries();
  updateFilterVisualStates();
  renderHeaderSummary(filtered, all);

  const container = document.getElementById('entries-container');
  container.innerHTML = '';

  if (all.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <h2>Aucune fiche enregistrée</h2>
      <p>Ajoute ton premier tournage ou importe ton historique JSON / connecte ta synchronisation GitHub dans les réglages.</p>
      <div class="empty-actions">
        <button type="button" class="primary-btn" id="btn-empty-new">+ Nouvelle fiche</button>
        <button type="button" class="secondary-btn" id="btn-empty-settings">Réglages &amp; Import</button>
      </div>
    `;
    container.appendChild(empty);
    empty.querySelector('#btn-empty-new').addEventListener('click', () => openEntryModal(null));
    empty.querySelector('#btn-empty-settings').addEventListener('click', openSettingsModal);
    return;
  }

  if (filtered.length === 0) {
    const noMatch = document.createElement('div');
    noMatch.className = 'empty-state';
    noMatch.innerHTML = `
      <h2>Aucun résultat</h2>
      <p>Aucune fiche ne correspond aux filtres ou à la recherche en cours.</p>
      <div class="empty-actions">
        <button type="button" class="secondary-btn" id="btn-empty-reset">Réinitialiser les filtres</button>
      </div>
    `;
    container.appendChild(noMatch);
    noMatch.querySelector('#btn-empty-reset').addEventListener('click', resetAllFilters);
    return;
  }

  // Regroupement par Mois + Année
  const groups = [];
  let currentKey = null;
  let currentGroup = null;

  for (const entry of filtered) {
    const parts = parseISODateParts(entry.startDate);
    const key = parts ? `${parts.year}-${String(parts.month).padStart(2, '0')}` : 'autre';
    const label = parts
      ? `${MONTHS_LONG_FR[parts.month - 1]} ${parts.year}`
      : 'Sans date';

    if (key !== currentKey) {
      currentKey = key;
      currentGroup = { key, label, items: [] };
      groups.push(currentGroup);
    }
    currentGroup.items.push(entry);
  }

  const pencilSVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
  const camMiniSVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>`;

  for (const grp of groups) {
    const section = document.createElement('section');
    section.className = 'month-group';

    const countWord = grp.items.length <= 1 ? 'entrée' : 'entrées';
    section.innerHTML = `
      <div class="month-header">
        <span class="month-title">${escapeHTML(grp.label)}</span>
        <span class="month-count">${grp.items.length} ${countWord}</span>
      </div>
      <div class="entries-list"></div>
    `;

    const listEl = section.querySelector('.entries-list');

    for (const item of grp.items) {
      const card = document.createElement('article');
      card.className = `entry-card${item.isAlternative ? ' is-alternative' : ''}`;

      const days = computeDurationDays(item.startDate, item.endDate);
      const dateStr = formatDateRangeFR(item.startDate, item.endDate);
      const daysPillHTML = days > 1 ? `<span class="days-pill">${days} j.</span>` : '';
      const altBadgeHTML = item.isAlternative ? `<span class="alt-badge">Hors tournage</span>` : '';

      const rolesHTML = (item.roles && item.roles.length)
        ? `<div class="entry-roles">${item.roles.map((r) => `<span class="role-mini-tag">${escapeHTML(r)}</span>`).join('')}</div>`
        : '';

      const btsPillHTML = item.hasBts
        ? `<span class="status-pill bts-yes" title="Photos BTS prises">${camMiniSVG}<span>BTS</span></span>`
        : `<span class="status-pill bts-no" title="Pas de photos BTS">BTS —</span>`;

      let finalPillHTML = '';
      if (item.hasFinal) {
        finalPillHTML = `<span class="status-pill final-yes" title="Produit final récupéré sur disque"><span class="amber-dot"></span><span>Master</span></span>`;
      } else if (!item.isAlternative) {
        finalPillHTML = `<span class="status-pill final-pending" title="Produit final non récupéré">À récupérer</span>`;
      }

      card.innerHTML = `
        <div class="entry-top-row">
          <div class="entry-date-block">
            <span>${escapeHTML(dateStr)}</span>
            ${daysPillHTML}
          </div>
        </div>

        <div class="entry-main-block">
          <div class="client-line">
            <h3 class="entry-client">${escapeHTML(item.client)}</h3>
            ${altBadgeHTML}
          </div>
          ${item.subtitle ? `<p class="entry-subtitle">${escapeHTML(item.subtitle)}</p>` : ''}
          ${rolesHTML}
          ${item.note ? `<p class="entry-note">${escapeHTML(item.note)}</p>` : ''}
        </div>

        <div class="entry-right-meta">
          <div class="status-indicators">
            ${btsPillHTML}
            ${finalPillHTML}
          </div>
          <button type="button" class="edit-entry-btn" title="Modifier la fiche" aria-label="Modifier la fiche">
            ${pencilSVG}
          </button>
        </div>
      `;

      // Protection anti-fausse manipulation : seul un clic sur le bouton crayon (ou un double-clic ordinateur) ouvre l'édition
      card.querySelector('.edit-entry-btn').addEventListener('click', (ev) => {
        ev.stopPropagation();
        openEntryModal(item);
      });

      card.addEventListener('dblclick', () => {
        openEntryModal(item);
      });

      listEl.appendChild(card);
    }

    container.appendChild(section);
  }
}

// ==========================================================================
// MODALE D'AJOUT / ÉDITION / SUPPRESSION
// ==========================================================================

function setSegmentedValue(containerId, val) {
  const wrap = document.getElementById(containerId);
  wrap.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.val === val);
  });
}

function updateIntervalUI(isInterval) {
  const grid = document.getElementById('date-grid');
  const endWrap = document.getElementById('end-date-wrap');
  const startLabel = document.getElementById('label-start-date');

  grid.classList.toggle('is-interval', isInterval);
  endWrap.classList.toggle('hidden', !isInterval);
  startLabel.textContent = isInterval ? 'Du' : 'Jour';
  updateLiveDaysBadge();
}

function updateLiveDaysBadge() {
  const badge = document.getElementById('interval-days-badge');
  const isInterval = document.getElementById('entry-is-interval').checked;
  if (!isInterval) {
    badge.textContent = '';
    return;
  }
  const s = document.getElementById('entry-start-date').value;
  const e = document.getElementById('entry-end-date').value;
  if (s && e && e >= s) {
    const d = computeDurationDays(s, e);
    badge.textContent = `· ${d} ${d > 1 ? 'jours' : 'jour'}`;
  } else {
    badge.textContent = '';
  }
}

function renderFormRolePills() {
  const wrap = document.getElementById('roles-pills-wrap');
  wrap.innerHTML = '';

  const archivedSet = getArchivedRolesSet();
  const known = getKnownActiveAndArchivedRoles();
  const visibleRoles = Array.from(new Set([...known, ...state.form.selectedRoles]))
    .filter((r) => !archivedSet.has(r) || state.form.selectedRoles.has(r))
    .sort((a, b) => a.localeCompare(b, 'fr'));

  if (visibleRoles.length === 0) {
    wrap.innerHTML = `<span class="field-hint">Aucun rôle créé pour le moment — ajoutes-en un ci-dessous.</span>`;
    return;
  }

  for (const role of visibleRoles) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isSelected = state.form.selectedRoles.has(role);
    btn.className = `role-pill${isSelected ? ' selected' : ''}`;
    btn.textContent = role;
    btn.addEventListener('click', () => {
      if (state.form.selectedRoles.has(role)) {
        state.form.selectedRoles.delete(role);
      } else {
        state.form.selectedRoles.add(role);
      }
      renderFormRolePills();
    });
    wrap.appendChild(btn);
  }
}

function addNewRoleFromInput() {
  const input = document.getElementById('new-role-input');
  const val = input.value.trim();
  if (!val) return;

  if (!state.db.roleMeta || typeof state.db.roleMeta !== 'object') {
    state.db.roleMeta = {};
  }
  const prevTime = state.db.roleMeta[val]?.updatedAt;
  state.db.roleMeta[val] = {
    archived: false,
    deleted: false,
    updatedAt: nextMonotonicISO(prevTime)
  };
  if (!state.db.knownRoles.includes(val)) {
    state.db.knownRoles.push(val);
    state.db.knownRoles.sort((a, b) => a.localeCompare(b, 'fr'));
  }

  state.form.selectedRoles.add(val);
  input.value = '';
  state.db = mergeDatabases(state.db, null);
  saveLocalDatabase();
  refreshFilterOptions();
  renderFormRolePills();
}

function openEntryModal(existingEntry = null) {
  const modal = document.getElementById('modal-entry');
  const titleEl = document.getElementById('modal-entry-title');
  const delBtn = document.getElementById('btn-delete-entry');
  const defDate = todayISO();

  document.getElementById('new-role-input').value = '';

  if (existingEntry) {
    state.form.editingId = existingEntry.id;
    state.form.selectedRoles = new Set(existingEntry.roles || []);
    state.form.hasBts = Boolean(existingEntry.hasBts);
    state.form.hasFinal = Boolean(existingEntry.hasFinal);

    titleEl.textContent = 'Modifier la fiche';
    delBtn.classList.remove('hidden');

    document.getElementById('entry-client').value = existingEntry.client || '';
    document.getElementById('entry-subtitle').value = existingEntry.subtitle || '';

    const sDate = existingEntry.startDate || defDate;
    const eDate = existingEntry.endDate || sDate;
    const isInterval = Boolean(eDate && eDate > sDate);

    document.getElementById('entry-start-date').value = sDate;
    document.getElementById('entry-end-date').value = isInterval ? eDate : sDate;
    document.getElementById('entry-is-interval').checked = isInterval;
    updateIntervalUI(isInterval);

    document.getElementById('entry-is-alternative').checked = Boolean(existingEntry.isAlternative);
    document.getElementById('entry-note').value = existingEntry.note || '';
  } else {
    state.form.editingId = null;
    state.form.selectedRoles = new Set();
    state.form.hasBts = false;
    state.form.hasFinal = false;

    titleEl.textContent = 'Nouvelle fiche';
    delBtn.classList.add('hidden');

    document.getElementById('entry-client').value = '';
    document.getElementById('entry-subtitle').value = '';
    document.getElementById('entry-start-date').value = defDate;
    document.getElementById('entry-end-date').value = defDate;
    document.getElementById('entry-is-interval').checked = false;
    updateIntervalUI(false);

    document.getElementById('entry-is-alternative').checked = false;
    document.getElementById('entry-note').value = '';
  }

  setSegmentedValue('seg-bts', state.form.hasBts ? 'yes' : 'no');
  setSegmentedValue('seg-final', state.form.hasFinal ? 'yes' : 'no');
  renderFormRolePills();

  modal.classList.remove('hidden');
  if (!existingEntry && window.innerWidth >= 720) {
    setTimeout(() => document.getElementById('entry-client').focus(), 40);
  }
}

function closeEntryModal() {
  document.getElementById('modal-entry').classList.add('hidden');
}

function handleSaveEntry(ev) {
  ev.preventDefault();

  // Si l'utilisateur a tapé un nouveau rôle sans cliquer sur "+ Ajouter", on l'ajoute proprement
  const pendingRole = document.getElementById('new-role-input').value.trim();
  if (pendingRole) {
    addNewRoleFromInput();
  }

  const client = document.getElementById('entry-client').value.trim();
  if (!client) {
    document.getElementById('entry-client').focus();
    return;
  }

  const startDate = document.getElementById('entry-start-date').value;
  if (!startDate) {
    document.getElementById('entry-start-date').focus();
    return;
  }

  const isInterval = document.getElementById('entry-is-interval').checked;
  let endDate = isInterval ? (document.getElementById('entry-end-date').value || startDate) : startDate;
  if (endDate < startDate) {
    endDate = startDate;
  }

  const idx = state.form.editingId
    ? state.db.entries.findIndex((x) => x.id === state.form.editingId)
    : -1;
  const prevEntry = idx >= 0 ? state.db.entries[idx] : null;
  const nextRev = prevEntry ? Number(prevEntry.rev || 1) + 1 : 1;

  const rolesArr = Array.from(state.form.selectedRoles).sort((a, b) => a.localeCompare(b, 'fr'));

  const record = normalizeRecord({
    id: prevEntry ? prevEntry.id : generateUUID(),
    rev: nextRev,
    client,
    subtitle: document.getElementById('entry-subtitle').value.trim(),
    startDate,
    endDate,
    isAlternative: document.getElementById('entry-is-alternative').checked,
    roles: rolesArr,
    hasBts: state.form.hasBts,
    hasFinal: state.form.hasFinal,
    note: document.getElementById('entry-note').value.trim(),
    updatedAt: nextMonotonicISO(prevEntry?.updatedAt),
    isDeleted: false
  });

  if (idx >= 0) {
    state.db.entries[idx] = record;
  } else {
    state.db.entries.push(record);
  }

  state.db = mergeDatabases(state.db, null);
  saveLocalDatabase();
  refreshFilterOptions();
  closeEntryModal();
  renderEntriesList();
  showToast(prevEntry ? 'Fiche mise à jour' : 'Fiche ajoutée');

  if (isGitHubConfigured()) {
    triggerSync(false);
  }
}

function handleDeleteCurrentEntry() {
  if (!state.form.editingId) return;
  const idx = state.db.entries.findIndex((x) => x.id === state.form.editingId);
  if (idx < 0) return;

  const target = state.db.entries[idx];
  if (!confirm(`Supprimer la fiche « ${target.client} » ?`)) return;

  const nextRev = Number(target.rev || 1) + 1;
  const deletedAt = nextMonotonicISO(target.updatedAt);

  state.db.entries[idx] = {
    ...target,
    rev: nextRev,
    updatedAt: deletedAt,
    isDeleted: true
  };
  if (!state.db.deletedIds || typeof state.db.deletedIds !== 'object') {
    state.db.deletedIds = {};
  }
  state.db.deletedIds[target.id] = { rev: nextRev, deletedAt };

  state.db = mergeDatabases(state.db, null);
  saveLocalDatabase();
  refreshFilterOptions();
  closeEntryModal();
  renderEntriesList();
  showToast('Fiche supprimée');

  if (isGitHubConfigured()) {
    triggerSync(false);
  }
}

// ==========================================================================
// RÉGLAGES, SYNCHRONISATION GITHUB, RÔLES & STATISTIQUES CACHÉES
// ==========================================================================

function openSettingsModal() {
  refreshSettingsSyncView();
  renderSettingsRoles();
  renderSettingsStats();
  document.getElementById('sync-status-msg').textContent = '';
  document.getElementById('import-status-msg').textContent = '';
  document.getElementById('modal-settings').classList.remove('hidden');
}

function closeSettingsModal() {
  document.getElementById('modal-settings').classList.add('hidden');
}

function updateSyncDots(mode) {
  const headerDot = document.getElementById('header-sync-dot');
  const settingsDot = document.getElementById('settings-sync-dot');
  const configured = isGitHubConfigured();

  headerDot.className = 'sync-indicator-dot';
  settingsDot.className = 'settings-sync-dot';

  if (!configured) return;

  headerDot.classList.add('visible');
  if (mode === 'syncing') {
    headerDot.classList.add('syncing');
    settingsDot.classList.add('syncing');
  } else if (mode === 'ok') {
    headerDot.classList.add('ok');
    settingsDot.classList.add('ok');
  } else if (mode === 'err') {
    headerDot.classList.add('err');
    settingsDot.classList.add('err');
  }
}

function refreshSettingsSyncView() {
  const configured = isGitHubConfigured();
  document.getElementById('gh-setup-state').classList.toggle('hidden', configured);
  document.getElementById('gh-connected-state').classList.toggle('hidden', !configured);
  if (configured) {
    updateSyncDots('ok');
  } else {
    updateSyncDots('idle');
  }
}

async function triggerSync(showFeedback = false) {
  if (!isGitHubConfigured()) return;
  if (state.isSyncing) {
    state.syncQueued = true;
    return;
  }

  state.isSyncing = true;
  updateSyncDots('syncing');

  const msgEl = document.getElementById('sync-status-msg');
  const subEl = document.getElementById('settings-sync-subtitle');
  if (showFeedback) {
    msgEl.className = 'status-msg';
    msgEl.textContent = 'Synchronisation en cours…';
  }

  try {
    const merged = await syncWithGitHub(state.db);
    state.db = merged;
    saveLocalDatabase();
    refreshFilterOptions();
    renderEntriesList();
    renderSettingsRoles();
    renderSettingsStats();
    refreshSettingsSyncView();
    updateSyncDots('ok');

    const count = activeEntries().length;
    const nowStr = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    subEl.textContent = `Dernière synchro à ${nowStr} (${count} ${count <= 1 ? 'fiche' : 'fiches'})`;

    if (showFeedback) {
      msgEl.className = 'status-msg ok';
      msgEl.textContent = `Synchronisé (${count} ${count <= 1 ? 'fiche' : 'fiches'}).`;
    }
  } catch (err) {
    updateSyncDots('err');
    if (showFeedback) {
      msgEl.className = 'status-msg err';
      msgEl.textContent = err.message || 'Erreur de synchronisation GitHub.';
    }
  } finally {
    state.isSyncing = false;
    if (state.syncQueued) {
      state.syncQueued = false;
      triggerSync(false);
    }
  }
}

function renderSettingsRoles() {
  const wrap = document.getElementById('settings-roles-list');
  wrap.innerHTML = '';

  const roles = getKnownActiveAndArchivedRoles();
  if (!roles.length) {
    wrap.innerHTML = `<span class="field-hint">Aucun rôle créé pour le moment.</span>`;
    return;
  }

  const archivedSet = getArchivedRolesSet();

  for (const role of roles) {
    const isArch = archivedSet.has(role);
    const usage = countRoleUsage(role);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `role-pill${isArch ? ' archived' : ''}`;
    btn.title = isArch
      ? 'Cliquer pour réafficher lors des prochaines saisies'
      : 'Cliquer pour archiver';

    const labelSpan = document.createElement('span');
    labelSpan.textContent = `${role} (${usage})`;
    btn.appendChild(labelSpan);

    if (usage === 0) {
      const delSpan = document.createElement('span');
      delSpan.className = 'role-delete-x';
      delSpan.textContent = '✕';
      delSpan.title = 'Supprimer ce rôle inutilisé';
      delSpan.addEventListener('click', (ev) => {
        ev.stopPropagation();
        deleteUnusedRole(role);
      });
      btn.appendChild(delSpan);
    }

    btn.addEventListener('click', () => {
      setRoleArchived(role, !isArch);
    });

    wrap.appendChild(btn);
  }
}

function renderSettingsStats() {
  const container = document.getElementById('stats-content');
  if (!container) return;

  const all = activeEntries();
  const realShoots = all.filter((e) => !e.isAlternative);
  const altEvents = all.filter((e) => e.isAlternative);

  const totalShoots = realShoots.length;
  const savedOnShoots = realShoots.filter((e) => e.hasFinal).length;
  const btsOnShoots = realShoots.filter((e) => e.hasBts).length;
  const shootDays = realShoots.reduce((acc, e) => acc + computeDurationDays(e.startDate, e.endDate), 0);
  const altDays = altEvents.reduce((acc, e) => acc + computeDurationDays(e.startDate, e.endDate), 0);

  const pctFinal = totalShoots > 0 ? Math.round((savedOnShoots / totalShoots) * 100) : 0;

  // Comptage des rôles (combien de fois + combien de jours)
  const roleStatsMap = new Map();
  for (const e of all) {
    const d = computeDurationDays(e.startDate, e.endDate);
    for (const r of (e.roles || [])) {
      const prev = roleStatsMap.get(r) || { count: 0, days: 0 };
      roleStatsMap.set(r, { count: prev.count + 1, days: prev.days + d });
    }
  }

  const sortedRoles = Array.from(roleStatsMap.entries())
    .sort((a, b) => (b[1].count - a[1].count) || (b[1].days - a[1].days) || a[0].localeCompare(b[0], 'fr'));

  const totalRoleAssignments = sortedRoles.reduce((acc, [, info]) => acc + info.count, 0);
  const maxRoleCount = sortedRoles.length ? sortedRoles[0][1].count : 1;

  // Palette sobre : ambre pour le rôle n°1, puis déclinaison neutre monochrome
  const palette = [
    'var(--amber)',
    'var(--text)',
    'var(--text-secondary)',
    'var(--text-tertiary)',
    'rgba(128, 128, 124, 0.45)'
  ];

  let rolesHTML = '';
  if (sortedRoles.length === 0) {
    rolesHTML = `<p class="field-hint">Aucun rôle attribué sur tes fiches pour l'instant.</p>`;
  } else {
    const friezeSegments = sortedRoles.map(([name, info], idx) => {
      const widthPct = ((info.count / totalRoleAssignments) * 100).toFixed(2);
      const color = palette[Math.min(idx, palette.length - 1)];
      return `<div class="frieze-seg" style="width:${widthPct}%;background:${color}" title="${escapeHTML(name)} : ${info.count}×"></div>`;
    }).join('');

    const rowsHTML = sortedRoles.map(([name, info], idx) => {
      const barPct = Math.max(6, Math.round((info.count / maxRoleCount) * 100));
      const color = palette[Math.min(idx, palette.length - 1)];
      return `
        <div class="role-stat-row">
          <div class="role-stat-name" title="${escapeHTML(name)}">
            <span class="role-swatch" style="background:${color}"></span>
            <span>${escapeHTML(name)}</span>
          </div>
          <div class="role-bar-track">
            <div class="role-bar-fill" style="width:${barPct}%;background:${color}"></div>
          </div>
          <div class="role-stat-count">${info.count}× · ${info.days} j.</div>
        </div>
      `;
    }).join('');

    rolesHTML = `
      <div class="roles-frieze-bar">${friezeSegments}</div>
      <div class="roles-breakdown-list">${rowsHTML}</div>
    `;
  }

  container.innerHTML = `
    <div class="stat-block">
      <div class="stat-line-top">
        <span>Produits finaux récupérés</span>
        <strong>${savedOnShoots} / ${totalShoots} (${pctFinal}%)</strong>
      </div>
      <div class="progress-track">
        <div class="progress-fill" style="width:${pctFinal}%"></div>
      </div>
      <div class="stat-mini-grid">
        <span>Photos BTS : <strong>${btsOnShoots}/${totalShoots}</strong></span>
        <span>Tournages : <strong>${totalShoots} (${shootDays} j.)</strong></span>
        ${altEvents.length ? `<span>Hors tournage : <strong>${altEvents.length} (${altDays} j.)</strong></span>` : ''}
      </div>
    </div>

    <div class="stat-block">
      <div class="stat-line-top">
        <span>Fréquence par rôle</span>
        <span class="field-hint">${totalRoleAssignments} attribution${totalRoleAssignments > 1 ? 's' : ''}</span>
      </div>
      ${rolesHTML}
    </div>
  `;
}

// ==========================================================================
// IMPORT / EXPORT JSON & CSV
// ==========================================================================

function entrySignature(e) {
  return [
    foldText(e.client),
    foldText(e.subtitle),
    String(e.startDate || '').slice(0, 10),
    String(e.endDate || e.startDate || '').slice(0, 10)
  ].join('|');
}

async function handleImportJSONFile(file) {
  const statusEl = document.getElementById('import-status-msg');
  statusEl.className = 'status-msg';
  statusEl.textContent = 'Lecture du fichier…';

  try {
    const text = await file.text();
    const parsed = JSON.parse(text);

    const incomingList = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.entries)
        ? parsed.entries
        : Array.isArray(parsed?.shoots)
          ? parsed.shoots
          : null;

    if (!incomingList) {
      throw new Error('Format JSON non reconnu.');
    }

    const existingActiveBySig = new Map();
    const existingById = new Map();
    for (const cur of state.db.entries) {
      existingById.set(cur.id, cur);
      if (!cur.isDeleted) {
        existingActiveBySig.set(entrySignature(cur), cur);
      }
    }

    let added = 0;
    let updated = 0;
    let skipped = 0;

    const preparedEntries = [];
    for (const raw of incomingList) {
      if (!raw || !raw.client || !raw.startDate) continue;
      const candidate = normalizeRecord({
        ...raw,
        id: raw.id || generateUUID(),
        rev: Number(raw.rev || 1),
        updatedAt: raw.updatedAt || new Date().toISOString()
      });

      if (existingById.has(candidate.id)) {
        const cur = existingById.get(candidate.id);
        const curTime = Date.parse(cur.updatedAt || 0) || 0;
        const candTime = Date.parse(candidate.updatedAt || 0) || 0;
        if (candidate.rev > cur.rev || (candidate.rev === cur.rev && candTime > curTime)) {
          preparedEntries.push(candidate);
          updated += 1;
        } else {
          skipped += 1;
        }
      } else {
        const sig = entrySignature(candidate);
        if (!candidate.isDeleted && existingActiveBySig.has(sig)) {
          skipped += 1;
        } else {
          preparedEntries.push(candidate);
          if (!candidate.isDeleted) {
            existingActiveBySig.set(sig, candidate);
            added += 1;
          }
        }
      }
    }

    const incomingDB = {
      schemaVersion: 1,
      knownRoles: Array.isArray(parsed?.knownRoles) ? parsed.knownRoles : [],
      archivedRoles: Array.isArray(parsed?.archivedRoles) ? parsed.archivedRoles : [],
      roleMeta: (parsed?.roleMeta && typeof parsed.roleMeta === 'object') ? parsed.roleMeta : {},
      deletedIds: (parsed?.deletedIds && typeof parsed.deletedIds === 'object') ? parsed.deletedIds : {},
      entries: preparedEntries
    };

    state.db = mergeDatabases(state.db, incomingDB);
    saveLocalDatabase();
    refreshFilterOptions();
    renderEntriesList();
    renderSettingsRoles();
    renderSettingsStats();

    statusEl.className = 'status-msg ok';
    statusEl.textContent = `Import terminé : ${added} ajoutée${added > 1 ? 's' : ''}, ${updated} mise${updated > 1 ? 's' : ''} à jour (${skipped} ignorée${skipped > 1 ? 's' : ''}).`;

    if (isGitHubConfigured()) {
      await triggerSync(false);
    }
  } catch (err) {
    statusEl.className = 'status-msg err';
    statusEl.textContent = `Erreur d'import : ${err.message}`;
  }
}

function handleExportJSON() {
  const payload = JSON.stringify(state.db, null, 2);
  const blob = new Blob([payload], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `shoot-${todayISO()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function csvCell(val) {
  const s = String(val ?? '');
  if (/[",;\n\r]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function handleExportCSV() {
  const rows = [
    ['Date debut', 'Date fin', 'Jours', 'Client', 'Sous-titre', 'Type', 'Roles', 'Photos BTS', 'Master recupere', 'Note']
  ];

  const sorted = [...activeEntries()].sort((a, b) => (a.startDate || '').localeCompare(b.startDate || ''));
  for (const e of sorted) {
    rows.push([
      e.startDate,
      e.endDate || e.startDate,
      String(computeDurationDays(e.startDate, e.endDate)),
      e.client,
      e.subtitle || '',
      e.isAlternative ? 'Hors tournage' : 'Tournage',
      (e.roles || []).join(', '),
      e.hasBts ? 'Oui' : 'Non',
      e.hasFinal ? 'Oui' : 'Non',
      e.note || ''
    ]);
  }

  const csvContent = '\uFEFF' + rows.map((r) => r.map(csvCell).join(';')).join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `shoot-${todayISO()}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ==========================================================================
// UTILS UI & ÉVÉNEMENTS
// ==========================================================================

function showToast(message) {
  const el = document.getElementById('toast-banner');
  el.textContent = message;
  el.classList.remove('hidden');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 2200);
}

function resetAllFilters() {
  state.filters.query = '';
  state.filters.year = '';
  state.filters.role = '';
  state.filters.finalStatus = '';
  state.filters.btsStatus = '';
  state.filters.entryType = '';

  document.getElementById('search-input').value = '';
  document.getElementById('filter-year').value = '';
  document.getElementById('filter-role').value = '';
  document.getElementById('filter-final').value = '';
  document.getElementById('filter-bts').value = '';
  document.getElementById('filter-type').value = '';

  renderEntriesList();
}

function bindEvents() {
  // Boutons + Nouvelle fiche
  document.getElementById('btn-header-add').addEventListener('click', () => openEntryModal(null));
  document.getElementById('btn-fab-add').addEventListener('click', () => openEntryModal(null));

  // Recherche & Filtres
  document.getElementById('search-input').addEventListener('input', (e) => {
    state.filters.query = e.target.value;
    renderEntriesList();
  });

  document.getElementById('btn-clear-search').addEventListener('click', () => {
    state.filters.query = '';
    const inp = document.getElementById('search-input');
    inp.value = '';
    inp.focus();
    renderEntriesList();
  });

  document.getElementById('filter-year').addEventListener('change', (e) => {
    state.filters.year = e.target.value;
    renderEntriesList();
  });

  document.getElementById('filter-role').addEventListener('change', (e) => {
    state.filters.role = e.target.value;
    renderEntriesList();
  });

  document.getElementById('filter-final').addEventListener('change', (e) => {
    state.filters.finalStatus = e.target.value;
    renderEntriesList();
  });

  document.getElementById('filter-bts').addEventListener('change', (e) => {
    state.filters.btsStatus = e.target.value;
    renderEntriesList();
  });

  document.getElementById('filter-type').addEventListener('change', (e) => {
    state.filters.entryType = e.target.value;
    renderEntriesList();
  });

  document.getElementById('btn-sort-order').addEventListener('click', () => {
    state.filters.sortDesc = !state.filters.sortDesc;
    renderEntriesList();
  });

  document.getElementById('btn-reset-filters').addEventListener('click', resetAllFilters);

  // Modale Fiche
  document.getElementById('btn-close-entry-modal').addEventListener('click', closeEntryModal);
  document.getElementById('btn-cancel-entry').addEventListener('click', closeEntryModal);
  document.getElementById('form-entry').addEventListener('submit', handleSaveEntry);
  document.getElementById('btn-delete-entry').addEventListener('click', handleDeleteCurrentEntry);

  document.getElementById('entry-is-interval').addEventListener('change', (e) => {
    const checked = e.target.checked;
    const s = document.getElementById('entry-start-date').value;
    const endInput = document.getElementById('entry-end-date');
    if (checked && (!endInput.value || endInput.value < s)) {
      endInput.value = s;
    }
    updateIntervalUI(checked);
  });

  document.getElementById('entry-start-date').addEventListener('change', (e) => {
    const s = e.target.value;
    const endInput = document.getElementById('entry-end-date');
    if (endInput.value < s) {
      endInput.value = s;
    }
    updateLiveDaysBadge();
  });

  document.getElementById('entry-end-date').addEventListener('change', updateLiveDaysBadge);

  document.getElementById('btn-add-role').addEventListener('click', addNewRoleFromInput);
  document.getElementById('new-role-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addNewRoleFromInput();
    }
  });

  document.getElementById('seg-bts').querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.form.hasBts = btn.dataset.val === 'yes';
      setSegmentedValue('seg-bts', btn.dataset.val);
    });
  });

  document.getElementById('seg-final').querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.form.hasFinal = btn.dataset.val === 'yes';
      setSegmentedValue('seg-final', btn.dataset.val);
    });
  });

  // Fermeture au clic sur l'arrière-plan ou touche Échap
  document.getElementById('modal-entry').addEventListener('click', (e) => {
    if (e.target.id === 'modal-entry') closeEntryModal();
  });
  document.getElementById('modal-settings').addEventListener('click', (e) => {
    if (e.target.id === 'modal-settings') closeSettingsModal();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!document.getElementById('modal-entry').classList.contains('hidden')) closeEntryModal();
      else if (!document.getElementById('modal-settings').classList.contains('hidden')) closeSettingsModal();
    }
  });

  // Modale Réglages & GitHub Sync
  document.getElementById('btn-open-settings').addEventListener('click', openSettingsModal);
  document.getElementById('btn-close-settings-modal').addEventListener('click', closeSettingsModal);

  document.getElementById('btn-save-sync').addEventListener('click', () => {
    const token = document.getElementById('gh-token').value.trim();
    const msgEl = document.getElementById('sync-status-msg');
    if (!token) {
      msgEl.className = 'status-msg err';
      msgEl.textContent = 'Entre un Token GitHub (avec la permission gist).';
      return;
    }
    saveGitHubConfig({ token, gistId: '' });
    document.getElementById('gh-token').value = '';
    refreshSettingsSyncView();
    triggerSync(true);
  });

  document.getElementById('btn-sync-now').addEventListener('click', () => {
    triggerSync(true);
  });

  document.getElementById('btn-clear-token').addEventListener('click', () => {
    clearGitHubConfig();
    document.getElementById('settings-sync-subtitle').textContent = '';
    document.getElementById('sync-status-msg').textContent = '';
    refreshSettingsSyncView();
  });

  // Import / Export
  document.getElementById('input-import-json').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) {
      handleImportJSONFile(file);
    }
    e.target.value = '';
  });

  document.getElementById('btn-export-json').addEventListener('click', handleExportJSON);
  document.getElementById('btn-export-csv').addEventListener('click', handleExportCSV);

  // Synchronisation automatique multi-appareils en arrière-plan
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isGitHubConfigured()) {
      triggerSync(false);
    }
  });

  window.addEventListener('focus', () => {
    if (isGitHubConfigured()) triggerSync(false);
  });

  window.addEventListener('online', () => {
    if (isGitHubConfigured()) triggerSync(false);
  });

  setInterval(() => {
    if (document.visibilityState === 'visible' && isGitHubConfigured()) {
      const activeTag = document.activeElement?.tagName;
      if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA') {
        triggerSync(false);
      }
    }
  }, 30000);
}

function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js?v=1').catch(() => {});
  }
  refreshFilterOptions();
  renderEntriesList();
  refreshSettingsSyncView();
  bindEvents();

  if (isGitHubConfigured()) {
    triggerSync(false);
  }
}

init();
