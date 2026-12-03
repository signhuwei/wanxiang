// Only a confirmed creation request is retained. Never store the original message or a bearer token here.
const prefix = session => 'onex.cave-intent.v1.' + encodeURIComponent(session.tenant.id) + '.' + encodeURIComponent(session.user.id) + '.'
const bytesToText = bytes => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
const textToBytes = text => Uint8Array.from(atob(text), character => character.charCodeAt(0))

function records(storage, session) {
  const scope = prefix(session)
  return Object.keys(storage).filter(key => key.startsWith(scope))
}

async function cipherKey(session) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('OneX cave draft\n' + session.token))
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function saveCaveDraft(session, draft, signal) {
  const key = prefix(session) + draft.key
  const data = JSON.stringify(draft)
  if (!crypto.subtle) {
    // Plain HTTP deployments keep this request inside the current tab's login.
    sessionStorage.setItem(key, data)
    return
  }
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cipherKey(session), new TextEncoder().encode(data))
  if (signal.aborted) return
  localStorage.setItem(key, JSON.stringify({ iv: bytesToText(iv), data: bytesToText(new Uint8Array(encrypted)) }))
}

export async function pendingCaveDraft(session) {
  for (const key of records(sessionStorage, session)) {
    try { return JSON.parse(sessionStorage.getItem(key)) } catch { sessionStorage.removeItem(key) }
  }
  for (const key of records(localStorage, session)) {
    try {
      const record = JSON.parse(localStorage.getItem(key))
      const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: textToBytes(record.iv) }, await cipherKey(session), textToBytes(record.data))
      return JSON.parse(new TextDecoder().decode(raw))
    } catch { /* Another login cannot open this record. */ }
  }
}

export function dropCaveDraft(session, key) {
  for (const storage of [localStorage, sessionStorage]) {
    storage.removeItem(prefix(session) + key)
  }
}

export function clearCaveDrafts(session) {
  if (!session?.tenant?.id || !session?.user?.id) return
  for (const storage of [localStorage, sessionStorage]) {
    try { for (const key of records(storage, session)) storage.removeItem(key) } catch { /* Storage unavailable. */ }
  }
}
