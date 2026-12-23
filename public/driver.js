// Driver phone screen (Tyler 2026-12-23). Every press is kept on the phone until the server
// says it's saved, each with its own token, so a repeat after a lost signal is done once.
// "Saved" shows only after the server answers.
(function () {
  var KEY = 'hpcm-driver-queue';
  var bar = document.getElementById('drv-sync');
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { return []; } }
  function store(q) { localStorage.setItem(KEY, JSON.stringify(q)); }
  function token() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, function () { return (Math.random() * 16 | 0).toString(16); });
  }
  function show() {
    var q = load();
    if (!bar) return;
    bar.className = 'drv-sync' + (q.length ? ' waiting' : '');
    bar.textContent = q.length ? q.length + ' not saved yet' + (navigator.onLine === false ? ' (no signal). They\'ll send when you\'re back in signal.' : '. Sending…') : 'All saved.';
  }
  var busy = false;
  function send() {
    if (busy) return;
    var q = load();
    if (!q.length) { show(); return; }
    busy = true; show();
    var item = q[0];
    fetch('/driver/api/shipments/' + item.id, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item.body) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }); })
      .then(function (r) {
        var q2 = load(); q2.shift(); store(q2); busy = false;
        if (!r.ok) { alert('Not saved: ' + (r.j.error || 'problem') + '\n(' + item.label + ')'); show(); return; }
        if (!q2.length) location.reload(); else send();
      })
      .catch(function () { busy = false; show(); setTimeout(send, 15000); });
  }
  function queue(id, label, body) {
    body.token = token();
    var q = load(); q.push({ id: id, label: label, body: body }); store(q); send();
  }
  // Keep what the driver typed if the page reloads.
  document.querySelectorAll('.drv-recipient, .drv-note').forEach(function (inp) {
    var k = 'hpcm-drv-' + inp.className + '-' + inp.closest('.drv-stop').dataset.id;
    inp.value = localStorage.getItem(k) || '';
    inp.addEventListener('input', function () { localStorage.setItem(k, inp.value); });
  });
  document.querySelectorAll('.drv-scan').forEach(function (inp) {
    inp.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var code = inp.value.trim().toUpperCase(); inp.value = '';
      var box = inp.closest('.drv-stop').querySelector('.drv-b[value="' + code + '"]');
      if (!box) { alert(code + ' isn\'t on this stop. Check the label.'); return; }
      box.checked = true;
    });
  });
  document.querySelectorAll('.drv-photo').forEach(function (inp) {
    inp.addEventListener('change', function () {
      var stop = inp.closest('.drv-stop'); var f = inp.files[0]; if (!f) return;
      var t = token();
      bar.textContent = 'Saving photo…';
      var tryIt = function () {
        fetch('/shipments/' + stop.dataset.id + '/photos?kind=' + (stop.dataset.kind === 'pickup' ? 'pickup' : 'delivery'),
          { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': f.type || 'image/jpeg', 'X-Token': t }, body: f })
          .then(function (r) { if (!r.ok) throw new Error(); stop.dataset.photo = '1'; bar.textContent = 'Photo saved.'; })
          .catch(function () { bar.textContent = 'Photo not saved yet (no signal?). Retrying…'; setTimeout(tryIt, 15000); });
      };
      tryIt();
    });
  });
  document.querySelectorAll('.drv-do').forEach(function (b) {
    b.addEventListener('click', function () {
      var stop = b.closest('.drv-stop'); var id = stop.dataset.id; var a = b.dataset.action;
      var ticked = Array.prototype.map.call(stop.querySelectorAll('.drv-b:checked:not(:disabled)'), function (x) { return x.value; });
      var body = { action: a };
      if (a === 'load' || a === 'deliver') {
        if (!ticked.length) { alert('Tick or scan the bundles first.'); return; }
        body.codes = ticked;
      }
      if (a === 'complete') {
        var name = stop.querySelector('.drv-recipient').value.trim();
        var sig = stop.querySelector('canvas.sig');
        if (!name) { alert('Enter who took it.'); return; }
        if (!sig.dataset.signed && !stop.dataset.photo) { alert('Get a signature, or take a photo of where it was left.'); return; }
        if (ticked.length) queue(id, 'Delivered bundles', { action: 'deliver', codes: ticked });
        body.recipient_name = name;
        body.signature = sig.dataset.signed ? sig.toDataURL('image/png') : null;
      }
      if (a === 'exception' || a === 'fail') {
        body.kind = stop.querySelector('.drv-exc').value; body.note = stop.querySelector('.drv-note').value;
        if (a === 'fail' && !confirm('Bring this load back and mark it not delivered?')) return;
      }
      queue(id, b.textContent, body);
    });
  });
  window.addEventListener('online', send);
  show(); send();
})();
