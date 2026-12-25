/**
 * Brain Locker — Browser Bookmarklet
 *
 * Setup:
 * 1. Replace YOUR_WORKER_URL with your Worker URL (e.g. brainlocker.yourname.workers.dev)
 * 2. Replace YOUR_KEY with a key for scripts. Make one in the dashboard under Settings, Backup, Keys for scripts,
 *    and tick only "Add and change notes" (write): the bookmark holds the key in plain text, and this one can
 *    save but never read.
 * 3. Create a new bookmark in your browser
 * 4. Paste the entire javascript: line below as the bookmark URL
 * 5. Click it on any page to save to your Brain Locker
 *
 * Usage:
 * - Click the bookmark with nothing selected → saves page title + URL
 * - Highlight text first → saves the selection + page title + URL
 */

// ─── Bookmarklet (minified — paste this as your bookmark URL) ─────────────────

javascript:(function(){
  const WORKER='https://YOUR_WORKER_URL/capture';
  const TOKEN='YOUR_KEY';
  const text=window.getSelection().toString().trim();
  const content=text?`${text}\n\n${document.title}\n${location.href}`:`${document.title}\n${location.href}`;
  fetch(WORKER,{method:'POST',headers:{'Authorization':`Bearer ${TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify({content,source:'browser',tags:['reading']})}).then(r=>r.json().catch(e=>{if(r.ok)throw e;return{}}).then(j=>{if(!r.ok)throw new Error(j.message||j.error||('HTTP '+r.status))})).then(()=>{const b=document.createElement('div');b.textContent='✓ Saved to brain';Object.assign(b.style,{position:'fixed',top:'20px',right:'20px',zIndex:'99999',background:'#1a1a1a',color:'#fff',padding:'10px 16px',borderRadius:'8px',fontSize:'14px'});document.body.appendChild(b);setTimeout(()=>b.remove(),2000)}).catch(e=>alert('Capture failed: '+e.message));
})();