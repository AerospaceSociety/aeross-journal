// admin.js — AEROSS Journal Admin Desk
// Client-side Firebase admin console for Firestore collections (papers, users, settings, audit_logs).

import { db } from './firebase-config.js';
import {
  collection, doc, getDoc, getDocs, addDoc, setDoc, deleteField,
  query, orderBy, limit, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';
import { watchAuth, login, logout, resetPassword } from './auth.js';
import { getUserProfile, getAllUsers, updateUserProfile, deleteUserProfile } from './users.js';
import {
  getAllPapers, createPaperRecord, updatePaper, deletePaper,
  approvePaper as apiApprovePaper
} from './papers.js';
import { sendApprovalEmail, sendRejectionEmail, sendRegistrationEmail } from './email.js';

const PROJECT_ID = 'aeross-journal';
const DEFAULT_FEATURED_ID = 'wlh8zxp8eg7tfz3';

// Matches firebase_guide/firestore.rules verbatim (inlined so Copy Rules works when firebase_guide/ is ignored on deploy)
const FIRESTORE_RULES_SNIPPET = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    function isSignedIn() {
      return request.auth != null;
    }

    function currentUserData() {
      return get(/databases/$(database)/documents/users/$(request.auth.uid)).data;
    }

    // Level 2: Super Admin — full root access across all papers, users, roles, settings, and audit logs.
    // Supports both \`super_admin: true\` and \`admin: true\` for backwards compatibility.
    function isSuperAdmin() {
      return isSignedIn() && (
        currentUserData().get('super_admin', false) == true
        || currentUserData().get('admin', false) == true
      );
    }

    // Level 1: Editor — subject editor (scoped to \`editor_fields\`), chief editor (\`chief_editor: true\`
    // or \`"all"\` in \`editor_fields\`), or super admin.
    function isEditor() {
      return isSuperAdmin() || (
        isSignedIn() && (
          currentUserData().get('editor', false) == true
          || currentUserData().get('chief_editor', false) == true
          || currentUserData().get('across', false) == true
          || currentUserData().get('aeross', false) == true
        )
      );
    }

    function isChiefEditor() {
      return isSuperAdmin() || (
        isEditor() && (
          currentUserData().get('chief_editor', false) == true
          || (
            currentUserData().get('editor_fields', []) is list
            && 'all' in currentUserData().get('editor_fields', [])
          )
        )
      );
    }

    function canManagePaperField(fieldValue) {
      return isChiefEditor() || (
        isEditor()
        && fieldValue is string
        && currentUserData().get('editor_fields', []) is list
        && fieldValue in currentUserData().get('editor_fields', [])
      );
    }

    match /users/{userId} {
      allow read: if true;

      // Prevent self-granting any privileged flag or subject scope on signup
      allow create: if isSignedIn() && request.auth.uid == userId
        && request.resource.data.get('editor', false) == false
        && request.resource.data.get('chief_editor', false) == false
        && request.resource.data.get('across', false) == false
        && request.resource.data.get('aeross', false) == false
        && request.resource.data.get('admin', false) == false
        && request.resource.data.get('super_admin', false) == false
        && request.resource.data.get('verified', false) == false
        && (
          !( 'editor_fields' in request.resource.data )
          || (request.resource.data.editor_fields is list && request.resource.data.editor_fields.size() == 0)
        );

      // Owners can edit their own profile without modifying roles or editor_fields;
      // only Super Admins can edit other users or assign roles/subject scopes.
      allow update: if (
        isSignedIn() && request.auth.uid == userId
        && request.resource.data.get('editor', false) == resource.data.get('editor', false)
        && request.resource.data.get('chief_editor', false) == resource.data.get('chief_editor', false)
        && request.resource.data.get('across', false) == resource.data.get('across', false)
        && request.resource.data.get('aeross', false) == resource.data.get('aeross', false)
        && request.resource.data.get('admin', false) == resource.data.get('admin', false)
        && request.resource.data.get('super_admin', false) == resource.data.get('super_admin', false)
        && request.resource.data.get('verified', false) == resource.data.get('verified', false)
        && request.resource.data.get('editor_fields', []) == resource.data.get('editor_fields', [])
      ) || isSuperAdmin();

      // Only Super Admins can delete Firestore user profiles (never their own active document)
      allow delete: if isSuperAdmin() && request.auth.uid != userId;
    }

    match /papers/{paperId} {
      // Public: accepted papers. Authors: their own papers.
      // Chief Editors & Super Admins: all papers. Subject Editors: only assigned \`editor_fields\`.
      allow read: if resource.data.accepted == true
        || (isSignedIn() && request.auth.uid in resource.data.authorIds)
        || canManagePaperField(resource.data.get('field', ''));

      // Authors submit pending papers; Super Admins may add pre-approved records manually
      allow create: if (
        isSignedIn()
        && request.resource.data.authorIds is list
        && request.auth.uid in request.resource.data.authorIds
        && request.resource.data.authorIds.size() <= 25
        && request.resource.data.accepted == false
        && request.resource.data.title is string
        && request.resource.data.title.size() > 0
        && request.resource.data.title.size() <= 300
        && request.resource.data.get('abstract', '') is string
        && request.resource.data.get('abstract', '').size() <= 12000
        && request.resource.data.get('field', '') is string
        && request.resource.data.get('field', '').size() <= 120
      ) || isSuperAdmin();

      // Super Admins: any paper. Chief Editors: any paper.
      // Subject Editors: papers within their assigned subjects (and cannot move a paper outside their scope).
      allow update: if isSuperAdmin() || (
        canManagePaperField(resource.data.get('field', ''))
        && canManagePaperField(request.resource.data.get('field', ''))
      );

      allow delete: if isSuperAdmin() || canManagePaperField(resource.data.get('field', ''));
    }

    match /settings/{docId} {
      // Public read lets index.html load the featured Article of the Week
      allow read: if true;
      allow write: if isSuperAdmin();
    }

    match /audit_logs/{logId} {
      // Super Admins view full audit history; editors append records of their moderation actions
      allow read: if isSuperAdmin();
      allow create: if isEditor();
      allow update, delete: if false;
    }
  }
}`;

const VIEW_META = {
  overview: { title: 'Overview', subtitle: `Editorial status for ${PROJECT_ID}` },
  papers: { title: 'Papers', subtitle: 'Review submissions, edit metadata, and publish articles' },
  users: { title: 'Users', subtitle: 'Manage author profiles, verification, and editorial roles' },
  settings: { title: 'Settings', subtitle: 'Homepage feature, diagnostics, exports, and Firestore rules' },
  activity: { title: 'Activity log', subtitle: 'Record of administrative changes across the journal' }
};

let bridgeConfigured = false;
try {
  const cfg = await import('./config.js');
  bridgeConfigured = Boolean(cfg.APPS_SCRIPT_URL);
} catch {
  bridgeConfigured = false;
}

const state = {
  user: null,
  profile: null,
  papers: [],
  users: [],
  logs: [],
  sessionLogs: [],
  logsRuleBlocked: false,
  settings: {},
  rulesWarning: '',
  view: 'overview',
  paperFilter: 'all',
  paperSearch: '',
  paperField: '',
  paperSort: 'newest',
  selectedPaperIds: new Set(),
  userFilter: 'all',
  userSearch: '',
  userSort: 'newest',
  logFilter: 'all',
  editingPaperId: null,
  editingPaperAuthors: [],
  editingUserId: null,
  editingUserEditorFields: [],
  lastSynced: null,
  diagnostics: null
};

// ==================== DOM & UTILITIES ====================

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeUrl(url) {
  if (!url) return '';
  const trimmed = String(url).trim();
  if (trimmed.startsWith('/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {
    return '';
  }
  return '';
}

function toMillis(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatDate(ts, withTime = false) {
  const ms = toMillis(ts);
  if (!ms) return '—';
  const d = new Date(ms);
  if (withTime) {
    return d.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  }
  return d.toLocaleDateString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric'
  });
}

function isSuperAdminProfile(profile) {
  if (!profile) return false;
  return profile.super_admin === true || profile.admin === true;
}

function isEditorProfile(profile) {
  if (!profile) return false;
  return isSuperAdminProfile(profile)
    || profile.editor === true
    || profile.chief_editor === true
    || profile.across === true
    || profile.aeross === true;
}

function isChiefEditorProfile(profile) {
  if (!profile) return false;
  if (isSuperAdminProfile(profile)) return true;
  if (!isEditorProfile(profile)) return false;
  if (profile.chief_editor === true) return true;
  return Array.isArray(profile.editor_fields)
    && profile.editor_fields.some(f => String(f || '').trim().toLowerCase() === 'all');
}

function getNormalizedAuthors(paper) {
  if (!paper) return [];
  if (Array.isArray(paper.authorNames) && paper.authorNames.length > 0) {
    return paper.authorNames.map((name, i) => ({
      name: String(name || 'Unknown'),
      id: Array.isArray(paper.authorIds) ? String(paper.authorIds[i] || '') : ''
    }));
  }
  if (Array.isArray(paper.authorIds) && paper.authorIds.length > 0) {
    return paper.authorIds.map(id => {
      const u = getUserById(id);
      return { name: u?.name || id, id: String(id) };
    });
  }
  if (paper.authorName || paper.authorId) {
    return [{ name: String(paper.authorName || paper.authorId), id: String(paper.authorId || '') }];
  }
  return [];
}

function getUserById(uid) {
  if (!uid) return null;
  return state.users.find(u => u.id === uid) || null;
}

function getPrimaryAuthorContact(paper) {
  const authors = getNormalizedAuthors(paper);
  const first = authors[0];
  if (!first) return null;
  const user = first.id ? getUserById(first.id) : null;
  if (user && user.email) {
    return { email: user.email, name: user.name || first.name || 'Author' };
  }
  return null;
}

function getEffectiveFeaturedPaper() {
  const published = state.papers.filter(p => p.accepted === true);
  if (state.settings?.featuredPaperId) {
    const picked = published.find(p => p.id === state.settings.featuredPaperId);
    if (picked) return { paper: picked, source: 'settings' };
  }
  const legacy = published.find(p => p.id === DEFAULT_FEATURED_ID);
  if (legacy) return { paper: legacy, source: 'default-id' };
  if (published.length > 0) return { paper: published[0], source: 'latest' };
  return { paper: null, source: 'none' };
}

function csvCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  return `"${str.replaceAll('"', '""')}"`;
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label} copied to clipboard.`, 'ok');
  } catch {
    showToast('Clipboard copy failed. Please copy manually.', 'danger');
  }
}

function showToast(message, variant = 'default') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast${variant === 'ok' ? ' toast--ok' : variant === 'danger' ? ' toast--danger' : ''}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

function setRulesWarning(msg) {
  state.rulesWarning = msg || '';
  const banner = $('rulesBanner');
  if (state.rulesWarning) {
    $('rulesBannerText').textContent = state.rulesWarning;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

function showError(msg) {
  $('errorBannerText').textContent = msg;
  $('errorBanner').hidden = false;
}

function hideError() {
  $('errorBanner').hidden = true;
}

function isPermissionError(err) {
  return err?.code === 'permission-denied'
    || String(err?.message || '').toLowerCase().includes('insufficient permissions');
}

function countPapersForUser(uid) {
  return state.papers.filter(p => {
    if (Array.isArray(p.authorIds) && p.authorIds.includes(uid)) return true;
    return p.authorId === uid;
  }).length;
}

// ==================== AUDIT LOGGING ====================

async function logAdminAction(category, action, targetId, targetLabel, details = '') {
  const entry = {
    category,
    action,
    targetId: targetId || '',
    targetLabel: targetLabel || '',
    details: details || '',
    actorUid: state.user?.uid || '',
    actorName: state.profile?.name || state.user?.email || 'Admin',
    createdAtClient: new Date().toISOString()
  };

  state.sessionLogs.unshift({ id: `session-${Date.now()}`, ...entry });

  try {
    await addDoc(collection(db, 'audit_logs'), {
      ...entry,
      createdAt: serverTimestamp()
    });
    state.logs.unshift({ id: `local-${Date.now()}`, ...entry });
  } catch (err) {
    if (isPermissionError(err)) {
      state.logsRuleBlocked = true;
    } else {
      console.warn('[admin] Could not write audit log:', err);
    }
  }
}

async function fetchAuditLogs() {
  try {
    const q = query(collection(db, 'audit_logs'), orderBy('createdAt', 'desc'), limit(100));
    const snap = await getDocs(q);
    state.logs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    state.logsRuleBlocked = false;
  } catch (err) {
    if (isPermissionError(err)) {
      state.logsRuleBlocked = true;
    } else {
      console.warn('[admin] Failed to fetch audit logs:', err);
    }
    state.logs = [];
  }
}

// ==================== AUTH GATE ====================

function showGate(gateId) {
  for (const id of ['authLoading', 'authLogin', 'authDenied', 'appShell']) {
    $(id).hidden = id !== gateId;
  }
}

async function evaluateUser(user) {
  state.user = user;
  if (!user) {
    state.profile = null;
    showGate('authLogin');
    return;
  }

  showGate('authLoading');
  try {
    const profile = await getUserProfile(user.uid);
    state.profile = profile;

    if (!isSuperAdminProfile(profile)) {
      const isEd = isEditorProfile(profile);
      $('deniedEmail').textContent = user.email || 'Unknown user';
      $('deniedUid').textContent = user.uid;
      $('deniedTitle').textContent = isEd ? 'Editors use the Editor Desk' : 'Super Admin access required';
      $('deniedMessage').innerHTML = isEd
        ? `You are signed in as <strong>${esc(user.email || 'Editor')}</strong> (Level 1 Editor). This root dashboard is restricted to Super Admins. Open the Editor Desk to manage pending approvals and papers in your assigned subjects.`
        : `You are signed in as <strong>${esc(user.email || 'Unknown user')}</strong>, which does not currently have <code>super_admin</code> or <code>admin</code> set to <code>true</code> in Firestore.`;
      $('openEditorDeskBtn').hidden = !isEd;
      showGate('authDenied');
      return;
    }

    $('adminAccountName').textContent = profile.name || user.email || 'Super Admin';
    $('adminAccountRole').textContent = profile.super_admin ? 'Super Admin (root)' : 'Admin (root)';

    showGate('appShell');
    populateFieldDatalist();
    await loadAllData();
    await runDiagnostics(false);
  } catch (err) {
    console.error('[admin] Auth verification failed:', err);
    showGate('authDenied');
    $('deniedEmail').textContent = user.email || 'Unknown user';
    $('deniedUid').textContent = user.uid;
    showToast('Could not verify role: ' + (err.message || err), 'danger');
  }
}

// ==================== DATA LOADING ====================

async function loadAllData() {
  hideError();
  const refreshBtn = $('refreshBtn');
  refreshBtn.disabled = true;

  try {
    const [papersRes, usersRes, settingsRes] = await Promise.allSettled([
      getAllPapers(),
      getAllUsers(),
      getDoc(doc(db, 'settings', 'site'))
    ]);

    if (papersRes.status === 'fulfilled') {
      state.papers = papersRes.value || [];
    } else {
      console.error('[admin] Papers load failed:', papersRes.reason);
      showError('Could not load papers: ' + (papersRes.reason?.message || papersRes.reason));
      if (isPermissionError(papersRes.reason)) {
        setRulesWarning('Reading all papers is blocked. Publish the updated firestore.rules in Firebase Console.');
      }
    }

    if (usersRes.status === 'fulfilled') {
      state.users = usersRes.value || [];
    } else {
      console.error('[admin] Users load failed:', usersRes.reason);
      showError('Could not load users: ' + (usersRes.reason?.message || usersRes.reason));
    }

    if (settingsRes.status === 'fulfilled') {
      state.settings = settingsRes.value.exists() ? settingsRes.value.data() : {};
    } else if (isPermissionError(settingsRes.reason)) {
      setRulesWarning('Reading settings/site is blocked. Publish the updated firestore.rules to manage Article of the Week.');
    }

    await fetchAuditLogs();
    if (state.logsRuleBlocked && !state.rulesWarning) {
      setRulesWarning('Activity logs and role edits need the updated firestore.rules published in Firebase Console.');
    }

    // Prune stale selected paper IDs
    const validIds = new Set(state.papers.map(p => p.id));
    for (const id of [...state.selectedPaperIds]) {
      if (!validIds.has(id)) state.selectedPaperIds.delete(id);
    }

    state.lastSynced = new Date();
    $('lastSyncedLabel').textContent = 'Synced ' + state.lastSynced.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    populateFieldFilter();
    populateUsersDatalist();
    renderAll();
  } finally {
    refreshBtn.disabled = false;
  }
}

function populateFieldDatalist() {
  const list = $('fieldsDatalist');
  const unique = new Set(typeof options !== 'undefined' && Array.isArray(options) ? options : []);
  state.papers.forEach(p => { if (p.field) unique.add(p.field); });
  list.innerHTML = [...unique].sort().map(f => `<option value="${esc(f)}"></option>`).join('');
}

function populateFieldFilter() {
  const select = $('paperFieldFilter');
  const current = state.paperField;
  const fields = [...new Set(state.papers.map(p => p.field).filter(Boolean))].sort();
  select.innerHTML = `<option value="">All fields</option>`
    + fields.map(f => `<option value="${esc(f)}">${esc(f)}</option>`).join('');
  if (current && fields.includes(current)) {
    select.value = current;
  } else {
    state.paperField = '';
    select.value = '';
  }
}

function populateUsersDatalist() {
  const list = $('usersDatalist');
  list.innerHTML = state.users.map(u => {
    const label = [u.name || 'Unnamed', u.email || ''].filter(Boolean).join(' — ');
    return `<option value="${esc(u.id)}">${esc(label)}</option>`;
  }).join('');
}

// ==================== VIEW NAVIGATION ====================

function switchView(viewName, filterOverride) {
  if (!VIEW_META[viewName]) viewName = 'overview';
  state.view = viewName;

  if (viewName === 'papers' && filterOverride) {
    state.paperFilter = filterOverride;
  }
  if (viewName === 'users' && filterOverride) {
    state.userFilter = filterOverride;
  }

  document.querySelectorAll('.nav__item').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.view === viewName);
  });

  document.querySelectorAll('.view').forEach(section => {
    const active = section.id === `view-${viewName}`;
    section.hidden = !active;
    section.classList.toggle('is-active', active);
  });

  $('viewTitle').textContent = VIEW_META[viewName].title;
  $('viewSubtitle').textContent = VIEW_META[viewName].subtitle;

  closeMobileSidebar();
  renderAll();
}

function openMobileSidebar() {
  $('sidebar').classList.add('is-open');
  $('sidebarBackdrop').hidden = false;
}

function closeMobileSidebar() {
  $('sidebar').classList.remove('is-open');
  $('sidebarBackdrop').hidden = true;
}

// ==================== RENDERING ====================

function renderAll() {
  const pendingCount = state.papers.filter(p => p.accepted !== true).length;
  const badge = $('navPendingBadge');
  badge.textContent = String(pendingCount);
  badge.hidden = pendingCount === 0;
  $('navUsersBadge').textContent = String(state.users.length);

  renderOverview();
  renderPapers();
  renderUsers();
  renderSettings();
  renderActivity();
}

function renderOverview() {
  const totalPapers = state.papers.length;
  const pendingPapers = state.papers.filter(p => p.accepted !== true);
  const publishedCount = totalPapers - pendingPapers.length;
  const verifiedCount = state.users.filter(u => u.verified === true).length;
  const editorCount = state.users.filter(isEditorProfile).length;

  $('statPending').textContent = String(pendingPapers.length);
  $('statPublished').textContent = String(publishedCount);
  $('statTotalPapers').textContent = `${totalPapers} total submission${totalPapers === 1 ? '' : 's'}`;
  $('statUsers').textContent = String(state.users.length);
  $('statVerifiedUsers').textContent = `${verifiedCount} verified`;
  $('statEditors').textContent = String(editorCount);

  // Queue
  const queueEl = $('overviewQueue');
  if (pendingPapers.length === 0) {
    queueEl.innerHTML = `<div class="empty-state"><strong>Queue is clear</strong>No papers are currently waiting for editorial approval.</div>`;
  } else {
    queueEl.innerHTML = pendingPapers.slice(0, 6).map(p => {
      const authors = getNormalizedAuthors(p).map(a => esc(a.name)).join(', ') || 'Unknown author';
      const pdf = safeUrl(p.fileUrl || p.downloadUrl);
      return `
        <article class="queue-item">
          <div class="queue-item__top">
            <button type="button" class="queue-item__title" data-action="edit-paper" data-id="${esc(p.id)}">${esc(p.title || 'Untitled')}</button>
            <span class="badge badge--warn">${esc(p.field || 'Uncategorized')}</span>
          </div>
          <div class="queue-item__meta">${authors} · Submitted ${esc(formatDate(p.createdAt))}</div>
          ${p.abstract ? `<p class="queue-item__abstract">${esc(p.abstract)}</p>` : ''}
          <div class="queue-item__actions">
            <button type="button" class="btn btn--ok btn--sm" data-action="approve-paper" data-id="${esc(p.id)}">Approve</button>
            <button type="button" class="btn btn--danger btn--sm" data-action="delete-paper" data-id="${esc(p.id)}">Reject</button>
            <button type="button" class="btn btn--secondary btn--sm" data-action="edit-paper" data-id="${esc(p.id)}">Inspect</button>
            ${pdf ? `<a class="btn btn--ghost btn--sm" href="${esc(pdf)}" target="_blank" rel="noopener noreferrer">Read PDF</a>` : ''}
          </div>
        </article>
      `;
    }).join('') + (pendingPapers.length > 6
      ? `<div class="sheet__foot"><span>Showing 6 of ${pendingPapers.length} pending papers</span><button type="button" class="btn-link" data-jump="papers:pending">Review all pending</button></div>`
      : '');
  }

  // Featured Article
  const { paper: featured, source } = getEffectiveFeaturedPaper();
  const featuredEl = $('overviewFeatured');
  if (!featured) {
    featuredEl.innerHTML = `<p class="muted">No published papers yet. Approve a submission to feature it on the homepage.</p>`;
  } else {
    const authors = getNormalizedAuthors(featured).map(a => esc(a.name)).join(', ') || 'Unknown author';
    const note = source === 'settings' ? 'Pinned in settings/site'
      : source === 'default-id' ? 'Using legacy default ID'
      : 'Auto-selected latest published';
    featuredEl.innerHTML = `
      <div><span class="badge badge--gold">${esc(note)}</span></div>
      <h3 class="featured-preview__title">${esc(featured.title || 'Untitled')}</h3>
      <div class="queue-item__meta">${authors} · ${esc(featured.field || 'Uncategorized')}</div>
      <div class="row-actions">
        <button type="button" class="btn btn--secondary btn--sm" data-action="edit-paper" data-id="${esc(featured.id)}">Edit paper</button>
        <a class="btn btn--ghost btn--sm" href="paper.html?id=${encodeURIComponent(featured.id)}" target="_blank" rel="noopener noreferrer">Open public page</a>
      </div>
    `;
  }

  // Subject breakdown bars
  const fieldCounts = new Map();
  state.papers.forEach(p => {
    const key = p.field || 'Uncategorized';
    fieldCounts.set(key, (fieldCounts.get(key) || 0) + 1);
  });
  const topFields = [...fieldCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 7);
  const maxCount = topFields[0]?.[1] || 1;
  const fieldsEl = $('overviewFields');
  if (topFields.length === 0) {
    fieldsEl.innerHTML = `<p class="muted">Field distribution appears once papers are loaded.</p>`;
  } else {
    fieldsEl.innerHTML = topFields.map(([name, count]) => `
      <div class="bar-row">
        <div class="bar-row__meta">
          <span class="bar-row__name">${esc(name)}</span>
          <span class="bar-row__count">${count}</span>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.round((count / maxCount) * 100)}%"></div></div>
      </div>
    `).join('');
  }

  // Mini activity log
  const recentLogs = getCombinedLogs().slice(0, 5);
  const actEl = $('overviewActivity');
  if (recentLogs.length === 0) {
    actEl.innerHTML = `<p class="muted" style="padding:10px 0;">${state.logsRuleBlocked ? 'Publish updated firestore.rules to persist activity logs.' : 'No admin actions recorded yet.'}</p>`;
  } else {
    actEl.innerHTML = recentLogs.map(log => `
      <div class="activity-mini__item">
        <div><strong>${esc(log.action || 'Action')}</strong>${log.targetLabel ? ` — ${esc(log.targetLabel)}` : ''}</div>
        <div class="activity-mini__time">${esc(log.actorName || 'Admin')} · ${esc(formatDate(log.createdAt || log.createdAtClient, true))}</div>
      </div>
    `).join('');
  }
}

function getFilteredPapers() {
  const q = state.paperSearch.trim().toLowerCase();
  const field = state.paperField;

  let list = state.papers.filter(p => {
    if (state.paperFilter === 'pending' && p.accepted === true) return false;
    if (state.paperFilter === 'published' && p.accepted !== true) return false;
    if (field && (p.field || '') !== field) return false;
    if (q) {
      const authors = getNormalizedAuthors(p).map(a => `${a.name} ${a.id}`).join(' ');
      const haystack = `${p.id} ${p.title || ''} ${p.abstract || ''} ${p.field || ''} ${authors}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });

  list = [...list];
  if (state.paperSort === 'oldest') {
    list.sort((a, b) => toMillis(a.createdAt) - toMillis(b.createdAt));
  } else if (state.paperSort === 'title') {
    list.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
  } else if (state.paperSort === 'field') {
    list.sort((a, b) => String(a.field || '').localeCompare(String(b.field || '')));
  } else {
    list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  }
  return list;
}

