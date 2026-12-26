export const OWNER_PASSWORD_KDF_ITERATIONS = 310000

function bytesToBase64Url(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4))
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

export function createOwnerPasswordSalt() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))
}

export async function deriveOwnerPasswordVerifier(password, salt, iterations = OWNER_PASSWORD_KDF_ITERATIONS) {
  const passwordKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const verifier = await crypto.subtle.deriveBits({
    name: 'PBKDF2',
    hash: 'SHA-256',
    salt: base64UrlToBytes(salt),
    iterations,
  }, passwordKey, 256)
  return bytesToBase64Url(new Uint8Array(verifier))
}
