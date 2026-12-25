// The theme picked in the app (public/js/theme.js keeps it in sb_theme), set before the first paint.
(() => {
  let theme = null
  try {
    theme = localStorage.getItem('sb_theme')
  } catch {}
  const system = matchMedia('(prefers-color-scheme: dark)')
  const apply = () => {
    document.documentElement.dataset.theme = theme === 'light' || theme === 'dark' ? theme : system.matches ? 'dark' : 'light'
  }
  apply()
  system.addEventListener('change', apply)
  // The help pages stay readable offline once one of them was opened. Without this they still work online.
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/help/sw.js').catch(() => {})
})()
