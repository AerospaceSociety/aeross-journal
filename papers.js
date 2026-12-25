// papers.js
// Firestore metadata + Google Drive PDF storage via Google Apps Script bridge

import { db } from './firebase-config.js';
import {
  collection, addDoc, doc, getDoc, getDocs, updateDoc, deleteDoc,
  query, where, orderBy, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';
import { sanitizeText, isPdfMagicBytes } from './security.js';

const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20 MB per pwu.html submission guidelines
let APPS_SCRIPT_URL = '';
let APPS_SCRIPT_SECRET = '';

try {
  const config = await import('./config.js');
  APPS_SCRIPT_URL = config.APPS_SCRIPT_URL || '';
  APPS_SCRIPT_SECRET = config.APPS_SCRIPT_SECRET || '';
} catch (e) {
  console.warn('[papers.js] config.js not found or failed to load. Google Apps Script Drive integration is inactive.');
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Upload PDF to Google Drive via Apps Script Web App
async function uploadToDrive(file) {
  if (!APPS_SCRIPT_URL) {
    throw new Error('Google Apps Script bridge is not configured (missing APPS_SCRIPT_URL).');
  }
  const fileData = await fileToBase64(file);
  const res = await fetch(APPS_SCRIPT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      secret: APPS_SCRIPT_SECRET,
      fileName: file.name,
      mimeType: file.type || 'application/pdf',
      fileData
    })
  });
  const result = await res.json();
  if (result.error) throw new Error(result.error);
  return result; // { fileId, fileUrl, downloadUrl }
}

