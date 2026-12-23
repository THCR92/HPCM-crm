// Signature pads and shipment photo uploads (Tyler 2026-12-23, dispatch).
(function () {
  document.querySelectorAll('canvas.sig').forEach(function (c) {
    var ctx = c.getContext('2d');
    var drawing = false; var marked = false;
    ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.strokeStyle = '#111';
    function pos(e) {
      var r = c.getBoundingClientRect(); var p = e.touches ? e.touches[0] : e;
      return { x: (p.clientX - r.left) * (c.width / r.width), y: (p.clientY - r.top) * (c.height / r.height) };
    }
    function start(e) { drawing = true; var p = pos(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); e.preventDefault(); }
    function move(e) { if (!drawing) return; var p = pos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); marked = true; e.preventDefault(); }
    function end() { if (!drawing) return; drawing = false; save(); }
    function save() {
      var box = c.closest('form, .drv-finish');
      var input = box && box.querySelector('input[name=signature]');
      if (input) input.value = marked ? c.toDataURL('image/png') : '';
      c.dataset.signed = marked ? '1' : '';
    }
    c.addEventListener('mousedown', start); c.addEventListener('mousemove', move); window.addEventListener('mouseup', end);
    c.addEventListener('touchstart', start, { passive: false }); c.addEventListener('touchmove', move, { passive: false }); c.addEventListener('touchend', end);
    var clear = c.parentNode.querySelector('.sig-clear');
    if (clear) clear.addEventListener('click', function () { ctx.clearRect(0, 0, c.width, c.height); marked = false; save(); });
  });
  document.querySelectorAll('input.ship-photo').forEach(function (inp) {
    inp.addEventListener('change', function () {
      var files = Array.prototype.slice.call(inp.files); var left = files.length;
      if (!left) return;
      inp.parentNode.firstChild.textContent = 'Saving ' + left + '…';
      files.forEach(function (f) {
        fetch(inp.dataset.url, { method: 'POST', headers: { 'Content-Type': f.type || 'image/jpeg' }, body: f, credentials: 'same-origin' })
          .then(function (r) { if (!r.ok) throw new Error('not saved'); })
          .catch(function () { alert('A photo didn\'t save. Try again.'); })
          .then(function () { left -= 1; if (!left) location.reload(); });
      });
    });
  });
})();
