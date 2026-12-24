'use strict';
(function () {
  const STALE_MS = 60 * 60 * 1000;
  const $ = (id) => document.getElementById(id);
  const n = (x) => Number(x).toLocaleString('en-US');
  const ago = (iso) => {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 90) return s + ' s ago';
    if (s < 5400) return Math.round(s / 60) + ' min ago';
    if (s < 172800) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' days ago';
  };
  const set = (id, text) => { $(id).textContent = text; };
  fetch('data/status.json?t=' + Date.now(), { cache: 'no-store' })
    .then((r) => { if (!r.ok) throw new Error('status.json: HTTP ' + r.status); return r.json(); })
    .then((s) => {
      const stale = Date.now() - Date.parse(s.checkedAt) > STALE_MS;
      const verdict = s.verdict === 'flagged' ? 'flagged' : stale ? 'stale' : s.verdict;
      const label = { clean: 'all clear', flagged: 'rule broken', error: 'check failed', stale: 'stale' }[verdict] || verdict;
      const pill = $('verdict');
      pill.textContent = label;
      pill.className = 'pill ' + verdict;
      set('scanned', n(s.scannedTo) + ' of ' + n(s.tip));
      const t = $('checked'); t.textContent = ago(s.checkedAt); t.title = s.checkedAt;
      set('sigs', n(s.blocks.signatures) + ' from ' + n(s.blocks.keys) + ' keys in ' + n(s.blocks.pqTxs) + ' transactions');
      set('mempool', s.mempool.checked ? n(s.mempool.txs) + ' transactions, ' + n(s.mempool.pqTxs) + ' with Bonsai inputs' : 'not read this run');
      set('flagged', s.flagged.keys === 0 ? 'none' : n(s.flagged.keys) + ' (counter: ' + n(s.flagged.nonCanonical) + ', signed twice: ' + n(s.flagged.signedTwice) + ')');
      set('server', s.server);
      const problems = [].concat(s.errors || [], s.unchecked || []);
      if (stale) problems.unshift('The last check is more than an hour old; the scheduled run may be delayed or failing.');
      if (problems.length) { const p = $('problems'); p.textContent = problems.join(' · '); p.hidden = false; }
    })
    .catch((e) => { const pill = $('verdict'); pill.textContent = 'no data'; pill.className = 'pill error'; const p = $('problems'); p.textContent = String(e.message || e); p.hidden = false; });
})();
