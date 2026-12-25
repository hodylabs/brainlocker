// The Worker's own passkey pages: behind an invite link, before connecting an AI tool, and /setup (src/passkeys/pages.ts).

(function () {
  const form = document.getElementById('passkey-form')
  const button = form.querySelector('button')
  const error = document.getElementById('passkey-error')
  const says = document.documentElement.lang === 'it'
    ? ['Questo browser non può usare le passkey. Apri questa pagina in un browser aggiornato.', 'Nessuna passkey usata. Riprova quando vuoi.', 'Questo dispositivo ha già una passkey per questo account.', 'Non ha funzionato. Riprova.']
    : ['This browser cannot use passkeys. Open this page in an up to date browser.', 'No passkey was used. Try again when you are ready.', 'This device already has a passkey for this account.', 'That did not work. Try again.']
  if (!passkeysSupported()) {
    button.disabled = true
    error.textContent = says[0]
    return
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    button.disabled = true
    error.textContent = ''
    try {
      if (form.dataset.step === 'invite') {
        await createPasskey({ invite: new URLSearchParams(window.location.search).get('invite') })
        window.location.replace('/')
        return
      }
      if (form.dataset.step === 'setup') {
        const others = document.getElementById('setup-end-others')
        const made = await createPasskeyWithCode(document.getElementById('setup-code').value.trim(), !!others && others.checked)
        document.getElementById('setup-start').remove()
        const done = document.getElementById('setup-done')
        document.getElementById('setup-key-missing').hidden = made.keyMissing !== true
        document.getElementById('setup-delete-code').hidden = made.deleteCode !== true
        document.getElementById('setup-open').addEventListener('click', openSignedIn)
        done.hidden = false
        done.querySelector('h1').focus()
        return
      }
      document.getElementById('passkey-response').value = JSON.stringify(await askPasskey())
      form.submit()
    } catch (e) {
      button.disabled = false
      error.textContent =
        e.name === 'NotAllowedError' ? says[1]
          : e.name === 'InvalidStateError' ? says[2]
            : (e.name === 'Error' && e.message) || says[3]
    }
  })
  /**
   * Goes on once the new sign-in counts. That is at once, except where single sign-on was required until now: Cloudflare
   * may still read the old rule for about a minute, and the dashboard would ask this person to sign in.
   */
  async function openSignedIn() {
    this.disabled = true
    for (let tries = 0; tries < 30; tries++) {
      const res = await fetch(`${window.location.origin}/team/me`, { headers: { 'X-SB-Session': '1' }, signal: AbortSignal.timeout(5000) }).catch(() => null)
      if (!res || res.status !== 401) break
      document.getElementById('setup-wait').textContent = 'Opening. This can take a minute.'
      await new Promise((next) => setTimeout(next, 3000))
    }
    this.disabled = false
    window.location.assign('/')
  }
  // Back from the next page, this one may return just as it was left.
  window.addEventListener('pageshow', () => { button.disabled = false })
})()
