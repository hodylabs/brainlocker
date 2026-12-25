/** Settings > General > About and source code: whose product this is, and the project it grew out of (licenses.html shows the notices in licenses.txt).
 * Whoever passes on a changed version points "Source code" to the code of that version. */
window.renderAboutCredits = function renderAboutCredits() {
  const root = document.getElementById("about-credits");
  if (!root) return;

  // The line that leads here.
  const line = document.getElementById("about-version");
  if (line) line.textContent = window.SB_PRODUCT_VERSION || '';

  const link = (href, name) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${name}</a>`;
  const source = "https://github.com/rahilp/second-brain-cloudflare";

  root.innerHTML = `
    <p class="about-credits-line">${t('menu.madeBy', { maker: link("https://hodylabs.com", "HodyLabs") })}</p>
    <p class="about-credits-line">${t('menu.grewFrom', {
      project: link(source, "Second Brain"),
      creator: link("https://github.com/rahilp", "Rahil Pirani"),
      contributors: link(`${source}/graphs/contributors`, escHtml(t('menu.contributors'))),
    })}</p>
    <p class="about-credits-line">${link("https://brainlocker.dev", escHtml(t('menu.website')))} · ${link("https://docs.brainlocker.dev", escHtml(t('menu.docs')))}</p>
    <p class="about-credits-line">Brain Locker License · ${link("https://github.com/hodylabs/brainlocker", escHtml(t('menu.sourceCode')))} · ${link("/licenses.html", escHtml(t('menu.licenses')))}</p>
    ${window.SB_PRODUCT_VERSION ? `<p class="about-credits-line">${escHtml(t('menu.version', { v: window.SB_PRODUCT_VERSION }))}</p>` : ''}
  `;
};
