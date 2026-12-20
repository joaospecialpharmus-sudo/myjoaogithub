const STORAGE_KEY = 'gegcamera-pair-token-v1';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isValidPairingToken(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return false;
  try {
    return atob(token.replace(/-/g, '+').replace(/_/g, '/') + '=').length === 32;
  } catch {
    return false;
  }
}

export function loadPairingToken(storage) {
  const token = storage.getItem(STORAGE_KEY);
  if (!token) return null;
  if (!isValidPairingToken(token)) {
    storage.removeItem(STORAGE_KEY);
    return null;
  }
  return token;
}

export function savePairingToken(storage, token) {
  if (!isValidPairingToken(token)) throw new TypeError('Credencial de pareamento inválida.');
  storage.setItem(STORAGE_KEY, token);
}

export function forgetPairingToken(storage) {
  storage.removeItem(STORAGE_KEY);
}
