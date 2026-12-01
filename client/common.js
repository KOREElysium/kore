// shared pill nav, footer, CA bar, toasts, formatting
export const $ = (id) => document.getElementById(id), api = (p, d) => fetch(p, d ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d) } : undefined).then((r) => r.json());
export const usd = (v, dp = 2) => (Number(v) / 1e6).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
export const short = (h, n = 6) => (h ? h.slice(0, n) + '…' + h.slice(-4) : '');
export function toast(m, err) { const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.textContent = m; document.body.appendChild(t); setTimeout(() => t.remove(), 4200); }
export const copy = (v, what) => navigator.clipboard.writeText(v).then(() => toast((what || 'copied') + ' copied'));
// the K mark: a stem and two arms that never quite touch
let gid = 0;
export const MARK = (s = 22, flat) => { const id = 'kg' + gid++; return `<svg width="${s}" height="${s}" viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f2fffb"/><stop offset=".55" stop-color="#50e3c2"/><stop offset="1" stop-color="#97fce4"/></linearGradient></defs><g fill="${flat || `url(#${id})`}"><rect x="3.4" y="1.5" width="5.2" height="21" rx="2.6"/><rect x="12.3" y=".6" width="5.2" height="13.4" rx="2.6" transform="rotate(40 14.9 7.3)"/><rect x="12.3" y="10" width="5.2" height="13.4" rx="2.6" transform="rotate(-40 14.9 16.7)"/></g></svg>`; };
// rotating ring of text around the mark
export const BADGE = (s = 120, txt = 'PRIVATE DOLLAR · BACKED IN THE OPEN · ') => { const id = 'bdg' + gid++; return `<span class="badge" style="width:${s}px;height:${s}px"><svg class="spin" width="${s}" height="${s}" viewBox="0 0 100 100"><defs><path id="${id}" d="M50 50m-40 0a40 40 0 1 1 80 0a40 40 0 1 1-80 0"/></defs><text font-family="Geist Mono,monospace" font-size="7.6" letter-spacing="1.5" fill="currentColor"><textPath href="#${id}">${txt}</textPath></text></svg><span class="mk">${MARK(Math.round(s * 0.36))}</span></span>`; };
export const LANDING = [['/app', 'App'], ['/#lifecycle', 'How it works'], ['/#dark', 'Dark pool'], ['/#contracts', 'Contracts'], ['/#faq', 'FAQ'], ['/docs', 'Docs']];
export const APP = [['/', 'Home'], ['/app', 'App'], ['/docs', 'Docs']];
export const GH_ICO = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M12 .5a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.7 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .5Z"/></svg>';
export const X_ICO = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M18.9 1.2h3.7l-8 9.2 9.4 12.4h-7.4l-5.8-7.6-6.6 7.6H.5l8.6-9.8L.1 1.2h7.6l5.2 6.9 6-6.9Zm-1.3 19.4h2L6.5 3.3H4.3l13.3 17.3Z"/></svg>';
let cfgP; export const config = () => (cfgP ||= api('/api/config').catch(() => ({})));
export function chrome(links = APP, cta = ['/app', 'Open app']) {
  const h = document.createElement('header'); h.className = 'nav';
  h.innerHTML = `<a class="logo" href="/">${MARK(24)}<span>kore</span></a><nav>${links.map(([u, t]) => `<a href="${u}" class="${location.pathname === u ? 'on' : ''}">${t}</a>`).join('')}</nav><span class="soclinks"></span><a class="pbtn" href="${cta[0]}">${cta[1]}</a><button class="pbtn burger" aria-label="menu">Menu</button>`;
  document.body.prepend(h); h.querySelector('.burger').onclick = () => h.classList.toggle('open'); h.querySelectorAll('nav a').forEach((a) => (a.onclick = () => h.classList.remove('open')));
  const f = document.createElement('footer'); f.className = 'foot';
  f.innerHTML = `<div class="card"><div style="color:var(--fog)">${BADGE(132)}</div><div><a class="logo" href="/" style="font-size:30px">${MARK(32)}<span>kore</span></a>
    <div class="cols"><div><a href="/app">Mint kUSD</a><a href="/app#seal">Seal</a><a href="/app#claim">Claim a note</a><a href="/app#trade">Dark pool</a></div><div><a href="/#lifecycle">How it works</a><a href="/#contracts">Contracts</a><a href="/#faq">FAQ</a></div><div><a href="/docs">Documentation</a><a href="/docs#api">API</a><a href="/docs#risks">Risks</a></div><div class="extl"></div></div>
    <p class="fine">KORE is four contracts on Elysium: a vault that holds USDC 1:1 against kUSD, two ring-signature pools that hide who moves kUSD and HYPE, and a dark pool that trades them in sealed batches. None has an owner. Open source under MIT.</p></div></div>`;
  document.body.appendChild(f);
  config().then((c) => { const s = h.querySelector('.soclinks'), e = f.querySelector('.extl'); let a = '', b = '';
    if (c.gh) { a += `<a class="pbtn xbtn" href="${c.gh}" target="_blank" rel="noopener" aria-label="KORE source on GitHub">${GH_ICO}</a>`; b += `<a href="${c.gh}" target="_blank" rel="noopener">GitHub</a>`; }
    if (c.x) { a += `<a class="pbtn xbtn" href="${c.x}" target="_blank" rel="noopener" aria-label="KORE on X">${X_ICO}</a>`; b += `<a href="${c.x}" target="_blank" rel="noopener">X</a>`; }
    if (c.vault) b += `<a href="${c.explorer}/address/${c.vault}" target="_blank" rel="noopener">Vault on explorer</a>`;
    s.innerHTML = a; e.innerHTML = b; });
  return h;
}
export function caBar(el, mint) { if (!el) return; el.innerHTML = `<span class="cap">$KORE</span><code>${mint || 'launching on Elysium'}</code>`; el.title = mint ? 'Copy the $KORE contract address (Elysium)' : ''; el.onclick = () => mint && copy(mint, '$KORE address'); }
