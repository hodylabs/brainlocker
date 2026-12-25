// Asking the browser for a passkey, shared by the dashboard and the sign-in pages the Worker writes
// (src/passkeys/pages.ts). It needs nothing else on the page. The Worker decides everything; this only carries.

function passkeysSupported() {
  const api = window.PublicKeyCredential
  return !!api && typeof api.parseCreationOptionsFromJSON === 'function' && typeof api.parseRequestOptionsFromJSON === 'function'
}

/** Always this page's own address: a passkey belongs to the host it was made on. Throws what the Worker said. A path with a slash in front is taken as it is. */
async function passkeyPost(path, body, headers) {
  const res = await fetch(`${window.location.origin}${path.startsWith('/') ? path : `/sign-in/passkey/${path}`}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-SB-Session': '1', ...headers },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || !data.ok) throw Object.assign(new Error((data && data.error) || ''), { code: data && data.code })
  return data
}

async function newCredential(options) {
  const made = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })
  return made.toJSON()
}

async function createPasskey({ invite, name, headers }) {
  const { options } = await passkeyPost('new', { invite }, headers)
  return passkeyPost('save', { invite, name, response: await newCredential(options) }, headers)
}

/** With the owner's one-time setup code, which goes in the body only. */
async function createPasskeyWithCode(code, endOthers) {
  const { options } = await passkeyPost('/setup/start', { code })
  return passkeyPost('/setup/finish', { code, response: await newCredential(options), endOthers })
}

/** What the passkey answered, for whoever asked: the dashboard, or an AI tool's request. */
async function askPasskey() {
  const { options } = await passkeyPost('start', {})
  const answer = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) })
  return answer.toJSON()
}
