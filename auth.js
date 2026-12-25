// auth.js
// Firebase Auth & user profile initialization

import { auth, db } from './firebase-config.js';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  sendPasswordResetEmail
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js';
import {
  doc, setDoc, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';
import { sanitizeText, isValidEmail, isValidOrcid } from './security.js';

// signup: creates auth account and matching users/{uid} document
export async function signup({ email, password, username, name, birthdate, institution, orcid, primaryField }) {
  const cleanEmail = sanitizeText(email, 254).toLowerCase();
  const cleanName = sanitizeText(name, 120);
  const cleanInstitution = sanitizeText(institution, 200);
  const cleanOrcid = sanitizeText(orcid, 32).toUpperCase();
  const cleanField = sanitizeText(primaryField, 120);

  if (!isValidEmail(cleanEmail)) {
    throw new Error('Please enter a valid email address.');
  }
  if (!password || String(password).length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }
  if (cleanOrcid && !isValidOrcid(cleanOrcid)) {
    throw new Error('ORCID must follow the format 0000-0000-0000-0000.');
  }

  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);

  await setDoc(doc(db, 'users', cred.user.uid), {
    username: sanitizeText(username, 64) || cleanEmail.split('@')[0],
    name: cleanName,
    email: cleanEmail,
    birthdate: sanitizeText(birthdate, 32),
    institution: cleanInstitution,
    orcid: cleanOrcid,
    primary_field: cleanField,
    across: false,
    editor: false,
    chief_editor: false,
    aeross: false,
    admin: false,
    super_admin: false,
    verified: false,
    editor_fields: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });

  return cred.user;
}

// login
export function login(email, password) {
  return signInWithEmailAndPassword(auth, email, password).then(cred => cred.user);
}

// logout
export function logout() {
  return signOut(auth);
}

// password reset (Forgot Password)
export function resetPassword(email) {
  return sendPasswordResetEmail(auth, email);
}

// watch auth state
export function watchAuth(callback) {
  return onAuthStateChanged(auth, callback);
}
