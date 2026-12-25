// security.js — Shared client-side XSS escaping, URL validation, and form checks

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function safeUrl(url) {
  if (!url) return '';
  const trimmed = String(url).trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {
    return '';
  }
  return '';
}

export function isValidOrcid(orcid) {
  return /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/i.test(String(orcid || '').trim());
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

export function sanitizeText(value, maxLen = 500) {
  return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, maxLen);
}

export function csvCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  return `"${str.replaceAll('"', '""')}"`;
}

// Verify the first 5 bytes of a Blob/File match the PDF header "%PDF-"
export async function isPdfMagicBytes(file) {
  if (!file || typeof file.slice !== 'function') return false;
  try {
    const buf = await file.slice(0, 5).arrayBuffer();
    const bytes = new Uint8Array(buf);
    return bytes.length === 5
      && bytes[0] === 0x25 // %
      && bytes[1] === 0x50 // P
      && bytes[2] === 0x44 // D
      && bytes[3] === 0x46 // F
      && bytes[4] === 0x2D; // -
  } catch {
    return false;
  }
}
