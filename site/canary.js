'use strict';
(function () {
  const STALE_MS = 12 * 60 * 60 * 1000, NU8 = 3685000;
  const $ = (id) => document.getElementById(id);
  const n = (x) => Number(x).toLocaleString('en-US');
  const ago = (iso) => {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 90) return s + ' s ago';
    if (s < 5400) return Math.round(s / 60) + ' min ago';
    if (s < 172800) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' days ago';
  };
  const text = (id, t) => { $(id).textContent = t; };
  const setState = (v) => { document.body.dataset.v = v; $('status').dataset.v = v; };
  const COPY = {
    clean: ['All clear', 'No Bonsai key has broken a signer rule.', 'all clear'],
    flagged: ['Rule broken', 'A key broke a signer rule. The wallet is being told privately first.', 'rule broken'],
    error: ['Check failed', 'The last run could not finish. The numbers below are from the last good scan.', 'check failed'],
    stale: ['Stale', 'The last check is more than 12 hours old.', 'stale'],
  };
  function show(s) {
    const at = Date.parse(s.checkedAt);
    const stale = !Number.isFinite(at) || Date.now() - at > STALE_MS;
    const v = s.verdict === 'flagged' ? 'flagged' : stale ? 'stale' : (s.verdict === 'clean' ? 'clean' : 'error');
    setState(v);
    const c = COPY[v];
    text('st-title', c[0]); text('st-sub', c[1]);
    if (v === 'error' && s.failingSince) text('st-sub', 'Failing since ' + ago(s.failingSince) + '. The numbers below are from the last good scan.');
    const beat = $('beat').querySelector('span'); beat.textContent = 'checked ' + ago(s.checkedAt); $('beat').title = s.checkedAt;
    text('n-sigs', n(s.blocks.signatures)); text('n-keys', n(s.blocks.keys)); text('n-flag', n(s.flagged.keys));
    const total = Math.max(1, s.tip - NU8 + 1), done = Math.max(0, s.scannedTo - NU8 + 1);
    text('scan-txt', n(s.scannedTo) + ' / ' + n(s.tip));
    $('scan-bar').style.width = Math.min(100, (done / total) * 100).toFixed(2) + '%';
    const mem = $('st-mem'); mem.textContent = '';
    if (s.mempool.checked) {
      mem.append('Mempool swept ' + ago(s.checkedAt) + ': ');
      const b = document.createElement('b'); b.textContent = n(s.mempool.txs) + ' transactions'; mem.append(b);
      mem.append(', ' + n(s.mempool.pqTxs) + ' with Bonsai inputs, ' + n(s.mempool.signatures) + ' new signatures.');
    } else mem.textContent = 'The mempool was not read this run.';
    const dot = $('card-dot'); dot.className = 'dot ' + v; text('card-state', c[2]);
    text('card-meta', n(s.blocks.signatures) + ' signatures · ' + n(s.blocks.keys) + ' keys · ' + n(s.blocks.pqTxs) + ' txs · via ' + s.server);
    const problems = [].concat(s.errors || [], s.unchecked || []);
    if (problems.length) { const p = $('st-problem'); p.textContent = problems.join(' · '); p.hidden = false; }
  }
  fetch('data/status.json?t=' + Date.now(), { cache: 'no-store' })
    .then((r) => { if (!r.ok) throw new Error('status.json: HTTP ' + r.status); return r.json(); })
    .then(show)
    .catch((e) => {
      setState('error'); text('st-title', 'No data'); text('st-sub', 'The status file could not be read.');
      const p = $('st-problem'); p.textContent = String(e.message || e); p.hidden = false;
      $('beat').querySelector('span').textContent = 'no data';
    });
})();
