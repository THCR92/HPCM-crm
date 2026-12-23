// Purchasing pages (Tyler 2026-12-23): one press per button, extra coil rows on receiving,
// file uploads for receipts and supplier documents, and PO line fields that fit the kind.
(function () {
  // A button marked data-once can't be pressed twice (the server also ignores a repeat receipt).
  document.addEventListener('submit', function (e) {
    var b = e.target.querySelector('[data-once]');
    if (!b) return;
    if (b.dataset.sent) { e.preventDefault(); return; }
    b.dataset.sent = '1';
    b.textContent = 'Saving…';
    setTimeout(function () { b.disabled = true; }, 0);
  });

  // Receiving: "Another coil" copies the coil row with the next row number, emptied.
  var next = 1;
  document.querySelectorAll('[data-add-row]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var box = btn.parentNode.querySelector('[data-rows]');
      var rows = box.querySelectorAll('[data-row]');
      var last = rows[rows.length - 1];
      var from = last.dataset.row;
      var to = String(Number(box.querySelector('[data-row]').dataset.row) + next++);
      var copy = last.cloneNode(true);
      copy.dataset.row = to;
      copy.querySelectorAll('input').forEach(function (i) {
        i.name = i.name.replace(new RegExp('_' + from + '$'), '_' + to);
        if (i.name === 'row') i.value = to;
        else if (i.type === 'checkbox') i.checked = false;
        else if (i.type !== 'hidden') i.value = '';
      });
      box.appendChild(copy);
      var f = copy.querySelector('input:not([type=hidden])');
      if (f) f.focus();
    });
  });

  // Uploads: a file picker with data-upload posts each file there, with the kind picked beside it.
  document.querySelectorAll('input[type=file][data-upload]').forEach(function (input) {
    input.addEventListener('change', async function () {
      var kindSel = input.parentNode.querySelector('[data-upload-kind]');
      var kind = kindSel ? kindSel.value : 'other';
      input.disabled = true;
      for (var i = 0; i < input.files.length; i++) {
        var f = input.files[i];
        var r = await fetch(input.dataset.upload + '?kind=' + encodeURIComponent(kind), {
          method: 'POST', body: f,
          headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(f.name) },
        });
        if (!r.ok) {
          var msg = 'That file didn\'t save.';
          try { msg = (await r.json()).error || msg; } catch (err) { /* keep */ }
          alert(msg);
        }
      }
      location.reload();
    });
  });

  // PO line form: show the boxes that fit the kind of line.
  document.querySelectorAll('.po-line-form').forEach(function (form) {
    var sel = form.querySelector('[data-kind]');
    function show() {
      var k = sel.value;
      var group = (k === 'coil' || k === 'slit_coil') ? 'coil' : k === 'flat_sheet' ? 'sheet' : 'stock';
      form.querySelectorAll('[data-for]').forEach(function (el) {
        el.style.display = el.dataset.for.split(' ').indexOf(group) >= 0 ? '' : 'none';
      });
    }
    sel.addEventListener('change', show);
    show();
  });
})();
