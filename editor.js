// editor.js — AEROSS Journal Editor Desk (Level 1 Access Control)
// Subject Editors see pending approvals and papers strictly inside their assigned `editor_fields`.
// Chief Editors (`chief_editor: true` or `"all"` in `editor_fields`) and Super Admins see all subjects.

import { db } from './firebase-config.js';
import {
  collection, addDoc, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';
import { watchAuth, login, logout, resetPassword } from './auth.js';
import { getUserProfile } from './users.js';
import {
  getAllPapers, getPapersByFields, approvePaper as apiApprovePaper,
  updatePaper, deletePaper
} from './papers.js';
import { sendApprovalEmail, sendRejectionEmail } from './email.js';
import { escapeHtml, safeUrl } from './security.js';

const $ = (id) => document.getElementById(id);

const state = {
  user: null,
  profile: null,
  access: null, // { isSuperAdmin, isChief, isEditor, fields: [] }
  papers: [],
  tab: 'pending',
  search: '',
  fieldFilter: '',
  sort: 'newest',
  inspectPaperId: null
};

// ==================== ROLE HELPERS ====================

function computeAccess(profile) {
  if (!profile) {
    return { isSuperAdmin: false, isChief: false, isEditor: false, fields: [] };
  }
  const isSuperAdmin = profile.super_admin === true || profile.admin === true;
  const rawFields = Array.isArray(profile.editor_fields)
    ? profile.editor_fields.map(f => String(f || '').trim()).filter(Boolean)
    : [];
  const hasAllToken = rawFields.some(f => f.toLowerCase() === 'all');
  const isEditorFlag = profile.editor === true
    || profile.chief_editor === true
    || profile.across === true
    || profile.aeross === true;
  const isEditor = isSuperAdmin || isEditorFlag;
  const isChief = isSuperAdmin || (isEditor && (profile.chief_editor === true || hasAllToken));
  const fields = isChief ? ['all'] : rawFields.filter(f => f.toLowerCase() !== 'all');
  return { isSuperAdmin, isChief, isEditor, fields };
}

function toMillis(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatDate(ts) {
  const ms = toMillis(ts);
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric'
  });
}

function getNormalizedAuthors(paper) {
  if (!paper) return [];
  if (Array.isArray(paper.authorNames) && paper.authorNames.length > 0) {
    return paper.authorNames.map((name, i) => ({
      name: String(name || 'Unknown'),
      id: Array.isArray(paper.authorIds) ? String(paper.authorIds[i] || '') : ''
    }));
  }
  if (paper.authorName || paper.authorId) {
    return [{ name: String(paper.authorName || paper.authorId), id: String(paper.authorId || '') }];
  }
  return [];
}

async function getPrimaryAuthorContact(paper) {
  const authors = getNormalizedAuthors(paper);
  const first = authors[0];
  if (!first || !first.id) return null;
  try {
    const profile = await getUserProfile(first.id);
    if (profile && profile.email) {
      return { email: profile.email, name: profile.name || first.name || 'Author' };
    }
  } catch {
    return null;
  }
  return null;
}