// submit.html: validate PDF, upload to Drive, then store document in Firestore
export async function submitPaper({ title, abstract, field, file, authorId, authorName, authorIds, authorNames }) {
  if (!file) throw new Error('Please attach a PDF file.');
  if (file.size > MAX_PDF_BYTES) {
    throw new Error('PDF exceeds the 20 MB maximum file size.');
  }
  const lowerName = String(file.name || '').toLowerCase();
  if ((file.type && file.type !== 'application/pdf') || !lowerName.endsWith('.pdf')) {
    throw new Error('Only PDF files (.pdf) are accepted.');
  }
  if (!(await isPdfMagicBytes(file))) {
    throw new Error('The selected file is not a valid PDF document.');
  }

  const cleanTitle = sanitizeText(title, 250);
  const cleanAbstract = sanitizeText(abstract, 10000);
  const cleanField = sanitizeText(field, 120) || 'Uncategorized';
  if (!cleanTitle) throw new Error('Paper title is required.');

  const { fileId, fileUrl, downloadUrl } = await uploadToDrive(file);

  const finalAuthorIds = Array.isArray(authorIds) && authorIds.length > 0
    ? [...new Set([authorId, ...authorIds].map(v => sanitizeText(v, 128)).filter(Boolean))].slice(0, 20)
    : [sanitizeText(authorId, 128)];

  const finalAuthorNames = Array.isArray(authorNames) && authorNames.length > 0
    ? authorNames.map(v => sanitizeText(v, 120)).filter(Boolean).slice(0, 20)
    : [sanitizeText(authorName, 120) || 'Anonymous'];

  return addDoc(collection(db, 'papers'), {
    title: cleanTitle,
    abstract: cleanAbstract,
    field: cleanField,
    authorIds: finalAuthorIds,
    authorNames: finalAuthorNames,
    fileId: sanitizeText(fileId, 128),
    fileUrl: sanitizeText(fileUrl, 500),
    downloadUrl: sanitizeText(downloadUrl, 500),
    accepted: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
}

// index.html: accepted papers, newest first
export async function getAcceptedPapers() {
  try {
    const q = query(
      collection(db, 'papers'),
      where('accepted', '==', true),
      orderBy('createdAt', 'desc')
    );
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn("Falling back to client-side sort for getAcceptedPapers:", err);
    const q = query(collection(db, 'papers'), where('accepted', '==', true));
    const snap = await getDocs(q);
    const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return list.sort((a, b) => {
      const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
      const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
      return tB - tA;
    });
  }
}

// search.html: accepted papers filtered by field
export async function getPapersByField(field) {
  try {
    const q = query(
      collection(db, 'papers'),
      where('accepted', '==', true),
      where('field', '==', field),
      orderBy('createdAt', 'desc')
    );
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn("Falling back to client-side sort for getPapersByField:", err);
    const q = query(
      collection(db, 'papers'),
      where('accepted', '==', true),
      where('field', '==', field)
    );
    const snap = await getDocs(q);
    const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return list.sort((a, b) => {
      const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
      const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
      return tB - tA;
    });
  }
}

// profile.html: papers where this user is listed as an author
export async function getPapersByAuthor(authorId, isOwnerOrEditor = false) {
  if (!authorId) return [];
  try {
    let q;
    if (isOwnerOrEditor) {
      q = query(
        collection(db, 'papers'),
        where('authorIds', 'array-contains', authorId)
      );
    } else {
      q = query(
        collection(db, 'papers'),
        where('accepted', '==', true),
        where('authorIds', 'array-contains', authorId)
      );
    }
    const snap = await getDocs(q);
    const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return list.sort((a, b) => {
      const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
      const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
      return tB - tA;
    });
  } catch (err) {
    console.warn("Falling back for getPapersByAuthor:", err);
    try {
      const q = query(collection(db, 'papers'), where('accepted', '==', true));
      const snap = await getDocs(q);
      const list = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(p => Array.isArray(p.authorIds) && p.authorIds.includes(authorId));
      return list.sort((a, b) => {
        const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
        const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
        return tB - tA;
      });
    } catch (e2) {
      console.error("Could not fetch papers by author:", e2);
      return [];
    }
  }
}

// paper.html: get single paper by id
export async function getPaper(id) {
  if (!id) return null;
  const snap = await getDoc(doc(db, 'papers', id));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

// approval.html: editor queue for pending papers
export async function getPendingPapers() {
  try {
    const q = query(
      collection(db, 'papers'),
      where('accepted', '==', false),
      orderBy('createdAt', 'desc')
    );
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn("Falling back to client-side sort for getPendingPapers:", err);
    const q = query(collection(db, 'papers'), where('accepted', '==', false));
    const snap = await getDocs(q);
    const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return list.sort((a, b) => {
      const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
      const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
      return tB - tA;
    });
  }
}

// approval.html: approve paper
export function approvePaper(id) {
  return updateDoc(doc(db, 'papers', id), { accepted: true, updatedAt: serverTimestamp() });
}

// approval.html: reject paper (deletes metadata record)
export function rejectPaper(id) {
  return deleteDoc(doc(db, 'papers', id));
}

// admin.html: fetch all papers (pending + accepted), newest first
export async function getAllPapers() {
  try {
    const q = query(collection(db, 'papers'), orderBy('createdAt', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn("Falling back to client-side sort for getAllPapers:", err);
    const snap = await getDocs(collection(db, 'papers'));
    const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return list.sort((a, b) => {
      const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
      const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
      return tB - tA;
    });
  }
}

// admin.html: update any paper fields (title, abstract, field, authors, URLs, accepted)
export function updatePaper(id, data) {
  return updateDoc(doc(db, 'papers', id), { ...data, updatedAt: serverTimestamp() });
}

// admin.html: create a paper metadata record directly (without Drive upload bridge)
export function createPaperRecord(data) {
  return addDoc(collection(db, 'papers'), {
    title: data.title || 'Untitled',
    abstract: data.abstract || '',
    field: data.field || 'Uncategorized',
    authorIds: Array.isArray(data.authorIds) ? data.authorIds : [],
    authorNames: Array.isArray(data.authorNames) ? data.authorNames : [],
    fileId: data.fileId || '',
    fileUrl: data.fileUrl || '',
    downloadUrl: data.downloadUrl || data.fileUrl || '',
    accepted: Boolean(data.accepted),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
}

// admin.html: delete paper metadata record
export function deletePaper(id) {
  return deleteDoc(doc(db, 'papers', id));
}

// approval.html (Editor Desk): fetch papers scoped strictly to assigned subject fields
// Uses chunked `in` queries (max 30 values per Firestore query) so security rules evaluate cleanly
export async function getPapersByFields(fields) {
  const unique = [...new Set((Array.isArray(fields) ? fields : []).map(f => sanitizeText(f, 120)).filter(Boolean))];
  if (unique.length === 0) return [];

  const byId = new Map();
  for (let i = 0; i < unique.length; i += 30) {
    const chunk = unique.slice(i, i + 30);
    const q = query(collection(db, 'papers'), where('field', 'in', chunk));
    const snap = await getDocs(q);
    snap.docs.forEach(d => byId.set(d.id, { id: d.id, ...d.data() }));
  }

  return [...byId.values()].sort((a, b) => {
    const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
    const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
    return tB - tA;
  });
}