function renderPapers() {
  const allCount = state.papers.length;
  const pendingCount = state.papers.filter(p => p.accepted !== true).length;
  const publishedCount = allCount - pendingCount;

  $('countPapersAll').textContent = String(allCount);
  $('countPapersPending').textContent = String(pendingCount);
  $('countPapersPublished').textContent = String(publishedCount);

  document.querySelectorAll('[data-paper-filter]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.paperFilter === state.paperFilter);
  });

  const filtered = getFilteredPapers();
  const tbody = $('papersTableBody');
  const featuredId = state.settings?.featuredPaperId || '';

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty-state"><strong>No matching papers</strong>Try clearing your search or status filter.</div></td></tr>`;
  } else {
    tbody.innerHTML = filtered.map(p => {
      const checked = state.selectedPaperIds.has(p.id);
      const authors = getNormalizedAuthors(p);
      const authorText = authors.map(a => esc(a.name)).join(', ') || 'Unknown';
      const pdf = safeUrl(p.fileUrl || p.downloadUrl);
      const isPublished = p.accepted === true;
      const isFeatured = featuredId && p.id === featuredId;

      return `
        <tr class="${checked ? 'is-selected' : ''}">
          <td class="col-check">
            <input type="checkbox" data-select-paper="${esc(p.id)}" ${checked ? 'checked' : ''} aria-label="Select ${esc(p.title || 'paper')}">
          </td>
          <td class="cell-title-wrap">
            <button type="button" class="cell-primary" data-action="edit-paper" data-id="${esc(p.id)}">${esc(p.title || 'Untitled')}</button>
            <div class="cell-sub cell-mono">${esc(p.id)}</div>
          </td>
          <td>${authorText}</td>
          <td><span class="badge">${esc(p.field || 'Uncategorized')}</span></td>
          <td>
            <div class="badge-group">
              <span class="badge ${isPublished ? 'badge--ok' : 'badge--warn'}">${isPublished ? 'Published' : 'Pending'}</span>
              ${isFeatured ? `<span class="badge badge--gold">Featured</span>` : ''}
            </div>
          </td>
          <td class="cell-nowrap">${esc(formatDate(p.createdAt))}</td>
          <td class="col-actions">
            <div class="row-btns">
              ${pdf ? `<a href="${esc(pdf)}" target="_blank" rel="noopener noreferrer" class="btn btn--ghost btn--sm">PDF</a>` : ''}
              ${isPublished
                ? `<button type="button" class="btn btn--secondary btn--sm" data-action="unpublish-paper" data-id="${esc(p.id)}">Unpublish</button>`
                : `<button type="button" class="btn btn--ok btn--sm" data-action="approve-paper" data-id="${esc(p.id)}">Approve</button>`}
              <button type="button" class="btn btn--secondary btn--sm" data-action="edit-paper" data-id="${esc(p.id)}">Edit</button>
              <button type="button" class="btn btn--danger btn--sm" data-action="delete-paper" data-id="${esc(p.id)}">${isPublished ? 'Delete' : 'Reject'}</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  // Bulk bar state
  const selCount = state.selectedPaperIds.size;
  $('papersBulkBar').hidden = selCount === 0;
  $('papersSelectedCount').textContent = String(selCount);

  const allVisibleSelected = filtered.length > 0 && filtered.every(p => state.selectedPaperIds.has(p.id));
  $('selectAllPapers').checked = allVisibleSelected;

  $('papersFooter').innerHTML = `<span>Showing ${filtered.length} of ${allCount} paper${allCount === 1 ? '' : 's'}</span>`;
}

function getFilteredUsers() {
  const q = state.userSearch.trim().toLowerCase();

  let list = state.users.filter(u => {
    const isAdmin = isSuperAdminProfile(u);
    const isEd = isEditorProfile(u);
    if (state.userFilter === 'admins' && !isAdmin) return false;
    if (state.userFilter === 'editors' && (!isEd || isAdmin)) return false;
    if (state.userFilter === 'verified' && u.verified !== true) return false;
    if (state.userFilter === 'authors' && isEd) return false;
    if (q) {
      const fields = Array.isArray(u.editor_fields) ? u.editor_fields.join(' ') : '';
      const hay = `${u.id} ${u.name || ''} ${u.username || ''} ${u.email || ''} ${u.institution || ''} ${u.orcid || ''} ${u.primary_field || ''} ${fields}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  list = [...list];
  if (state.userSort === 'name') {
    list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  } else if (state.userSort === 'papers') {
    list.sort((a, b) => countPapersForUser(b.id) - countPapersForUser(a.id));
  } else {
    list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  }
  return list;
}

function renderUsers() {
  const allCount = state.users.length;
  const adminCount = state.users.filter(isSuperAdminProfile).length;
  const edOnlyCount = state.users.filter(u => isEditorProfile(u) && !isSuperAdminProfile(u)).length;
  const verCount = state.users.filter(u => u.verified === true).length;
  const authorCount = allCount - adminCount - edOnlyCount;

  $('countUsersAll').textContent = String(allCount);
  $('countUsersAdmins').textContent = String(adminCount);
  $('countUsersEditors').textContent = String(edOnlyCount);
  $('countUsersVerified').textContent = String(verCount);
  $('countUsersAuthors').textContent = String(authorCount);

  document.querySelectorAll('[data-user-filter]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.userFilter === state.userFilter);
  });

  const filtered = getFilteredUsers();
  const tbody = $('usersTableBody');

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty-state"><strong>No matching users</strong>Try clearing your search or role filter.</div></td></tr>`;
  } else {
    tbody.innerHTML = filtered.map(u => {
      const paperCount = countPapersForUser(u.id);
      const roles = [];
      if (u.super_admin === true) roles.push(`<span class="badge badge--ink">Super Admin</span>`);
      else if (u.admin === true) roles.push(`<span class="badge badge--ink">Admin</span>`);
      if (isChiefEditorProfile(u) && !isSuperAdminProfile(u)) {
        roles.push(`<span class="badge badge--gold">Chief Editor (all)</span>`);
      } else if (u.editor === true || u.across === true || u.aeross === true) {
        const assigned = Array.isArray(u.editor_fields) ? u.editor_fields.filter(Boolean) : [];
        roles.push(assigned.length > 0
          ? `<span class="badge badge--gold">Editor (${assigned.length})</span>`
          : `<span class="badge badge--warn">Editor (unassigned)</span>`);
      }
      if (u.verified === true) roles.push(`<span class="badge badge--ok">Verified</span>`);
      if (u.across === true) roles.push(`<span class="badge">across</span>`);
      if (u.aeross === true) roles.push(`<span class="badge">aeross</span>`);
      if (roles.length === 0) roles.push(`<span class="badge">Author</span>`);

      const isSelf = state.user && u.id === state.user.uid;
      return `
        <tr>
          <td>
            <button type="button" class="cell-primary" data-action="edit-user" data-id="${esc(u.id)}">${esc(u.name || 'Unnamed')}${isSelf ? ' (you)' : ''}</button>
            <div class="cell-sub">${esc(u.email || 'No email')}</div>
            <div class="cell-sub cell-mono">${esc(u.id)}</div>
          </td>
          <td>${esc(u.institution || '—')}</td>
          <td>${esc(u.primary_field || '—')}</td>
          <td><div class="badge-group">${roles.join('')}</div></td>
          <td class="cell-nowrap">
            ${paperCount > 0
              ? `<button type="button" class="btn-link" data-action="filter-user-papers" data-id="${esc(u.id)}">${paperCount}</button>`
              : `<span class="muted">0</span>`}
          </td>
          <td class="cell-nowrap">${esc(formatDate(u.createdAt))}</td>
          <td class="col-actions">
            <div class="row-btns">
              <button type="button" class="btn btn--secondary btn--sm" data-action="edit-user" data-id="${esc(u.id)}">Manage</button>
              <a class="btn btn--ghost btn--sm" href="profile.html?id=${encodeURIComponent(u.id)}" target="_blank" rel="noopener noreferrer">Profile</a>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  $('usersFooter').innerHTML = `<span>Showing ${filtered.length} of ${allCount} user${allCount === 1 ? '' : 's'}</span>`;
}

function renderSettings() {
  const select = $('featuredPaperSelect');
  const published = state.papers.filter(p => p.accepted === true);
  const currentId = state.settings?.featuredPaperId || '';

  select.innerHTML = `<option value="">— Automatic default (${esc(DEFAULT_FEATURED_ID)} or latest) —</option>`
    + published.map(p => `<option value="${esc(p.id)}">${esc(p.title || 'Untitled')} (${esc(p.field || 'General')})</option>`).join('');
  select.value = published.some(p => p.id === currentId) ? currentId : '';

  $('rulesPreview').querySelector('code').textContent = FIRESTORE_RULES_SNIPPET;

  const diagEl = $('diagnosticsList');
  const d = state.diagnostics;
  const rows = [
    ['Firebase project', PROJECT_ID],
    ['Signed-in account', state.user?.email || '—'],
    ['Firestore read latency', d ? `${d.latencyMs} ms` : 'Pending check'],
    ['Papers loaded', `${state.papers.length} (${state.papers.filter(p => p.accepted !== true).length} pending)`],
    ['Users loaded', String(state.users.length)],
    ['settings/site access', d ? d.settingsStatus : 'Not checked'],
    ['audit_logs access', d ? d.logsStatus : 'Not checked'],
    ['Apps Script bridge', bridgeConfigured ? 'Configured (config.js loaded)' : 'Not configured (emails/uploads inactive)']
  ];
  diagEl.innerHTML = rows.map(([k, v]) => `
    <div class="diag-row"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>
  `).join('');
}

function getCombinedLogs() {
  if (state.logs.length > 0) return state.logs;
  return state.sessionLogs;
}

function renderActivity() {
  document.querySelectorAll('[data-log-filter]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.logFilter === state.logFilter);
  });

  const note = $('activityStatusNote');
  if (state.logsRuleBlocked) {
    note.textContent = 'Firestore blocked access to audit_logs. Showing actions from this browser session only until the updated firestore.rules are published.';
    note.hidden = false;
  } else {
    note.hidden = true;
  }

  const logs = getCombinedLogs().filter(l => {
    if (state.logFilter === 'all') return true;
    return l.category === state.logFilter;
  });

  const tbody = $('activityTableBody');
  if (logs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5"><div class="empty-state"><strong>No activity entries</strong>Actions you take in this dashboard will appear here.</div></td></tr>`;
    return;
  }

  tbody.innerHTML = logs.map(l => `
    <tr>
      <td class="cell-nowrap">${esc(formatDate(l.createdAt || l.createdAtClient, true))}</td>
      <td><span class="badge">${esc(l.action || 'Action')}</span></td>
      <td>${esc(l.details || '—')}</td>
      <td>
        <div>${esc(l.targetLabel || '—')}</div>
        ${l.targetId ? `<div class="cell-sub cell-mono">${esc(l.targetId)}</div>` : ''}
      </td>
      <td>${esc(l.actorName || 'Admin')}</td>
    </tr>
  `).join('');
}

// ==================== DIAGNOSTICS ====================

async function runDiagnostics(announce = true) {
  const start = performance.now();
  let settingsStatus = 'Readable';
  let logsStatus = 'Readable';

  try {
    await getDoc(doc(db, 'settings', 'site'));
  } catch (err) {
    settingsStatus = isPermissionError(err) ? 'Blocked by rules' : `Error (${err.code || 'unknown'})`;
  }

  try {
    await getDocs(query(collection(db, 'audit_logs'), limit(1)));
  } catch (err) {
    logsStatus = isPermissionError(err) ? 'Blocked by rules' : `Error (${err.code || 'unknown'})`;
    if (isPermissionError(err)) state.logsRuleBlocked = true;
  }

  const latencyMs = Math.max(1, Math.round(performance.now() - start));
  state.diagnostics = { latencyMs, settingsStatus, logsStatus };
  renderSettings();
  if (announce) showToast(`Platform check completed (${latencyMs} ms).`, 'ok');
}

// ==================== DRAWERS & MODALS ====================

function openDrawer(drawerId) {
  // Hide sibling drawer and clear only its editing state (keep the target drawer's ID!)
  if (drawerId !== 'paperDrawer') {
    $('paperDrawer').hidden = true;
    state.editingPaperId = null;
  }
  if (drawerId !== 'userDrawer') {
    $('userDrawer').hidden = true;
    state.editingUserId = null;
  }
  $('drawerBackdrop').hidden = false;
  $(drawerId).hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeAllDrawers() {
  $('paperDrawer').hidden = true;
  $('userDrawer').hidden = true;
  $('drawerBackdrop').hidden = true;
  state.editingPaperId = null;
  state.editingUserId = null;
  if ($('createPaperModal').hidden && $('confirmModal').hidden) {
    document.body.style.overflow = '';
  }
}

function openModal(modalId) {
  $('modalBackdrop').hidden = false;
  $(modalId).hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeModal(modalId) {
  $(modalId).hidden = true;
  if ($('createPaperModal').hidden && $('confirmModal').hidden) {
    $('modalBackdrop').hidden = true;
  }
  if ($('paperDrawer').hidden && $('userDrawer').hidden && $('createPaperModal').hidden && $('confirmModal').hidden) {
    document.body.style.overflow = '';
  }
}

let confirmResolver = null;

function confirmAction({
  title = 'Confirm action',
  message = '',
  confirmLabel = 'Confirm',
  dangerous = true,
  checkboxLabel = '',
  checkboxDefault = false
}) {
  return new Promise(resolve => {
    confirmResolver = resolve;
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    const btn = $('confirmAcceptBtn');
    btn.textContent = confirmLabel;
    btn.className = dangerous ? 'btn btn--danger' : 'btn btn--primary';

    const wrap = $('confirmCheckboxWrap');
    const cb = $('confirmCheckbox');
    if (checkboxLabel) {
      wrap.hidden = false;
      $('confirmCheckboxLabel').textContent = checkboxLabel;
      cb.checked = checkboxDefault;
    } else {
      wrap.hidden = true;
      cb.checked = false;
    }

    openModal('confirmModal');
    btn.focus();
  });
}

function settleConfirm(confirmed) {
  const checked = $('confirmCheckbox').checked;
  closeModal('confirmModal');
  if (confirmResolver) {
    const r = confirmResolver;
    confirmResolver = null;
    r({ confirmed, checked });
  }
}

// ==================== PAPER ACTIONS ====================

function openPaperDrawer(id) {
  const paper = state.papers.find(p => p.id === id);
  if (!paper) return;

  state.editingPaperId = id;
  state.editingPaperAuthors = getNormalizedAuthors(paper).map(a => ({ ...a }));

  $('paperEditId').textContent = paper.id;
  $('paperDrawerTitle').textContent = paper.title || 'Untitled';
  const badge = $('paperDrawerBadge');
  badge.textContent = paper.accepted === true ? 'Published' : 'Pending';
  badge.className = `badge ${paper.accepted === true ? 'badge--ok' : 'badge--warn'}`;

  $('paperEditTitle').value = paper.title || '';
  $('paperEditField').value = paper.field || '';
  $('paperEditAbstract').value = paper.abstract || '';
  $('paperEditFileUrl').value = paper.fileUrl || '';
  $('paperEditDownloadUrl').value = paper.downloadUrl || '';
  $('paperEditFileId').value = paper.fileId || '';
  $('paperEditAccepted').checked = paper.accepted === true;
  $('paperEditFeatured').checked = state.settings?.featuredPaperId === paper.id;
  $('paperEditNotify').checked = true;
  $('paperAddAuthorInput').value = '';

  const pdfHref = safeUrl(paper.fileUrl || paper.downloadUrl);
  const pdfLink = $('paperOpenPdfLink');
  if (pdfHref) {
    pdfLink.href = pdfHref;
    pdfLink.hidden = false;
  } else {
    pdfLink.hidden = true;
  }
  $('paperOpenPageLink').href = `paper.html?id=${encodeURIComponent(paper.id)}`;

  renderPaperAuthorChips();
  openDrawer('paperDrawer');
}

function renderPaperAuthorChips() {
  const container = $('paperAuthorsList');
  if (state.editingPaperAuthors.length === 0) {
    container.innerHTML = `<div class="muted" style="font-size:0.84rem;">No authors attached.</div>`;
    return;
  }
  container.innerHTML = state.editingPaperAuthors.map((a, idx) => `
    <div class="author-chip">
      <div class="author-chip__meta">
        <span class="author-chip__name">${esc(a.name)}</span>
        ${a.id ? `<span class="author-chip__id">${esc(a.id)}</span>` : ''}
      </div>
      <button type="button" class="btn btn--ghost btn--sm" data-remove-author="${idx}">Remove</button>
    </div>
  `).join('');
}

async function savePaperEdits(e) {
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  const id = state.editingPaperId;
  const original = state.papers.find(p => p.id === id);
  if (!original) {
    showToast('Could not locate this paper record. Please refresh and try again.', 'danger');
    return;
  }

  const titleInput = $('paperEditTitle');
  const title = titleInput.value.trim();
  if (!title) {
    titleInput.scrollIntoView({ block: 'center' });
    titleInput.focus();
    showToast('Paper title is required.', 'danger');
    return;
  }

  const fileUrl = $('paperEditFileUrl').value.trim();
  if (fileUrl && !safeUrl(fileUrl)) {
    $('paperEditFileUrl').scrollIntoView({ block: 'center' });
    $('paperEditFileUrl').focus();
    showToast('PDF view URL must start with https:// or http://.', 'danger');
    return;
  }

  const btn = $('paperSaveBtn');
  if (btn.disabled) return;
  const prevLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Saving…';

  try {
    const wasAccepted = original.accepted === true;
    const field = $('paperEditField').value.trim() || 'Uncategorized';
    const abstract = $('paperEditAbstract').value.trim();
    const downloadUrl = $('paperEditDownloadUrl').value.trim() || fileUrl;
    const fileId = $('paperEditFileId').value.trim();
    const accepted = $('paperEditAccepted').checked;
    const wantFeatured = $('paperEditFeatured').checked;
    const notify = $('paperEditNotify').checked;

    const cleanAuthors = state.editingPaperAuthors
      .map(a => ({ name: String(a.name || '').trim(), id: String(a.id || '').trim() }))
      .filter(a => a.name || a.id);
    const authorIds = cleanAuthors.map(a => a.id);
    const authorNames = cleanAuthors.map(a => a.name || a.id);

    const payload = {
      title, field, abstract, fileUrl, downloadUrl, fileId,
      accepted, authorIds, authorNames
    };

    await updatePaper(id, payload);
    Object.assign(original, payload);

    // Handle Featured Article toggle
    const wasFeatured = state.settings?.featuredPaperId === id;
    if (wantFeatured && !accepted) {
      showToast('Only published papers can be featured; saved paper changes first.', 'default');
    } else if (wantFeatured && !wasFeatured) {
      await setFeaturedPaper(id, title, false);
    } else if (!wantFeatured && wasFeatured) {
      await setFeaturedPaper('', '', false);
    }

    const becamePublished = accepted && !wasAccepted;
    if (notify && becamePublished) {
      const contact = getPrimaryAuthorContact(original);
      if (contact) {
        sendApprovalEmail({ email: contact.email, name: contact.name, title, paperId: id });
        await logAdminAction('email', 'Approval email queued', id, title, `Sent to ${contact.email}`);
      }
    }

    await logAdminAction('paper', 'Paper updated', id, title, `Status: ${accepted ? 'Published' : 'Pending'}, Field: ${field}`);
    showToast('Paper saved.', 'ok');
    closeAllDrawers();
    populateFieldFilter();
    renderAll();
  } catch (err) {
    console.error('[admin] Failed to save paper:', err);
    if (isPermissionError(err)) {
      setRulesWarning('Updating papers failed due to Firestore rules. Publish the updated rules in Settings.');
    }
    showToast('Failed to save paper: ' + (err.message || err), 'danger');
  } finally {
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
}

async function handleApprovePaper(id) {
  const paper = state.papers.find(p => p.id === id);
  if (!paper) return;

  const { confirmed, checked } = await confirmAction({
    title: 'Approve and publish paper',
    message: `"${paper.title || 'Untitled'}" will become publicly visible on AEROSS Journal.`,
    confirmLabel: 'Publish paper',
    dangerous: false,
    checkboxLabel: 'Send approval email to primary author',
    checkboxDefault: true
  });
  if (!confirmed) return;

  try {
    await apiApprovePaper(id);
    paper.accepted = true;
    await logAdminAction('paper', 'Paper approved', id, paper.title || 'Untitled', `Field: ${paper.field || 'Uncategorized'}`);

    if (checked) {
      const contact = getPrimaryAuthorContact(paper);
      if (contact) {
        await sendApprovalEmail({ email: contact.email, name: contact.name, title: paper.title, paperId: id });
        await logAdminAction('email', 'Approval email sent', id, paper.title || 'Untitled', contact.email);
      } else {
        showToast('Published, but no primary author email was found.', 'default');
      }
    }

    showToast('Paper approved and published.', 'ok');
    renderAll();
  } catch (err) {
    console.error('[admin] Approve failed:', err);
    showToast('Failed to approve paper: ' + (err.message || err), 'danger');
  }
}

async function handleUnpublishPaper(id) {
  const paper = state.papers.find(p => p.id === id);
  if (!paper) return;

  try {
    await updatePaper(id, { accepted: false });
    paper.accepted = false;
    await logAdminAction('paper', 'Paper unpublished', id, paper.title || 'Untitled', 'Moved back to pending queue');
    showToast('Paper moved back to pending.', 'ok');
    renderAll();
  } catch (err) {
    console.error('[admin] Unpublish failed:', err);
    showToast('Failed to unpublish paper: ' + (err.message || err), 'danger');
  }
}

async function handleDeletePaper(id) {
  const paper = state.papers.find(p => p.id === id);
  if (!paper) return;

  const isPublished = paper.accepted === true;
  const { confirmed, checked } = await confirmAction({
    title: isPublished ? 'Delete published paper' : 'Reject and delete paper',
    message: `This permanently removes "${paper.title || 'Untitled'}" from Firestore. The PDF file in Google Drive is not deleted automatically.`,
    confirmLabel: isPublished ? 'Delete paper' : 'Reject & delete',
    dangerous: true,
    checkboxLabel: isPublished ? '' : 'Send rejection notice to primary author',
    checkboxDefault: !isPublished
  });
  if (!confirmed) return;

  try {
    await deletePaper(id);
    state.papers = state.papers.filter(p => p.id !== id);
    state.selectedPaperIds.delete(id);

    if (checked && !isPublished) {
      const contact = getPrimaryAuthorContact(paper);
      if (contact) {
        await sendRejectionEmail({ email: contact.email, name: contact.name, title: paper.title });
        await logAdminAction('email', 'Rejection email sent', id, paper.title || 'Untitled', contact.email);
      }
    }

    await logAdminAction('paper', isPublished ? 'Paper deleted' : 'Paper rejected', id, paper.title || 'Untitled');
    showToast(isPublished ? 'Paper deleted.' : 'Paper rejected and deleted.', 'ok');
    closeAllDrawers();
    populateFieldFilter();
    renderAll();
  } catch (err) {
    console.error('[admin] Delete paper failed:', err);
    showToast('Failed to delete paper: ' + (err.message || err), 'danger');
  }
}

async function handleBulkAction(action) {
  const ids = [...state.selectedPaperIds];
  if (ids.length === 0) return;

  if (action === 'delete') {
    const { confirmed } = await confirmAction({
      title: `Delete ${ids.length} papers`,
      message: 'Selected paper records will be permanently removed from Firestore. Google Drive PDFs remain untouched.',
      confirmLabel: `Delete ${ids.length} papers`,
      dangerous: true
    });
    if (!confirmed) return;
  }

  let okCount = 0;
  let failCount = 0;
  for (const id of ids) {
    const p = state.papers.find(item => item.id === id);
    if (!p) continue;
    try {
      if (action === 'approve') {
        await apiApprovePaper(id);
        p.accepted = true;
        okCount++;
      } else if (action === 'unpublish') {
        await updatePaper(id, { accepted: false });
        p.accepted = false;
        okCount++;
      } else if (action === 'delete') {
        await deletePaper(id);
        state.papers = state.papers.filter(item => item.id !== id);
        okCount++;
      }
    } catch (err) {
      failCount++;
      console.error(`[admin] Bulk ${action} failed for ${id}:`, err);
    }
  }

  state.selectedPaperIds.clear();
  await logAdminAction('paper', `Bulk ${action}`, '', `${okCount} papers`, failCount ? `${failCount} failed` : 'All succeeded');
  showToast(
    failCount ? `${okCount} updated, ${failCount} failed.` : `${okCount} paper${okCount === 1 ? '' : 's'} updated.`,
    failCount ? 'danger' : 'ok'
  );
  populateFieldFilter();
  renderAll();
}

async function handleCreatePaper(e) {
  e.preventDefault();
  const titleInput = $('newPaperTitle');
  const title = titleInput.value.trim();
  if (!title) {
    titleInput.focus();
    showToast('Paper title is required.', 'danger');
    return;
  }
  const fileUrl = $('newPaperFileUrl').value.trim();
  if (fileUrl && !safeUrl(fileUrl)) {
    $('newPaperFileUrl').focus();
    showToast('PDF URL must start with https:// or http://.', 'danger');
    return;
  }

  const btn = $('newPaperSubmitBtn');
  btn.disabled = true;

  try {
    const field = $('newPaperField').value.trim() || 'Uncategorized';
    const abstract = $('newPaperAbstract').value.trim();
    const rawAuthor = $('newPaperAuthor').value.trim();
    const accepted = $('newPaperAccepted').checked;

    let authorIds = [];
    let authorNames = [];
    if (rawAuthor) {
      const matched = getUserById(rawAuthor)
        || state.users.find(u => (u.email || '').toLowerCase() === rawAuthor.toLowerCase());
      if (matched) {
        authorIds = [matched.id];
        authorNames = [matched.name || matched.email || matched.id];
      } else {
        authorIds = [];
        authorNames = [rawAuthor];
      }
    }

    const docRef = await createPaperRecord({
      title, abstract, field, authorIds, authorNames, fileUrl, downloadUrl: fileUrl, accepted
    });

    await logAdminAction('paper', 'Paper created', docRef.id, title, `Status: ${accepted ? 'Published' : 'Pending'}`);
    $('createPaperForm').reset();
    closeModal('createPaperModal');
    showToast('Paper record created.', 'ok');
    await loadAllData();
  } catch (err) {
    console.error('[admin] Create paper failed:', err);
    if (isPermissionError(err)) {
      setRulesWarning('Creating papers from the admin desk requires publishing the updated firestore.rules.');
    }
    showToast('Failed to create paper: ' + (err.message || err), 'danger');
  } finally {
    btn.disabled = false;
  }
}

// ==================== USER ACTIONS ====================

function renderEditorFieldChips() {
  const container = $('userEditorFieldsList');
  if (!state.editingUserEditorFields.length) {
    container.innerHTML = `<div class="muted" style="font-size:0.84rem;">No subjects assigned. Subject editors see no papers until subjects (or <code>all</code>) are assigned.</div>`;
    return;
  }
  container.innerHTML = state.editingUserEditorFields.map((field, idx) => `
    <div class="author-chip">
      <div class="author-chip__meta">
        <span class="author-chip__name">${esc(field === 'all' ? 'all (Chief Editor — every subject)' : field)}</span>
      </div>
      <button type="button" class="btn btn--ghost btn--sm" data-remove-editor-field="${idx}">Remove</button>
    </div>
  `).join('');
}

function openUserDrawer(uid) {
  const user = state.users.find(u => u.id === uid);
  if (!user) return;

  state.editingUserId = uid;
  state.editingUserEditorFields = Array.isArray(user.editor_fields)
    ? [...new Set(user.editor_fields.map(f => String(f || '').trim()).filter(Boolean))]
    : [];
  const isSelf = state.user && uid === state.user.uid;

  $('userEditId').textContent = user.id;
  $('userDrawerTitle').textContent = user.name || 'Unnamed user';
  $('userEditName').value = user.name || '';
  $('userEditUsername').value = user.username || '';
  $('userEditEmail').value = user.email || '';
  $('userEditInstitution').value = user.institution || '';
  $('userEditPrimaryField').value = user.primary_field || '';
  $('userEditOrcid').value = user.orcid || '';
  $('userEditBirthdate').value = user.birthdate ? String(user.birthdate).split(' ')[0] : '';

  $('userRoleVerified').checked = user.verified === true;
  $('userRoleEditor').checked = user.editor === true;
  $('userRoleChiefEditor').checked = user.chief_editor === true;
  $('userRoleSuperAdmin').checked = user.super_admin === true;
  $('userRoleAdmin').checked = user.admin === true;
  $('userRoleAcross').checked = user.across === true;
  $('userRoleAeross').checked = user.aeross === true;
  $('userAddEditorFieldInput').value = '';
  renderEditorFieldChips();

  $('selfLockWarning').hidden = !isSelf;
  $('userDeleteFromDrawerBtn').disabled = isSelf;
  $('userDeleteFromDrawerBtn').title = isSelf ? 'Cannot delete your own active Super Admin profile' : '';

  $('userOpenProfileLink').href = `profile.html?id=${encodeURIComponent(uid)}`;
  $('userResetPwdBtn').disabled = !user.email;
  $('userWelcomeEmailBtn').disabled = !user.email;

  const authored = state.papers.filter(p => (Array.isArray(p.authorIds) && p.authorIds.includes(uid)) || p.authorId === uid);
  const papersEl = $('userPapersList');
  if (authored.length === 0) {
    papersEl.innerHTML = `<div class="muted" style="padding:10px 12px;font-size:0.86rem;">No papers linked to this UID.</div>`;
  } else {
    papersEl.innerHTML = authored.map(p => `
      <button type="button" class="mini-paper-item" data-action="edit-paper" data-id="${esc(p.id)}">
        <span>${esc(p.title || 'Untitled')}</span>
        <span class="badge ${p.accepted === true ? 'badge--ok' : 'badge--warn'}">${p.accepted === true ? 'Published' : 'Pending'}</span>
      </button>
    `).join('');
  }

  openDrawer('userDrawer');
}

async function saveUserEdits(e) {
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  const uid = state.editingUserId;
  const target = state.users.find(u => u.id === uid);
  if (!target) {
    showToast('Could not locate this user profile. Please refresh and try again.', 'danger');
    return;
  }

  const nameInput = $('userEditName');
  const emailInput = $('userEditEmail');
  const cleanName = nameInput.value.trim();
  const cleanEmail = emailInput.value.trim();
  if (!cleanName) {
    nameInput.scrollIntoView({ block: 'center' });
    nameInput.focus();
    showToast('Full name is required.', 'danger');
    return;
  }
  if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    emailInput.scrollIntoView({ block: 'center' });
    emailInput.focus();
    showToast('Please enter a valid email address.', 'danger');
    return;
  }

  const isSelf = state.user && uid === state.user.uid;
  const roleVerified = $('userRoleVerified').checked;
  let roleEditor = $('userRoleEditor').checked;
  const roleChiefEditor = $('userRoleChiefEditor').checked;
  let roleSuperAdmin = $('userRoleSuperAdmin').checked;
  let roleAdmin = $('userRoleAdmin').checked;
  const roleAcross = $('userRoleAcross').checked;
  const roleAeross = $('userRoleAeross').checked;

  // Prevent accidental self-lockout from the Super Admin dashboard
  if (isSelf && !roleSuperAdmin && !roleAdmin) {
    if (target.super_admin === true) roleSuperAdmin = true;
    else roleAdmin = true;
    showToast('Kept Super Admin access enabled on your own account to prevent lockout.', 'default');
  }

  let editorFields = [...new Set(state.editingUserEditorFields.map(f => String(f || '').trim()).filter(Boolean))];
  if (roleChiefEditor && !editorFields.some(f => f.toLowerCase() === 'all')) {
    editorFields = ['all'];
    roleEditor = true;
  }

  const updates = {
    name: cleanName,
    username: $('userEditUsername').value.trim(),
    email: cleanEmail,
    institution: $('userEditInstitution').value.trim(),
    primary_field: $('userEditPrimaryField').value.trim(),
    orcid: $('userEditOrcid').value.trim(),
    birthdate: $('userEditBirthdate').value,
    verified: roleVerified,
    editor: roleEditor,
    chief_editor: roleChiefEditor,
    super_admin: roleSuperAdmin,
    admin: roleAdmin,
    across: roleAcross,
    aeross: roleAeross,
    editor_fields: editorFields
  };

  const btn = $('userSaveBtn');
  if (btn.disabled) return;
  const prevLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    await updateUserProfile(uid, updates);
    Object.assign(target, updates);
    if (isSelf) {
      state.profile = { ...state.profile, ...updates };
    }

    const activeRoles = [
      updates.super_admin ? 'super_admin' : null,
      updates.admin ? 'admin' : null,
      updates.chief_editor ? 'chief_editor' : null,
      updates.editor ? `editor(${editorFields.join('/') || 'none'})` : null,
      updates.verified ? 'verified' : null,
      updates.across ? 'across' : null,
      updates.aeross ? 'aeross' : null
    ].filter(Boolean).join(', ') || 'author';

    await logAdminAction('user', 'User updated', uid, updates.name || uid, `Roles: ${activeRoles}`);
    showToast('User profile updated.', 'ok');
    closeAllDrawers();
    populateUsersDatalist();
    renderAll();
  } catch (err) {
    console.error('[admin] Failed to update user:', err);
    if (isPermissionError(err)) {
      setRulesWarning('Editing user roles is blocked by your current firestore.rules. Publish the updated rules in Settings.');
    }
    showToast('Failed to update user: ' + (err.message || err), 'danger');
  } finally {
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
}

async function handleDeleteUser(uid) {
  const user = state.users.find(u => u.id === uid);
  if (!user) return;
  if (state.user && uid === state.user.uid) {
    showToast('You cannot delete your own active profile.', 'danger');
    return;
  }

  const { confirmed } = await confirmAction({
    title: 'Delete Firestore user profile',
    message: `Removes users/${uid} (${user.name || user.email || 'user'}) from Firestore. Their Firebase Authentication login account must still be removed separately in the Firebase Console.`,
    confirmLabel: 'Delete profile',
    dangerous: true
  });
  if (!confirmed) return;

  try {
    await deleteUserProfile(uid);
    state.users = state.users.filter(u => u.id !== uid);
    await logAdminAction('user', 'User profile deleted', uid, user.name || user.email || uid, 'Firestore doc deleted; Auth untouched');
    showToast('Firestore profile removed. Remove login in Firebase Auth if needed.', 'ok');
    closeAllDrawers();
    populateUsersDatalist();
    renderAll();
  } catch (err) {
    console.error('[admin] Delete user failed:', err);
    if (isPermissionError(err)) {
      setRulesWarning('Deleting user profiles is blocked by your current firestore.rules. Publish the updated rules in Settings.');
    }
    showToast('Failed to delete user: ' + (err.message || err), 'danger');
  }
}

async function handleResetPassword(uid) {
  const user = state.users.find(u => u.id === uid);
  if (!user || !user.email) return;

  try {
    await resetPassword(user.email);
    await logAdminAction('email', 'Password reset sent', uid, user.name || user.email, user.email);
    showToast(`Password reset email sent to ${user.email}.`, 'ok');
  } catch (err) {
    console.error('[admin] Reset password failed:', err);
    showToast('Could not send reset email: ' + (err.message || err), 'danger');
  }
}

async function handleWelcomeEmail(uid) {
  const user = state.users.find(u => u.id === uid);
  if (!user || !user.email) return;
  if (!bridgeConfigured) {
    showToast('Apps Script bridge is not configured in config.js.', 'danger');
    return;
  }

  try {
    const res = await sendRegistrationEmail({ email: user.email, name: user.name || 'Author', uid });
    if (res?.error) throw new Error(res.error);
    await logAdminAction('email', 'Welcome email sent', uid, user.name || user.email, user.email);
    showToast(`Welcome email dispatched to ${user.email}.`, 'ok');
  } catch (err) {
    console.error('[admin] Welcome email failed:', err);
    showToast('Could not send welcome email: ' + (err.message || err), 'danger');
  }
}

// ==================== SETTINGS ACTIONS ====================

async function setFeaturedPaper(paperId, label = '', toast = true) {
  const ref = doc(db, 'settings', 'site');
  if (!paperId) {
    await setDoc(ref, {
      featuredPaperId: deleteField(),
      updatedAt: serverTimestamp(),
      updatedBy: state.user?.uid || ''
    }, { merge: true });
    state.settings = { ...state.settings };
    delete state.settings.featuredPaperId;
    await logAdminAction('settings', 'Featured paper cleared', 'settings/site', 'Automatic default');
    if (toast) showToast('Homepage reverted to automatic default article.', 'ok');
  } else {
    await setDoc(ref, {
      featuredPaperId: paperId,
      updatedAt: serverTimestamp(),
      updatedBy: state.user?.uid || ''
    }, { merge: true });
    state.settings = { ...state.settings, featuredPaperId: paperId };
    await logAdminAction('settings', 'Featured paper set', paperId, label || paperId);
    if (toast) showToast('Article of the Week updated.', 'ok');
  }
  renderAll();
}

// ==================== EXPORTS ====================

function exportPapersCsv() {
  const header = ['id', 'title', 'field', 'accepted', 'authorNames', 'authorIds', 'fileUrl', 'downloadUrl', 'fileId', 'createdAt'];
  const rows = state.papers.map(p => {
    const authors = getNormalizedAuthors(p);
    return [
      p.id,
      p.title || '',
      p.field || '',
      p.accepted === true ? 'true' : 'false',
      authors.map(a => a.name).join('; '),
      authors.map(a => a.id).filter(Boolean).join('; '),
      p.fileUrl || '',
      p.downloadUrl || '',
      p.fileId || '',
      toMillis(p.createdAt) ? new Date(toMillis(p.createdAt)).toISOString() : ''
    ].map(csvCell).join(',');
  });
  downloadFile(`aeross-papers-${new Date().toISOString().slice(0, 10)}.csv`, [header.join(','), ...rows].join('\n'), 'text/csv;charset=utf-8');
  showToast('Papers CSV downloaded.', 'ok');
}

function exportUsersCsv() {
  const header = ['uid', 'name', 'username', 'email', 'institution', 'primary_field', 'orcid', 'birthdate', 'verified', 'editor', 'chief_editor', 'editor_fields', 'admin', 'super_admin', 'across', 'aeross', 'papersCount', 'createdAt'];
  const rows = state.users.map(u => [
    u.id,
    u.name || '',
    u.username || '',
    u.email || '',
    u.institution || '',
    u.primary_field || '',
    u.orcid || '',
    u.birthdate || '',
    u.verified === true ? 'true' : 'false',
    u.editor === true ? 'true' : 'false',
    u.chief_editor === true ? 'true' : 'false',
    Array.isArray(u.editor_fields) ? u.editor_fields.join('; ') : '',
    u.admin === true ? 'true' : 'false',
    u.super_admin === true ? 'true' : 'false',
    u.across === true ? 'true' : 'false',
    u.aeross === true ? 'true' : 'false',
    countPapersForUser(u.id),
    toMillis(u.createdAt) ? new Date(toMillis(u.createdAt)).toISOString() : ''
  ].map(csvCell).join(','));
  downloadFile(`aeross-users-${new Date().toISOString().slice(0, 10)}.csv`, [header.join(','), ...rows].join('\n'), 'text/csv;charset=utf-8');
  showToast('Users CSV downloaded.', 'ok');
}

function exportAllJson() {
  const serialize = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v.toMillis === 'function') {
        out[k] = new Date(v.toMillis()).toISOString();
      } else {
        out[k] = v;
      }
    }
    return out;
  };
  const snapshot = {
    project: PROJECT_ID,
    exportedAt: new Date().toISOString(),
    settings: serialize(state.settings),
    papers: state.papers.map(serialize),
    users: state.users.map(serialize),
    audit_logs: state.logs.map(serialize)
  };
  downloadFile(`aeross-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(snapshot, null, 2), 'application/json');
  showToast('JSON snapshot downloaded.', 'ok');
}

// ==================== EVENT WIRING ====================

function bindEvents() {
  // Login Gate
  $('adminLoginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('loginError');
    const btn = $('loginSubmitBtn');
    errEl.hidden = true;
    btn.disabled = true;
    try {
      await login($('loginEmail').value.trim(), $('loginPassword').value);
    } catch (err) {
      errEl.textContent = err.code === 'auth/invalid-credential'
        ? 'Invalid email or password.'
        : (err.message || 'Sign-in failed.');
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  $('loginResetBtn').addEventListener('click', async () => {
    const email = $('loginEmail').value.trim();
    if (!email) {
      $('loginError').textContent = 'Enter your email address above first, then click Forgot password.';
      $('loginError').hidden = false;
      return;
    }
    try {
      await resetPassword(email);
      showToast('Password reset email sent if that account exists.', 'ok');
    } catch (err) {
      showToast('Reset failed: ' + (err.message || err), 'danger');
    }
  });

  $('copyDeniedUidBtn').addEventListener('click', () => copyText(state.user?.uid || '', 'UID'));
  $('deniedRetryBtn').addEventListener('click', () => evaluateUser(state.user));
  $('deniedLogoutBtn').addEventListener('click', () => logout());

  // Navigation
  document.querySelectorAll('.nav__item').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  $('openSidebarBtn').addEventListener('click', openMobileSidebar);
  $('closeSidebarBtn').addEventListener('click', closeMobileSidebar);
  $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);
  $('logoutBtn').addEventListener('click', () => logout());

  // Topbar
  $('refreshBtn').addEventListener('click', () => loadAllData());
  $('addPaperBtn').addEventListener('click', () => openModal('createPaperModal'));
  $('rulesBannerBtn').addEventListener('click', () => switchView('settings'));
  $('dismissErrorBtn').addEventListener('click', hideError);

  // Delegated actions inside main workspace & drawers
  document.addEventListener('click', (e) => {
    const jump = e.target.closest('[data-jump]');
    if (jump) {
      const [view, filter] = jump.dataset.jump.split(':');
      switchView(view, filter);
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      const { action, id } = actionBtn.dataset;
      if (action === 'edit-paper') openPaperDrawer(id);
      else if (action === 'approve-paper') handleApprovePaper(id);
      else if (action === 'unpublish-paper') handleUnpublishPaper(id);
      else if (action === 'delete-paper') handleDeletePaper(id);
      else if (action === 'edit-user') openUserDrawer(id);
      else if (action === 'filter-user-papers') {
        state.paperSearch = id;
        $('paperSearch').value = id;
        switchView('papers', 'all');
      }
      return;
    }

    const removeAuthorBtn = e.target.closest('[data-remove-author]');
    if (removeAuthorBtn) {
      const idx = Number(removeAuthorBtn.dataset.removeAuthor);
      state.editingPaperAuthors.splice(idx, 1);
      renderPaperAuthorChips();
      return;
    }

    const removeEditorFieldBtn = e.target.closest('[data-remove-editor-field]');
    if (removeEditorFieldBtn) {
      const idx = Number(removeEditorFieldBtn.dataset.removeEditorField);
      state.editingUserEditorFields.splice(idx, 1);
      if (!state.editingUserEditorFields.some(f => f.toLowerCase() === 'all')) {
        $('userRoleChiefEditor').checked = false;
      }
      renderEditorFieldChips();
      return;
    }

    if (e.target.closest('[data-close-drawer]')) {
      closeAllDrawers();
      return;
    }

    const closeModalBtn = e.target.closest('[data-close-modal]');
    if (closeModalBtn) {
      const mId = closeModalBtn.dataset.closeModal;
      if (mId === 'confirmModal') settleConfirm(false);
      else closeModal(mId);
    }
  });

  // Paper filters & controls
  document.querySelectorAll('[data-paper-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.paperFilter = btn.dataset.paperFilter;
      renderPapers();
    });
  });
  $('paperSearch').addEventListener('input', (e) => {
    state.paperSearch = e.target.value;
    renderPapers();
  });
  $('paperFieldFilter').addEventListener('change', (e) => {
    state.paperField = e.target.value;
    renderPapers();
  });
  $('paperSort').addEventListener('change', (e) => {
    state.paperSort = e.target.value;
    renderPapers();
  });

  $('selectAllPapers').addEventListener('change', (e) => {
    const visible = getFilteredPapers();
    if (e.target.checked) visible.forEach(p => state.selectedPaperIds.add(p.id));
    else visible.forEach(p => state.selectedPaperIds.delete(p.id));
    renderPapers();
  });

  $('papersTableBody').addEventListener('change', (e) => {
    const id = e.target.dataset?.selectPaper;
    if (!id) return;
    if (e.target.checked) state.selectedPaperIds.add(id);
    else state.selectedPaperIds.delete(id);
    renderPapers();
  });

  $('bulkApproveBtn').addEventListener('click', () => handleBulkAction('approve'));
  $('bulkUnpublishBtn').addEventListener('click', () => handleBulkAction('unpublish'));
  $('bulkDeleteBtn').addEventListener('click', () => handleBulkAction('delete'));
  $('bulkClearBtn').addEventListener('click', () => {
    state.selectedPaperIds.clear();
    renderPapers();
  });

  // User filters & controls
  document.querySelectorAll('[data-user-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.userFilter = btn.dataset.userFilter;
      renderUsers();
    });
  });
  $('userSearch').addEventListener('input', (e) => {
    state.userSearch = e.target.value;
    renderUsers();
  });
  $('userSort').addEventListener('change', (e) => {
    state.userSort = e.target.value;
    renderUsers();
  });

  // Activity filter
  document.querySelectorAll('[data-log-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.logFilter = btn.dataset.logFilter;
      renderActivity();
    });
  });
  $('refreshLogsBtn').addEventListener('click', async () => {
    await fetchAuditLogs();
    renderActivity();
    showToast('Activity log reloaded.', 'ok');
  });

  // Paper Drawer
  $('drawerBackdrop').addEventListener('click', closeAllDrawers);
  $('paperEditForm').addEventListener('submit', savePaperEdits);
  $('paperSaveBtn').addEventListener('click', savePaperEdits);
  $('copyPaperIdBtn').addEventListener('click', () => copyText(state.editingPaperId || '', 'Paper ID'));
  $('paperAddAuthorInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('paperAddAuthorBtn').click();
    }
  });
  $('paperAddAuthorBtn').addEventListener('click', () => {
    const input = $('paperAddAuthorInput');
    const raw = input.value.trim();
    if (!raw) return;
    const user = getUserById(raw) || state.users.find(u => (u.email || '').toLowerCase() === raw.toLowerCase());
    if (user) {
      if (state.editingPaperAuthors.some(a => a.id === user.id)) {
        showToast('That author is already listed.', 'default');
        return;
      }
      state.editingPaperAuthors.push({ name: user.name || user.email || user.id, id: user.id });
    } else {
      state.editingPaperAuthors.push({ name: raw, id: '' });
    }
    input.value = '';
    renderPaperAuthorChips();
  });
  $('paperDeleteFromDrawerBtn').addEventListener('click', () => {
    if (state.editingPaperId) handleDeletePaper(state.editingPaperId);
  });

  // Paper Drawer status sync for Featured toggle
  $('paperEditAccepted').addEventListener('change', (e) => {
    if (!e.target.checked) $('paperEditFeatured').checked = false;
  });

  // User Drawer
  $('userEditForm').addEventListener('submit', saveUserEdits);
  $('userSaveBtn').addEventListener('click', saveUserEdits);
  $('copyUserIdBtn').addEventListener('click', () => copyText(state.editingUserId || '', 'UID'));
  $('userAddEditorFieldInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('userAddEditorFieldBtn').click();
    }
  });
  $('userAddEditorFieldBtn').addEventListener('click', () => {
    const input = $('userAddEditorFieldInput');
    const raw = input.value.trim();
    if (!raw) return;
    if (raw.toLowerCase() === 'all') {
      state.editingUserEditorFields = ['all'];
      $('userRoleChiefEditor').checked = true;
      $('userRoleEditor').checked = true;
    } else {
      state.editingUserEditorFields = state.editingUserEditorFields.filter(f => f.toLowerCase() !== 'all');
      if (!state.editingUserEditorFields.includes(raw)) {
        state.editingUserEditorFields.push(raw);
      }
      $('userRoleEditor').checked = true;
    }
    input.value = '';
    renderEditorFieldChips();
  });
  $('userSetAllFieldsBtn').addEventListener('click', () => {
    state.editingUserEditorFields = ['all'];
    $('userRoleChiefEditor').checked = true;
    $('userRoleEditor').checked = true;
    renderEditorFieldChips();
  });
  $('userRoleChiefEditor').addEventListener('change', (e) => {
    if (e.target.checked) {
      state.editingUserEditorFields = ['all'];
      $('userRoleEditor').checked = true;
    } else {
      state.editingUserEditorFields = state.editingUserEditorFields.filter(f => f.toLowerCase() !== 'all');
    }
    renderEditorFieldChips();
  });
  $('userResetPwdBtn').addEventListener('click', () => handleResetPassword(state.editingUserId));
  $('userWelcomeEmailBtn').addEventListener('click', () => handleWelcomeEmail(state.editingUserId));
  $('userDeleteFromDrawerBtn').addEventListener('click', () => handleDeleteUser(state.editingUserId));

  // Modals
  $('createPaperForm').addEventListener('submit', handleCreatePaper);
  $('confirmAcceptBtn').addEventListener('click', () => settleConfirm(true));
  $('modalBackdrop').addEventListener('click', () => {
    if (!$('confirmModal').hidden) settleConfirm(false);
    else if (!$('createPaperModal').hidden) closeModal('createPaperModal');
  });

  // Settings
  $('featuredForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('featuredPaperSelect').value;
    const p = state.papers.find(item => item.id === id);
    try {
      await setFeaturedPaper(id, p?.title || '');
    } catch (err) {
      if (isPermissionError(err)) {
        setRulesWarning('Saving settings/site requires publishing the updated firestore.rules.');
      }
      showToast('Failed to save featured article: ' + (err.message || err), 'danger');
    }
  });
  $('clearFeaturedBtn').addEventListener('click', async () => {
    try {
      await setFeaturedPaper('', '');
    } catch (err) {
      showToast('Failed to clear featured article: ' + (err.message || err), 'danger');
    }
  });
  $('runDiagnosticsBtn').addEventListener('click', () => runDiagnostics(true));
  $('copyRulesBtn').addEventListener('click', () => copyText(FIRESTORE_RULES_SNIPPET, 'Firestore rules'));

  // Exports
  $('exportPapersCsvBtn').addEventListener('click', exportPapersCsv);
  $('exportPapersCsvSettingsBtn').addEventListener('click', exportPapersCsv);
  $('exportUsersCsvBtn').addEventListener('click', exportUsersCsv);
  $('exportUsersCsvSettingsBtn').addEventListener('click', exportUsersCsv);
  $('exportAllJsonBtn').addEventListener('click', exportAllJson);

  // Escape key closes topmost overlay
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('confirmModal').hidden) settleConfirm(false);
    else if (!$('createPaperModal').hidden) closeModal('createPaperModal');
    else if (!$('paperDrawer').hidden || !$('userDrawer').hidden) closeAllDrawers();
    else closeMobileSidebar();
  });
}

bindEvents();
watchAuth(evaluateUser);