function showToast(message, variant = 'default') {
  const el = document.createElement('div');
  el.className = `toast${variant === 'ok' ? ' toast--ok' : variant === 'danger' ? ' toast--danger' : ''}`;
  el.textContent = message;
  $('toastStack').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label} copied to clipboard.`, 'ok');
  } catch {
    showToast('Clipboard copy failed.', 'danger');
  }
}

async function logEditorAction(category, action, targetId, targetLabel, details = '') {
  try {
    await addDoc(collection(db, 'audit_logs'), {
      category,
      action,
      targetId: targetId || '',
      targetLabel: targetLabel || '',
      details: details || '',
      actorUid: state.user?.uid || '',
      actorName: state.profile?.name || state.user?.email || 'Editor',
      createdAt: serverTimestamp()
    });
  } catch (err) {
    console.warn('[editor] Could not append audit log:', err);
  }
}

// ==================== GATES & LOADING ====================

function showGate(gateId) {
  for (const id of ['authLoading', 'authLogin', 'authDenied', 'appShell']) {
    $(id).hidden = id !== gateId;
  }
}

async function evaluateUser(user) {
  state.user = user;
  if (!user) {
    state.profile = null;
    state.access = null;
    showGate('authLogin');
    return;
  }

  showGate('authLoading');
  try {
    const profile = await getUserProfile(user.uid);
    const access = computeAccess(profile);
    state.profile = profile;
    state.access = access;

    if (!access.isEditor) {
      $('deniedEmail').textContent = user.email || 'Unknown user';
      $('deniedUid').textContent = user.uid;
      showGate('authDenied');
      return;
    }

    $('editorAccountName').textContent = profile?.name || user.email || 'Editor';
    $('superAdminNavLink').hidden = !access.isSuperAdmin;

    if (access.isSuperAdmin) {
      $('editorAccountRole').textContent = 'Super Admin (all)';
      $('scopeBadge').textContent = 'Super Admin · All';
      $('scopeBadge').className = 'badge badge--ink';
      $('scopeSubtitle').textContent = 'Viewing all subjects (root access)';
    } else if (access.isChief) {
      $('editorAccountRole').textContent = 'Chief Editor (all)';
      $('scopeBadge').textContent = 'Chief Editor · All';
      $('scopeBadge').className = 'badge badge--gold';
      $('scopeSubtitle').textContent = 'Viewing pending approvals and papers across all subjects';
    } else {
      const count = access.fields.length;
      $('editorAccountRole').textContent = count ? `${count} subject${count === 1 ? '' : 's'}` : 'Unassigned';
      $('scopeBadge').textContent = count ? `Subject Editor (${count})` : 'No scope assigned';
      $('scopeBadge').className = count ? 'badge badge--gold' : 'badge badge--warn';
      $('scopeSubtitle').textContent = count
        ? `Scoped to: ${access.fields.join(', ')}`
        : 'Ask a Super Admin to assign your subject fields';
    }

    $('noScopeBanner').hidden = access.isChief || access.fields.length > 0;
    const chipsWrap = $('scopeChipsWrap');
    if (!access.isChief && access.fields.length > 0) {
      chipsWrap.innerHTML = `<span class="scope-chips__label">Assigned subjects:</span>`
        + access.fields.map(f => `<span class="badge badge--gold">${escapeHtml(f)}</span>`).join('');
      chipsWrap.hidden = false;
    } else {
      chipsWrap.hidden = true;
    }
    showGate('appShell');
    await loadScopedPapers();
  } catch (err) {
    console.error('[editor] Authorization check failed:', err);
    $('deniedEmail').textContent = user.email || 'Unknown user';
    $('deniedUid').textContent = user.uid;
    showGate('authDenied');
    showToast('Could not verify permissions: ' + (err.message || err), 'danger');
  }
}

async function loadScopedPapers() {
  $('errorBanner').hidden = true;
  const refreshBtn = $('refreshBtn');
  refreshBtn.disabled = true;

  try {
    if (state.access.isChief) {
      state.papers = await getAllPapers();
    } else if (state.access.fields.length > 0) {
      state.papers = await getPapersByFields(state.access.fields);
    } else {
      state.papers = [];
    }

    populateFieldFilter();
    render();
  } catch (err) {
    console.error('[editor] Failed to load papers:', err);
    $('errorBannerText').textContent = 'Failed to load papers in your scope: ' + (err.message || err);
    $('errorBanner').hidden = false;
  } finally {
    refreshBtn.disabled = false;
  }
}

function populateFieldFilter() {
  const select = $('paperFieldFilter');
  const prev = state.fieldFilter;
  const sourceFields = state.access.isChief
    ? [...new Set(state.papers.map(p => p.field).filter(Boolean))]
    : state.access.fields;
  const sorted = [...new Set(sourceFields)].sort();

  select.innerHTML = `<option value="">${state.access.isChief ? 'All subjects' : 'All assigned subjects'}</option>`
    + sorted.map(f => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('');

  if (prev && sorted.includes(prev)) select.value = prev;
  else {
    state.fieldFilter = '';
    select.value = '';
  }
}

// ==================== RENDERING ====================

function getFilteredPapers() {
  const q = state.search.trim().toLowerCase();
  let list = state.papers.filter(p => {
    if (state.tab === 'pending' && p.accepted === true) return false;
    if (state.tab === 'published' && p.accepted !== true) return false;
    if (state.fieldFilter && (p.field || '') !== state.fieldFilter) return false;
    if (q) {
      const authors = getNormalizedAuthors(p).map(a => `${a.name} ${a.id}`).join(' ');
      const hay = `${p.id} ${p.title || ''} ${p.abstract || ''} ${p.field || ''} ${authors}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  list = [...list];
  if (state.sort === 'oldest') list.sort((a, b) => toMillis(a.createdAt) - toMillis(b.createdAt));
  else if (state.sort === 'title') list.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
  else list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  return list;
}

