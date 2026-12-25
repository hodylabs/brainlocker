fetch('/licenses.txt')
  .then((r) => (r.ok ? r.text() : Promise.reject()))
  .catch(() => 'The text could not be loaded. Open the plain text file above.')
  .then((text) => { document.getElementById('text').textContent = text })
