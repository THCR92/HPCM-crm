// Production schedule: drag a job onto a machine's day to put it in the first free time there.
// Every job also has a "Schedule…" form, so nothing needs a mouse.
(function () {
  let dragged = null;
  document.querySelectorAll('.sblock[draggable="true"]').forEach((el) => {
    el.addEventListener('dragstart', (e) => {
      dragged = el;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', el.dataset.wo);
    });
    el.addEventListener('dragend', () => { el.classList.remove('dragging'); dragged = null; });
  });
  const say = (msg, bad) => {
    let box = document.getElementById('sched-msg');
    if (!box) {
      box = document.createElement('div');
      box.id = 'sched-msg';
      box.setAttribute('role', 'status');
      document.querySelector('main').prepend(box);
    }
    box.className = bad ? 'alert' : 'notice';
    box.textContent = msg;
  };
  document.querySelectorAll('.scell').forEach((cell) => {
    cell.addEventListener('dragover', (e) => { if (dragged) { e.preventDefault(); cell.classList.add('drop'); } });
    cell.addEventListener('dragleave', () => cell.classList.remove('drop'));
    cell.addEventListener('drop', async (e) => {
      e.preventDefault();
      cell.classList.remove('drop');
      if (!dragged) return;
      const wo = dragged.dataset.wo;
      say('Saving…');
      try {
        const r = await fetch(`/schedule/work-orders/${wo}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ center_id: cell.dataset.center, date: cell.dataset.date, version: dragged.dataset.version }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { say(j.error || 'That didn\'t save. Try again.', true); return; }
        const back = document.getElementById('sched-back').value;
        location.href = back + (back.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(j.notice || 'Saved.');
      } catch (err) {
        say('That didn\'t save (no connection?). Try again.', true);
      }
    });
  });
  // One press per form: a second press while it's saving does nothing.
  document.querySelectorAll('form[method="post"]').forEach((f) => f.addEventListener('submit', () => {
    setTimeout(() => f.querySelectorAll('button').forEach((b) => { b.disabled = true; }), 0);
  }));
}());