function render() {
  const pendingCount = state.papers.filter(p => p.accepted !== true).length;
  const publishedCount = state.papers.length - pendingCount;

  const titleMap = {
    pending: 'Pending approvals',
    published: 'Published in scope',
    all: 'All papers in scope'
  };
  $('viewTitle').textContent = titleMap[state.tab] || 'Editor Desk';

  $('statPending').textContent = String(pendingCount);
  $('statPublished').textContent = String(publishedCount);
  $('statTotal').textContent = String(state.papers.length);

  if (state.access.isChief) {
    $('statScope').textContent = 'All';
    $('statScopeHint').textContent = state.access.isSuperAdmin ? 'Super Admin root access' : 'Chief Editor access';
  } else {
    $('statScope').textContent = String(state.access.fields.length);
    $('statScopeHint').textContent = state.access.fields.length ? 'Assigned subject fields' : 'No fields assigned';
  }

  $('navPendingBadge').textContent = String(pendingCount);
  $('navPendingBadge').hidden = pendingCount === 0;
  $('navPublishedCount').textContent = String(publishedCount);
  $('navAllCount').textContent = String(state.papers.length);
  $('tabCountPending').textContent = String(pendingCount);
  $('tabCountPublished').textContent = String(publishedCount);
  $('tabCountAll').textContent = String(state.papers.length);

  document.querySelectorAll('[data-tab]').forEach(el => {
    if (el.classList.contains('nav__item') || el.classList.contains('segmented__btn')) {
      el.classList.toggle('is-active', el.dataset.tab === state.tab);
    }
  });

  const filtered = getFilteredPapers();
  const tbody = $('papersTableBody');

  if (filtered.length === 0) {
    const emptyMsg = !state.access.isChief && state.access.fields.length === 0
      ? ['No subjects assigned', 'Once a Super Admin assigns your subject fields, matching submissions will appear here.']
      : state.tab === 'pending'
        ? ['Queue is clear', 'No pending submissions match your current filters.']
        : ['No matching papers', 'Try clearing your search or subject filter.'];
    tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state"><strong>${escapeHtml(emptyMsg[0])}</strong>${escapeHtml(emptyMsg[1])}</div></td></tr>`;
  } else {
    tbody.innerHTML = filtered.map(p => {
      const authors = getNormalizedAuthors(p).map(a => escapeHtml(a.name)).join(', ') || 'Unknown';
      const pdf = safeUrl(p.fileUrl || p.downloadUrl);
      const isPublished = p.accepted === true;
      return `
        <tr>
          <td class="cell-title-wrap">
            <button type="button" class="cell-primary" data-action="inspect" data-id="${escapeHtml(p.id)}">${escapeHtml(p.title || 'Untitled')}</button>
            <div class="cell-sub cell-mono">${escapeHtml(p.id)}</div>
          </td>
          <td>${authors}</td>
          <td><span class="badge">${escapeHtml(p.field || 'Uncategorized')}</span></td>
          <td><span class="badge ${isPublished ? 'badge--ok' : 'badge--warn'}">${isPublished ? 'Published' : 'Pending'}</span></td>
          <td class="cell-nowrap">${escapeHtml(formatDate(p.createdAt))}</td>
          <td class="col-actions">
            <div class="row-btns">
              ${pdf ? `<a href="${escapeHtml(pdf)}" target="_blank" rel="noopener noreferrer" class="btn btn--ghost btn--sm">PDF</a>` : ''}
              ${isPublished
                ? `<button type="button" class="btn btn--secondary btn--sm" data-action="unpublish" data-id="${escapeHtml(p.id)}">Unpublish</button>`
                : `<button type="button" class="btn btn--ok btn--sm" data-action="approve" data-id="${escapeHtml(p.id)}">Approve</button>`}
              <button type="button" class="btn btn--secondary btn--sm" data-action="inspect" data-id="${escapeHtml(p.id)}">Inspect</button>
              <button type="button" class="btn btn--danger btn--sm" data-action="reject" data-id="${escapeHtml(p.id)}">${isPublished ? 'Delete' : 'Reject'}</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  $('papersFooter').textContent = `Showing ${filtered.length} of ${state.papers.length} paper${state.papers.length === 1 ? '' : 's'} in your scope`;
}

// ==================== DRAWER & MODAL ====================

function openInspect(id) {
  const p = state.papers.find(item => item.id === id);
  if (!p) return;
  state.inspectPaperId = id;

  const isPublished = p.accepted === true;
  $('inspectId').textContent = p.id;
  $('inspectTitle').textContent = p.title || 'Untitled';
  const badge = $('inspectStatusBadge');
  badge.textContent = isPublished ? 'Published' : 'Pending';
  badge.className = `badge ${isPublished ? 'badge--ok' : 'badge--warn'}`;

  const authors = getNormalizedAuthors(p).map(a => a.name).join(', ') || 'Unknown';
  $('inspectMeta').innerHTML = [
    ['Subject', p.field || 'Uncategorized'],
    ['Authors', authors],
    ['Submitted', formatDate(p.createdAt)],
    ['Status', isPublished ? 'Published' : 'Pending review']
  ].map(([k, v]) => `<div class="diag-row"><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('');

  $('inspectAbstract').textContent = p.abstract || 'No abstract provided.';

  const pdfHref = safeUrl(p.fileUrl || p.downloadUrl);
  const pdfLink = $('inspectPdfLink');
  if (pdfHref) {
    pdfLink.href = pdfHref;
    pdfLink.hidden = false;
  } else {
    pdfLink.hidden = true;
  }
  $('inspectPageLink').href = `paper.html?id=${encodeURIComponent(p.id)}`;

  const toggleBtn = $('inspectToggleBtn');
  toggleBtn.textContent = isPublished ? 'Move to pending' : 'Approve & publish';
  toggleBtn.className = isPublished ? 'btn btn--secondary' : 'btn btn--ok';
  $('inspectRejectBtn').textContent = isPublished ? 'Delete paper' : 'Reject';

  $('drawerBackdrop').hidden = false;
  $('inspectDrawer').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeInspect() {
  state.inspectPaperId = null;
  $('inspectDrawer').hidden = true;
  $('drawerBackdrop').hidden = true;
  if ($('confirmModal').hidden) document.body.style.overflow = '';
}

let confirmResolver = null;
function confirmAction({ title, message, confirmLabel, dangerous = true, checkboxLabel = '', checkboxDefault = false }) {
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
    $('modalBackdrop').hidden = false;
    $('confirmModal').hidden = false;
    document.body.style.overflow = 'hidden';
    btn.focus();
  });
}

function settleConfirm(confirmed) {
  const checked = $('confirmCheckbox').checked;
  $('confirmModal').hidden = true;
  $('modalBackdrop').hidden = true;
  if ($('inspectDrawer').hidden) document.body.style.overflow = '';
  if (confirmResolver) {
    const r = confirmResolver;
    confirmResolver = null;
    r({ confirmed, checked });
  }
}

// ==================== PAPER ACTIONS ====================

async function handleApprove(id) {
  const p = state.papers.find(item => item.id === id);
  if (!p) return;

  const { confirmed, checked } = await confirmAction({
    title: 'Approve and publish paper',
    message: `"${p.title || 'Untitled'}" will become publicly visible on AEROSS Journal.`,
    confirmLabel: 'Publish paper',
    dangerous: false,
    checkboxLabel: 'Send approval email to primary author',
    checkboxDefault: true
  });
  if (!confirmed) return;

  try {
    await apiApprovePaper(id);
    p.accepted = true;
    await logEditorAction('paper', 'Paper approved', id, p.title || 'Untitled', `Subject: ${p.field || 'Uncategorized'}`);
    if (checked) {
      const contact = await getPrimaryAuthorContact(p);
      if (contact) {
        await sendApprovalEmail({ email: contact.email, name: contact.name, title: p.title, paperId: id });
        await logEditorAction('email', 'Approval email sent', id, p.title || 'Untitled', contact.email);
      }
    }
    showToast('Paper approved and published.', 'ok');
    closeInspect();
    render();
  } catch (err) {
    console.error('[editor] Approve failed:', err);
    showToast('Failed to approve paper: ' + (err.message || err), 'danger');
  }
}

async function handleUnpublish(id) {
  const p = state.papers.find(item => item.id === id);
  if (!p) return;
  try {
    await updatePaper(id, { accepted: false });
    p.accepted = false;
    await logEditorAction('paper', 'Paper unpublished', id, p.title || 'Untitled', `Subject: ${p.field || 'Uncategorized'}`);
    showToast('Paper moved back to pending.', 'ok');
    closeInspect();
    render();
  } catch (err) {
    console.error('[editor] Unpublish failed:', err);
    showToast('Failed to unpublish paper: ' + (err.message || err), 'danger');
  }
}

async function handleReject(id) {
  const p = state.papers.find(item => item.id === id);
  if (!p) return;
  const isPublished = p.accepted === true;

  const { confirmed, checked } = await confirmAction({
    title: isPublished ? 'Delete published paper' : 'Reject and delete paper',
    message: `Permanently removes "${p.title || 'Untitled'}" from Firestore. The PDF file in Google Drive is not deleted automatically.`,
    confirmLabel: isPublished ? 'Delete paper' : 'Reject & delete',
    dangerous: true,
    checkboxLabel: isPublished ? '' : 'Send rejection notice to primary author',
    checkboxDefault: !isPublished
  });
  if (!confirmed) return;

  try {
    await deletePaper(id);
    state.papers = state.papers.filter(item => item.id !== id);
    if (checked && !isPublished) {
      const contact = await getPrimaryAuthorContact(p);
      if (contact) {
        await sendRejectionEmail({ email: contact.email, name: contact.name, title: p.title });
        await logEditorAction('email', 'Rejection email sent', id, p.title || 'Untitled', contact.email);
      }
    }
    await logEditorAction('paper', isPublished ? 'Paper deleted' : 'Paper rejected', id, p.title || 'Untitled', `Subject: ${p.field || 'Uncategorized'}`);
    showToast(isPublished ? 'Paper deleted.' : 'Paper rejected and deleted.', 'ok');
    closeInspect();
    render();
  } catch (err) {
    console.error('[editor] Reject failed:', err);
    showToast('Failed to remove paper: ' + (err.message || err), 'danger');
  }
}

// ==================== EVENT WIRING ====================

function closeMobileSidebar() {
  $('sidebar').classList.remove('is-open');
  $('sidebarBackdrop').hidden = true;
}

function bindEvents() {
  $('editorLoginForm').addEventListener('submit', async (e) => {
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
      $('loginError').textContent = 'Enter your email address above first.';
      $('loginError').hidden = false;
      return;
    }
    try {
      await resetPassword(email);
      showToast('Password reset email sent if that account exists.', 'ok');
    } catch {
      showToast('Unable to send password reset email.', 'danger');
    }
  });

  $('copyDeniedUidBtn').addEventListener('click', () => copyText(state.user?.uid || '', 'UID'));
  $('deniedRetryBtn').addEventListener('click', () => evaluateUser(state.user));
  $('deniedLogoutBtn').addEventListener('click', () => logout());

  $('openSidebarBtn').addEventListener('click', () => {
    $('sidebar').classList.add('is-open');
    $('sidebarBackdrop').hidden = false;
  });
  $('closeSidebarBtn').addEventListener('click', closeMobileSidebar);
  $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);
  $('logoutBtn').addEventListener('click', () => logout());
  $('refreshBtn').addEventListener('click', () => loadScopedPapers());
  $('dismissErrorBtn').addEventListener('click', () => { $('errorBanner').hidden = true; });

  document.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      state.tab = tabBtn.dataset.tab;
      closeMobileSidebar();
      render();
      return;
    }
    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      const { action, id } = actionBtn.dataset;
      if (action === 'inspect') openInspect(id);
      else if (action === 'approve') handleApprove(id);
      else if (action === 'unpublish') handleUnpublish(id);
      else if (action === 'reject') handleReject(id);
      return;
    }
    if (e.target.closest('[data-close-confirm]')) {
      settleConfirm(false);
    }
  });

  $('paperSearch').addEventListener('input', (e) => {
    state.search = e.target.value;
    render();
  });
  $('paperFieldFilter').addEventListener('change', (e) => {
    state.fieldFilter = e.target.value;
    render();
  });
  $('paperSort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    render();
  });

  $('drawerBackdrop').addEventListener('click', closeInspect);
  $('closeInspectBtn').addEventListener('click', closeInspect);
  $('copyPaperIdBtn').addEventListener('click', () => copyText(state.inspectPaperId || '', 'Paper ID'));
  $('inspectToggleBtn').addEventListener('click', () => {
    const p = state.papers.find(item => item.id === state.inspectPaperId);
    if (!p) return;
    if (p.accepted === true) handleUnpublish(p.id);
    else handleApprove(p.id);
  });
  $('inspectRejectBtn').addEventListener('click', () => {
    if (state.inspectPaperId) handleReject(state.inspectPaperId);
  });

  $('confirmAcceptBtn').addEventListener('click', () => settleConfirm(true));
  $('modalBackdrop').addEventListener('click', () => settleConfirm(false));

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('confirmModal').hidden) settleConfirm(false);
    else if (!$('inspectDrawer').hidden) closeInspect();
    else closeMobileSidebar();
  });
}

bindEvents();
watchAuth(evaluateUser);
