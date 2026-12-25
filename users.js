// users.js
import { db } from './firebase-config.js';
import {
  collection, doc, getDoc, getDocs, updateDoc, deleteDoc, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';

// profile.html / permissions check
export async function getUserProfile(uid) {
  if (!uid) return null;
  const snap = await getDoc(doc(db, 'users', uid));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

// profile.html update primary_field, etc.
export function updateUserProfile(uid, data) {
  return updateDoc(doc(db, 'users', uid), { ...data, updatedAt: serverTimestamp() });
}

// admin.html: fetch all registered user profiles
export async function getAllUsers() {
  const snap = await getDocs(collection(db, 'users'));
  const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  return list.sort((a, b) => {
    const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
    const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
    return tB - tA;
  });
}

// admin.html: delete Firestore user profile document (Firebase Auth login must be removed in Console)
export function deleteUserProfile(uid) {
  return deleteDoc(doc(db, 'users', uid));
}
