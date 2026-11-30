import { html, render, useState, useEffect, useRef } from '../../assets/vendor/htm-preact.js';
import { useStore, toast } from '../store.js';
import { t, friendlyError } from '../i18n.js';
import { Icon, Avatar } from '../ui.js';
import { isSupervisor } from '../roles.js';
import { fmt, parseYmd, todayYmd, ymd, startOfWeek, isoWeekday } from '../time.js';
import { crewPeople } from '../shifts.js';
import { trFor } from '../translate.js';
import { roomNotesOf, addRoomNote, removeRoomNote, roomVacantOf, setRoomVacant, weeklyOf, supervisorMarkWeekly } from '../data.js';

// Notes on a guest room. A small floating card over the page (no dark backdrop, the list stays visible and usable behind it).
// It is drawn into its own element on <body>, so it floats the same way wherever the room tile is.
let host = null;
export function openRoomNotes(room, title, day) {
  closeRoomNotes();
  host = document.createElement('div');
  host.className = 'rn-host';
  document.body.appendChild(host);
  render(html`<${RoomNotes} room=${room} title=${title} day=${day} key=${room} />`, host);
}
export function closeRoomNotes() {
  if (!host) return;
  render(null, host); host.remove(); host = null;
}

function RoomNotes({ room, title, day }) {
  const heading = title || t('rn.title', { room });
  const s = useStore();
  const me = s.profile;
  const notes = roomNotesOf(room, day);
  const past = !!day && day < todayYmd(); // a past day: notes can be read, not written
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const list = useRef(null);
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [notes.length]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') closeRoomNotes(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  // supervisor only: mark the room / line done FOR somebody (also a placeholder colleague), or clear the mark
  const sup = isSupervisor(me);
  const weekOf = day ? ymd(startOfWeek(parseYmd(day))) : null;
  const item = !day || room.startsWith('task:') ? null : room.startsWith('line:') ? room.slice(5) : `${isoWeekday(parseYmd(day))}.r.${room}`;
  const cur = item && weekOf ? weeklyOf(weekOf, item) : null;
  const markFor = (uid, status) => supervisorMarkWeekly(weekOf, item, uid, status).catch((ex) => toast(friendlyError(ex), 'bad'));
  const firstName = (p) => (p ? p.display_name.split(' ')[0] : '');
  const doneBox = sup && item ? html`<div class="rn-doneby">
    <span class="field-label">${t('rn.doneBy')}</span>
    <div class="rn-people">${crewPeople().map((p) => html`<button type="button" key=${p.id} class=${'req-person' + (cur && cur.status === 'done' && cur.user_id === p.id ? ' on' : '')} aria-pressed=${!!cur && cur.status === 'done' && cur.user_id === p.id} onClick=${() => markFor(p.id, 'done')}>
      <${Avatar} profile=${p} size=${26} ring=${false} /><span><b>${firstName(p)}</b></span></button>`)}</div>
    ${cur ? html`<button type="button" class="pick ghost" onClick=${() => markFor(null, null)}><${Icon} name="x" size=${14} />${t('rn.clearMark')}</button>` : null}
  </div>` : null;
  async function send(e) {
    e.preventDefault();
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    try { await addRoomNote(room, body); setText(''); } catch (ex) { toast(friendlyError(ex), 'bad'); }
    setBusy(false);
  }
  const when = (n) => fmt(parseYmd(n.day), { weekday: 'short', day: 'numeric', month: 'short' });
  return html`<section class="rn-panel" role="dialog" aria-label=${heading}>
    <header class="rn-head">
      <span class="rn-ic"><${Icon} name="message" size=${20} /></span>
      <b>${heading}</b>
      <button type="button" class="pick" aria-label=${t('common.close')} onClick=${closeRoomNotes}><${Icon} name="x" size=${16} /></button>
    </header>
    ${day && !past && !room.startsWith('line:') && !room.startsWith('task:') ? html`<button type="button" class=${'rn-vacant' + (roomVacantOf(room, day) ? ' on' : '')} aria-pressed=${!!roomVacantOf(room, day)}
      onClick=${() => setRoomVacant(room, day, !roomVacantOf(room, day)).catch((ex) => toast(friendlyError(ex), 'bad'))}>
      <${Icon} name=${roomVacantOf(room, day) ? 'circle-check' : 'key'} size=${20} /><span><b>${roomVacantOf(room, day) ? t('rn.vacantOn') : t('rn.vacant')}</b><small>${t('rn.vacantHint')}</small></span></button>` : null}
    ${doneBox}
    <div class="rn-list" ref=${list}>
      ${notes.length ? notes.map((n) => {
        const p = s.profiles[n.author];
        const mine = n.author === me.id;
        return html`<div class="rn-note" key=${n.id}>
          <${Avatar} profile=${p} name=${p ? p.display_name : ''} size=${28} ring=${false} />
          <div class="rn-body"><span class="rn-who"><b>${p ? p.display_name.split(' ')[0] : ''}</b> · ${when(n)}</span><p>${trFor(n.body, n.author)}</p></div>
          ${mine || isSupervisor(me) ? html`<button type="button" class="rn-del" aria-label=${t('common.remove')} onClick=${() => removeRoomNote(n.id).catch((ex) => toast(friendlyError(ex), 'bad'))}><${Icon} name="trash" size=${16} /></button>` : null}
        </div>`;
      }) : html`<p class="field-hint">${t('rn.empty')}</p>`}
    </div>
    ${past ? null : html`<form class="rn-form" onSubmit=${send}>
      <input type="text" value=${text} maxlength="1000" placeholder=${t('rn.placeholder')} aria-label=${t('rn.placeholder')} onInput=${(e) => setText(e.target.value)} />
      <button type="submit" class="rn-send" disabled=${!text.trim() || busy}><${Icon} name="check" size=${20} />${t('rn.send')}</button>
    </form>`}
  </section>`;
}
