// Loading, live updates and the small "selectors" the screens use. All database calls go through api.js.
import { api } from './api.js';
import { state, set } from './store.js';
import { addMonths, monthKey, lastOfMonth, toMin, timeKey, ymd, addDays, startOfWeek } from './time.js';
import { departmentOf, isSupervisor } from './roles.js';
import { trFor } from './translate.js';
import { t } from './i18n.js';
import { notifyLive } from './notify.js';
import { problem, ratioOf, byImportance } from './shifts.js';

const byId = (rows, key = 'id') => Object.fromEntries(rows.map((r) => [r[key], r]));
const months = new Set();

export function resetData() {
  months.clear();
  set({ roles: {}, areas: [], tasks: {}, presets: {}, guestRooms: [], assignments: {}, reports: {}, messages: {}, chatOpen: null, person: null, comments: {}, shifts: {}, shiftPlan: {}, contracts: {}, logbook: {}, roomNotes: {}, weekly: {}, digests: {}, invites: {}, meetings: {}, settings: {} });
}

// ---- loading ----
export async function loadCore() {
  const me = state.profile;
  const [roles, areas, tasks, presets, guestRooms, digests, invites, meetings, recent, settings, shifts, contracts, logs] = await Promise.all([
    api.loadRoles(), api.loadAreas(), api.loadTasks(), api.loadPresets().catch(() => []), api.loadGuestRooms().catch(() => []),
    isSupervisor(me) ? api.loadDigests() : [],
    departmentOf(me) === 'custodian' ? api.loadInvites(addDays(new Date(), -60).toISOString()) : [],
    api.loadMeetings(ymd(addDays(new Date(), -30))),
    inCrew(me) ? api.loadRecentMessages(300) : [],
    api.loadSettings().catch(() => ({})),
    api.loadShifts().catch(() => []),
    api.loadContracts().catch(() => []),
    inCrew(me) ? api.loadLogbook(ymd(addDays(new Date(), -7)), ymd(addDays(new Date(), 1))).catch(() => []) : [],
  ]);
  const messages = {};
  recent.forEach((m) => { (messages[m.channel] = messages[m.channel] || { list: [], more: true, loaded: false }).list.push(m); });
  Object.values(messages).forEach((c) => c.list.reverse());
  set({ roles: byId(roles), areas, tasks: byId(tasks), presets: byId(presets), guestRooms, digests: byId(digests), invites: byId(invites), meetings: byId(meetings), settings, messages, chatSeen: loadSeen(messages),
    shifts: byId(shifts), contracts: byId(contracts, 'user_id'), logbook: byId(logs) });
  const now = new Date();
  await Promise.all([monthKey(now), monthKey(addMonths(now, -1)), monthKey(addMonths(now, 1))].map(ensureMonth));
}

export async function ensureMonth(key) {
  if (months.has(key)) return;
  months.add(key);
  try {
    const from = key + '-01', to = lastOfMonth(key);
    const [a, r, sp] = await Promise.all([api.loadAssignments(from, to), api.loadReports(from, to), api.loadShiftPlan(from, to).catch(() => [])]);
    set({ assignments: { ...state.assignments, ...byId(a) }, reports: { ...state.reports, ...byId(r, 'assignment_id') }, shiftPlan: { ...state.shiftPlan, ...byId(sp) } });
  } catch (e) { months.delete(key); throw e; }
}

// ---- small helpers the screens use ----
export const task = (id) => state.tasks[id];
export const person = (id) => state.profiles[id];
export const assignmentsOn = (day) => Object.values(state.assignments)
  .filter((a) => a.day === day)
  .sort((x, y) => timeKey(x) - timeKey(y) || (x.created_at || '').localeCompare(y.created_at || ''));
export const areaOf = (id) => state.areas.find((a) => a.id === id);
export const areaName = (a) => (a ? a.name || t('area.' + a.key) : '');
export const activePeople = () => Object.values(state.profiles).filter((p) => p.active !== false);
export const inCrew = (p) => !!p && departmentOf(p) === 'custodian'; // the custodian team (supervisor included): the only people in the chat
export const dmChannel = (a, b) => 'dm:' + [a, b].sort().join(':');
export const dmPartner = (channel) => channel.slice(3).split(':').find((x) => x !== (state.profile && state.profile.id));
export function openDm(personId) {
  set({ person: null, chatOpen: dmChannel(state.profile.id, personId) });
  location.hash = '#/chat';
}

function putAssignment(a) { set({ assignments: { ...state.assignments, [a.id]: a } }); }
function dropAssignment(id) {
  const assignments = { ...state.assignments }, reports = { ...state.reports };
  delete assignments[id]; delete reports[id];
  set({ assignments, reports });
}
function putFresh(id, { assignment, report }) {
  const reports = { ...state.reports };
  if (report) reports[id] = report; else delete reports[id];
  set({ assignments: { ...state.assignments, [id]: assignment }, reports });
}

// ---- changes (each one asks the database, then updates the screen) ----
export async function planAssignments(rows) {
  const made = await api.saveAssignments(rows);
  set({ assignments: { ...state.assignments, ...byId(made) } });
  return made;
}
export async function editAssignment(id, patch) { const row = await api.updateAssignment(id, patch); putAssignment(row); return row; }
export async function removeAssignment(id) { await api.deleteAssignment(id); dropAssignment(id); }
export async function startAssignment(id) { putFresh(id, await api.startAssignment(id)); }
export async function saveSteps(id, steps) {
  const a = state.assignments[id]; // show the tick at once, then confirm
  putAssignment({ ...a, steps_done: steps });
  try { putFresh(id, await api.setSteps(id, steps)); } catch (e) { putAssignment(a); throw e; }
}
export async function finishAssignment(id, minutes, comment, delay) { putFresh(id, await api.completeAssignment(id, minutes, comment, delay)); }
export async function reopenAssignment(id) { putFresh(id, await api.reopenAssignment(id)); }
// One tap on a task row of the day's list, like a checklist line: not started -> in progress -> done -> back to not started.
// The colour changes at once; saving happens behind (and is undone if it fails). `minutesIfDone` = time to report when finishing.
export async function cycleTask(id, minutesIfDone) {
  const a = state.assignments[id];
  if (!a) return;
  const next = a.status === 'todo' ? 'doing' : a.status === 'doing' ? 'done' : 'todo';
  putAssignment({ ...a, status: next });
  try {
    if (next === 'doing') await startAssignment(id);
    else if (next === 'done') await finishAssignment(id, Math.max(1, minutesIfDone || 1), '', '');
    else await reopenAssignment(id);
  } catch (e) { putAssignment(a); throw e; }
}

export async function saveTask(t) {
  const row = await api.saveTask(t);
  set({ tasks: { ...state.tasks, [row.id]: row } });
  return row;
}
export async function archiveTask(id, fromDay) {
  const gone = await api.deleteFutureAssignments(id, fromDay);
  const row = await api.saveTask({ id, deleted: true });
  const assignments = { ...state.assignments };
  (gone || []).forEach((g) => delete assignments[g.id]);
  set({ tasks: { ...state.tasks, [id]: row }, assignments });
}
export async function saveRole(id, patch) {
  const row = await api.updateRole(id, patch);
  set({ roles: { ...state.roles, [id]: row } });
}

// ---- chat ----
const chat = (c) => state.messages[c] || { list: [], more: true, loaded: false };
const mergeMsgs = (old, more) => {
  const m = new Map(old.map((x) => [x.id, x]));
  more.forEach((x) => m.set(x.id, x));
  return [...m.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
};
// "Unread" counters: kept on this device only. A conversation I have never opened counts as read at first start.
const SEEN = 'bountiful.chatSeen';
function loadSeen(messages) {
  let seen = {};
  try { seen = JSON.parse(localStorage.getItem(SEEN) || '{}') || {}; } catch (_) { /* ignore */ }
  const now = new Date().toISOString();
  Object.keys(messages).forEach((c) => { if (!seen[c]) seen[c] = now; });
  return seen;
}
export function markSeen(channel) {
  const seen = { ...state.chatSeen, [channel]: new Date().toISOString() };
  set({ chatSeen: seen });
  try { localStorage.setItem(SEEN, JSON.stringify(seen)); } catch (_) { /* ignore */ }
}
export const unreadOf = (channel) => {
  const c = state.messages[channel];
  const me = state.profile && state.profile.id;
  const seen = state.chatSeen[channel] || '';
  return c ? c.list.filter((m) => m.sender !== me && m.created_at > seen).length : 0;
};
// The chat list: the general chat first, then the DMs, newest first
export function conversations() {
  const dms = Object.keys(state.messages).filter((c) => c.startsWith('dm:') && state.messages[c].list.length)
    .map((c) => ({ channel: c, last: state.messages[c].list[state.messages[c].list.length - 1] }))
    .sort((a, b) => b.last.created_at.localeCompare(a.last.created_at));
  const g = state.messages.general;
  return [{ channel: 'general', last: g && g.list.length ? g.list[g.list.length - 1] : null }, ...dms];
}

export async function loadMessages(channel, older = false) {
  const cur = chat(channel);
  const before = older && cur.list.length ? cur.list[0].created_at : null;
  const rows = await api.loadMessages(channel, before, 60);
  set({ messages: { ...state.messages, [channel]: { list: mergeMsgs(cur.list, rows), more: rows.length === 60, loaded: true } } });
}
export async function sendMessage(channel, body) {
  const row = await api.sendMessage(channel, body);
  const cur = chat(channel);
  set({ messages: { ...state.messages, [channel]: { ...cur, list: mergeMsgs(cur.list, [row]) } } });
}
export async function removeMessage(id) {
  await api.deleteMessage(id);
  dropMessage(id);
}
function dropMessage(id) {
  const next = {};
  for (const [c, v] of Object.entries(state.messages)) next[c] = { ...v, list: v.list.filter((m) => m.id !== id) };
  set({ messages: next });
}

// ---- task invitations (custodian to custodian, shown in the chat) ----
const putInvite = (i) => set({ invites: { ...state.invites, [i.id]: i } });
export async function sendInvite(assignmentId, to, note) {
  const { invite, message } = await api.inviteToTask(assignmentId, to, note);
  putInvite(invite);
  const cur = chat(message.channel);
  set({ messages: { ...state.messages, [message.channel]: { ...cur, list: mergeMsgs(cur.list, [message]) } } });
}
export async function answerInvite(id, accept) {
  const r = await api.answerInvite(id, accept);
  putInvite(r.invite);
  if (r.assignment) putAssignment(r.assignment);
  return r.result;
}
export async function cancelInvite(id) { putInvite(await api.cancelInvite(id)); }
export const inviteFor = (m) => (m.invite_id ? state.invites[m.invite_id] : null);

// ---- meeting requests ----
const putMeeting = (m) => set({ meetings: { ...state.meetings, [m.id]: m } });
export async function requestMeeting(supervisor, day, time, topic) { putMeeting(await api.requestMeeting(supervisor, day, time, topic)); }
export async function answerMeeting(id, accept, reply) { putMeeting(await api.answerMeeting(id, accept, reply)); }
export async function cancelMeeting(id) { putMeeting(await api.cancelMeeting(id)); }

// ---- the name of a planned task: "Room cleaning · 12" (rooms carry their room number in the title) ----
// ---- ready-made area checklists ("presets", supabase/014): one per area and cleaning depth ----
export const presetsOfArea = (areaId) => Object.values(state.presets).filter((p) => p.area_id === areaId && !p.key).sort((a, b) => a.level - b.level);
// named routines (supabase/017): only offered on their weekday (1 = Monday), e.g. the Temple interior blocks
export const routinesOfArea = (areaId, weekday) => Object.values(state.presets).filter((p) => p.area_id === areaId && p.key && (!p.weekday || p.weekday === weekday)).sort((a, b) => a.sort - b.sort);
export const routineName = (p) => (p.names && (p.names[state.lang] || p.names.en)) || p.key;
export const presetLang = (p) => (p.steps && p.steps[state.lang] ? state.lang : 'en');
export const presetSteps = (p) => (p.steps && p.steps[presetLang(p)]) || [];
export const presetName = (p) => p.key ? areaName(areaOf(p.area_id)) + ' · ' + routineName(p) : areaName(areaOf(p.area_id)) + ' · ' + t('preset.level' + p.level);
// The first time a preset is used it becomes a normal library task (so timers, goals, reports and shift rules just work).
// After that the same library task is used again. One per language, because the checklist is saved in the supervisor's language.
export async function taskForPreset(p) {
  const lang = presetLang(p);
  const have = Object.values(state.tasks).find((x) => x.preset_id === p.id && x.preset_lang === lang && !x.deleted);
  if (have) return have;
  const area = areaOf(p.area_id);
  return saveTask({
    name: presetName(p), description: '', icon: area.icon || 'sparkles', color: area.color, area_id: area.id,
    start_time: '07:00', end_time: '22:30', frequency: 'weekdays', weekdays: p.weekday ? [p.weekday] : [], steps: presetSteps(p).map((x) => ({ title: x.title, description: '' })),
    goal_minutes: p.goal_minutes, kind: 'task', priority: 'medium', auto: false, preset_id: p.id, preset_lang: lang,
  });
}

export const itemName = (a, raw) => {
  const tk = state.tasks[a.task_id];
  const name = tk ? (raw ? tk.name : trFor(tk.name, tk.created_by, tk.preset_lang)) : '';
  return name + (a.title ? (tk ? ' · ' : '') + a.title : '');
};

// Give planned tasks to people. One person: they take it over. Several people: each of them gets the task
// (or, with `share`, the tasks are shared out between them one by one). No people: take it back.
export async function giveTasks(ids, people, share) {
  const items = ids.map((id) => state.assignments[id]).filter((a) => a && a.status !== 'done');
  if (!people.length) {
    for (const a of items) await editAssignment(a.id, { assignee: null, status: 'todo', started_at: null, steps_done: [] });
    return { placed: items.length, skipped: 0 };
  }
  if (share && people.length > 1 && items.length > 1) {
    const r = await distribute(items.map((a) => a.id), people);
    return { placed: r.placed, skipped: r.left };
  }
  // everybody chosen gets the task: the first person takes the row, the others get a copy (only when the shift rules allow it)
  let placed = 0, skipped = 0;
  for (const a of items) {
    let first = true;
    for (const p of people) {
      if (problem(p, a.day, a, a.id)) { skipped += 1; continue; }
      if (first) {
        await editAssignment(a.id, a.assignee === p ? { assignee: p } : { assignee: p, status: 'todo', started_at: null, steps_done: [] });
        first = false;
      } else {
        await planAssignments([{ task_id: a.task_id, assignee: p, day: a.day, start_time: a.start_time, end_time: a.end_time, note: a.note, kind: a.kind, title: a.title, requested_by: a.requested_by }]);
      }
      placed += 1;
    }
  }
  return { placed, skipped };
}
export async function askRoomCleaning(day, flow, rooms, note) {
  const made = await api.requestRoomCleaning(day, flow, rooms, note);
  set({ assignments: { ...state.assignments, ...byId(made) } });
  return made;
}
export async function askRooms(day, rooms, note) {
  const made = await api.requestRooms(day, rooms, note);
  set({ assignments: { ...state.assignments, ...byId(made) } });
  return made;
}
export async function editRoomRequest(id, title, day, note) { putAssignment(await api.editRoomRequest(id, title, day, note)); }

// ---- comments on a task ----
export const commentsOf = (id) => state.comments[id] || null;
const mergeComments = (old, more) => {
  const m = new Map((old || []).map((x) => [x.id, x]));
  more.forEach((x) => m.set(x.id, x));
  return [...m.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
};
export async function loadComments(id) { set({ comments: { ...state.comments, [id]: mergeComments(state.comments[id], await api.loadComments(id)) } }); }
export async function addComment(id, body) {
  const row = await api.addComment(id, body);
  set({ comments: { ...state.comments, [id]: mergeComments(state.comments[id], [row]) } });
}
export async function removeComment(assignmentId, id) {
  await api.deleteComment(id);
  set({ comments: { ...state.comments, [assignmentId]: (state.comments[assignmentId] || []).filter((c) => c.id !== id) } });
}

// ---- shifts ----
export async function setShiftCell(user, day, shiftId) {
  const row = await api.setShift(user, day, shiftId);
  const shiftPlan = Object.fromEntries(Object.entries(state.shiftPlan).filter(([, p]) => !(p.user_id === user && p.day === day)));
  if (row) shiftPlan[row.id] = row;
  set({ shiftPlan });
}
export async function copyShiftWeek(fromMonday, days = 7) {
  // repeat last week's shifts on the same weekdays of the week after (keeps what is already planned there)
  const from = ymd(fromMonday), to = ymd(addDays(fromMonday, days - 1));
  const have = new Set(Object.values(state.shiftPlan).map((p) => p.user_id + p.day));
  const rows = Object.values(state.shiftPlan).filter((p) => p.day >= from && p.day <= to)
    .map((p) => ({ user_id: p.user_id, day: ymd(addDays(new Date(p.day + 'T00:00:00'), 7)), shift_id: p.shift_id }))
    .filter((r) => !have.has(r.user_id + r.day));
  if (!rows.length) return 0;
  const made = await api.setShifts(rows);
  set({ shiftPlan: { ...state.shiftPlan, ...byId(made) } });
  return made.length;
}
// Teams import: write many planned shifts at once. All together first; if the database refuses one, row by row so the rest still go in.
export async function importShiftPlan(rows) {
  let made = [];
  const failed = [];
  try { made = await api.setShifts(rows); }
  catch (_) {
    for (const r of rows) {
      try { made.push(...(await api.setShifts([r]))); } catch (ex) { failed.push({ row: r, error: ex }); }
    }
  }
  const replaced = new Set(made.map((m) => m.user_id + '|' + m.day));
  const shiftPlan = Object.fromEntries(Object.entries(state.shiftPlan).filter(([, p]) => !replaced.has(p.user_id + '|' + p.day)));
  made.forEach((m) => { shiftPlan[m.id] = m; });
  set({ shiftPlan });
  return { saved: made.length, failed };
}
export async function setContract(user, minutes) {
  await api.setContract(user, minutes);
  const today = ymd(new Date());
  const shiftPlan = Object.fromEntries(Object.entries(state.shiftPlan).filter(([, p]) => {
    if (p.user_id !== user || p.day < today) return true;
    const s = state.shifts[p.shift_id];
    return s && (s.kind === 'part') === (minutes === 240);
  }));
  set({ contracts: { ...state.contracts, [user]: { user_id: user, minutes } }, shiftPlan });
}

// Give a group of tasks to the people (who can take them) with the most room left: the most important first, never outside
// a shift and never over anyone's capacity. Returns how many were placed and how many are still waiting.
export async function distribute(ids, peopleIds) {
  const items = ids.map((id) => state.assignments[id]).filter((a) => a && a.status !== 'done').sort(byImportance);
  let placed = 0;
  for (const a of items) {
    const can = peopleIds.filter((p) => !problem(p, a.day, a, a.id))
      .sort((p, q) => ratioOf(p, a.day) - ratioOf(q, a.day) || (state.profiles[p].display_name || '').localeCompare(state.profiles[q].display_name || ''));
    if (!can.length) continue;
    const p = can[0];
    await editAssignment(a.id, a.assignee === p ? { assignee: p } : { assignee: p, status: 'todo', started_at: null, steps_done: [] });
    placed += 1;
  }
  return { placed, left: items.length - placed };
}
// The supervisor's "Give out the waiting tasks": the database does it (same rules as the shift guard)
export async function autoAllocate(day) {
  const placed = await api.allocateWaiting(day, null);
  const rows = await api.loadAssignments(day, day);
  set({ assignments: { ...state.assignments, ...byId(rows) } });
  return placed;
}

// ---- the weekly checklist: who is doing / has finished each item (shared by the custodian team) ----
export const weeklyKey = (week, item) => week + '|' + item;
export const weeklyOf = (week, item) => state.weekly[weeklyKey(week, item)] || null;
export async function ensureWeekly(week) {
  const rows = await api.loadWeekly(week);
  const weekly = Object.fromEntries(Object.entries(state.weekly).filter(([, r]) => r.week !== week));
  rows.forEach((r) => { weekly[weeklyKey(r.week, r.item)] = r; });
  set({ weekly });
}
// The supervisor gives a checklist item to a person (also for a day ahead); userId null = take the assignment away
export async function assignWeeklyItem(week, item, userId) {
  await api.assignWeekly(week, item, userId);
  const weekly = { ...state.weekly }, k = weeklyKey(week, item);
  if (!userId) { if (weekly[k] && weekly[k].status === 'assigned') delete weekly[k]; }
  else if (!weekly[k] || weekly[k].status === 'assigned') weekly[k] = { week, item, status: 'assigned', user_id: userId, updated_at: new Date().toISOString() };
  set({ weekly });
}
// A supervisor marks an item as done / in progress FOR somebody (also a placeholder account), or clears it (status null). Shown at once.
export async function supervisorMarkWeekly(week, item, userId, status) {
  const k = weeklyKey(week, item), before = state.weekly[k];
  const weekly = { ...state.weekly };
  if (!status) delete weekly[k];
  else { const now = new Date().toISOString(); weekly[k] = { week, item, status, user_id: userId, updated_at: now, started_at: (before && before.started_at) || now, done_at: status === 'done' ? now : null }; }
  set({ weekly });
  try { await api.supervisorMarkWeekly(week, item, userId, status); } catch (ex) {
    const back = { ...state.weekly };
    if (before) back[k] = before; else delete back[k];
    set({ weekly: back });
    throw ex;
  }
}
// status null = clear the item
export async function setWeeklyItem(week, item, status) {
  // show it at once, then save; if saving fails, put it back
  const k = weeklyKey(week, item), before = state.weekly[k];
  const weekly = { ...state.weekly };
  if (!status) delete weekly[k];
  else {
    const now = new Date().toISOString();
    weekly[k] = { week, item, status, user_id: (before && before.user_id) || state.profile.id, updated_at: now,
      started_at: status === 'doing' ? (before && before.started_at) || now : (before && before.started_at) || null, done_at: status === 'done' ? now : null };
  }
  set({ weekly });
  try { await api.setWeekly(week, item, status); } catch (ex) {
    const back = { ...state.weekly };
    if (before) back[k] = before; else delete back[k];
    set({ weekly: back });
    throw ex;
  }
}

// ---- notes on guest rooms (long-press a room number in the checklist) ----
// notes on a room or a checklist line (key "line:<item id>") only show on the day they were written; notes on a task of the day ("task:<id>") stay with that task
export const roomNotesOf = (room, onDay) => {
  const day = room.startsWith('task:') ? null : (onDay || ymd(new Date())); // room and line notes only show on the day they were written (today unless a day is given)
  return Object.values(state.roomNotes).filter((n) => n.kind !== 'vacant' && n.room === room && (!day || n.day === day)).sort((a, b) => a.created_at.localeCompare(b.created_at));
};
// a room marked "vacant" for a day (the guest left before check-out time): the row of the mark, or null
export const roomVacantOf = (room, day) => Object.values(state.roomNotes).find((n) => n.kind === 'vacant' && n.room === room && n.day === day) || null;
export async function setRoomVacant(room, day, on) {
  const cur = roomVacantOf(room, day);
  if (on && !cur) { const n = await api.addRoomNote({ room, day, body: 'vacant', kind: 'vacant' }); set({ roomNotes: { ...state.roomNotes, [n.id]: n } }); }
  if (!on && cur) await removeRoomNote(cur.id);
}
// default: the last 14 days (replaces what is loaded); with a range (a past week of the checklist): that range is added to what is loaded
export async function ensureRoomNotes(from, to) {
  if (from) { const rows = await api.loadRoomNotes(from, to); set({ roomNotes: { ...state.roomNotes, ...byId(rows) } }); return; }
  const rows = await api.loadRoomNotes(ymd(addDays(new Date(), -14)));
  set({ roomNotes: byId(rows) });
}
export async function addRoomNote(room, body) { const n = await api.addRoomNote({ room, day: ymd(new Date()), body }); set({ roomNotes: { ...state.roomNotes, [n.id]: n } }); }
export async function removeRoomNote(id) {
  await api.deleteRoomNote(id);
  const roomNotes = { ...state.roomNotes }; delete roomNotes[id]; set({ roomNotes });
}

// ---- the handover logbook ----
export const logbookOn = (day) => Object.values(state.logbook).filter((e) => e.day === day).sort((a, b) => a.created_at.localeCompare(b.created_at));
export async function ensureLogbook(from, to) {
  const rows = await api.loadLogbook(from, to);
  set({ logbook: { ...state.logbook, ...byId(rows) } });
}
export async function addLogEntry(row) { const e = await api.addLogEntry(row); set({ logbook: { ...state.logbook, [e.id]: e } }); }
export async function resolveLogEntry(id, done) { const e = await api.resolveLog(id, done); set({ logbook: { ...state.logbook, [e.id]: e } }); }
export async function removeLogEntry(id) {
  await api.deleteLogEntry(id);
  const logbook = { ...state.logbook }; delete logbook[id]; set({ logbook });
}

// Come back up to date (after the phone slept, or the connection dropped): reload what is on screen
let refreshing = false;
export async function refresh() {
  if (refreshing || !state.profile || state.demo) return;
  refreshing = true;
  try {
    const parts = await Promise.all([...months].map(async (k) => {
      const from = k + '-01', to = lastOfMonth(k);
      const [a, r, sp] = await Promise.all([api.loadAssignments(from, to), api.loadReports(from, to), api.loadShiftPlan(from, to).catch(() => [])]);
      return { a, r, sp };
    }));
    const assignments = {}, reports = {}, shiftPlan = {};
    parts.forEach((p) => { p.a.forEach((x) => { assignments[x.id] = x; }); p.r.forEach((x) => { reports[x.assignment_id] = x; }); p.sp.forEach((x) => { shiftPlan[x.id] = x; }); });
    const patch = { assignments, reports, shiftPlan, tasks: byId(await api.loadTasks()) };
    if (inCrew(state.profile)) {
      const logs = await api.loadLogbook(ymd(addDays(new Date(), -7)), ymd(addDays(new Date(), 1)));
      patch.logbook = { ...state.logbook, ...byId(logs) };
      try { patch.roomNotes = byId(await api.loadRoomNotes(ymd(addDays(new Date(), -14)))); } catch (_) { /* ignore */ }
      try { const wk = ymd(startOfWeek(new Date())); const rows = await api.loadWeekly(wk); patch.weekly = Object.fromEntries([...Object.entries(state.weekly).filter(([, r]) => r.week !== wk), ...rows.map((r) => [weeklyKey(r.week, r.item), r])]); } catch (_) { /* ignore */ }
    }
    set(patch);
  } catch (_) { /* try again next time */ } finally { refreshing = false; }
}

// ---- live updates from the database (other people's changes show up at once) ----
let stop = null;
export function startLive() {
  if (stop) return;
  stop = api.subscribe((table, type, row, old) => {
    const del = type === 'DELETE';
    try { notifyLive(table, type, row); } catch (_) { /* a notification problem must never break live updates */ }
    const rec = (del ? old : row) || {};
    const id = table === 'assignment_reports' ? rec.assignment_id : table === 'weekly_checks' ? weeklyKey(rec.week, rec.item) : rec.id; // the weekly checklist has no id column
    if (!id) return;
    if (table === 'profiles') {
      const profiles = { ...state.profiles };
      if (del) delete profiles[id]; else profiles[id] = row;
      const patch = { profiles };
      if (state.profile && state.profile.id === id && !del) patch.profile = row;
      set(patch);
    } else if (table === 'roles') {
      if (!del) set({ roles: { ...state.roles, [id]: row } });
    } else if (table === 'areas') {
      set({ areas: del ? state.areas.filter((a) => a.id !== id) : [...state.areas.filter((a) => a.id !== id), row].sort((a, b) => a.sort - b.sort) });
    } else if (table === 'tasks') {
      if (!del) set({ tasks: { ...state.tasks, [id]: row } });
    } else if (table === 'assignments') {
      if (del) dropAssignment(id); else if (months.has(row.day.slice(0, 7))) putAssignment(row);
    } else if (table === 'assignment_reports') {
      const reports = { ...state.reports };
      if (del) delete reports[id]; else reports[id] = row;
      set({ reports });
    } else if (table === 'custodian_reports') {
      const digests = { ...state.digests };
      if (del) delete digests[id]; else digests[id] = row;
      set({ digests });
    } else if (table === 'meeting_requests') {
      const meetings = { ...state.meetings };
      if (del) delete meetings[id]; else meetings[id] = row;
      set({ meetings });
    } else if (table === 'task_invites') {
      const invites = { ...state.invites };
      if (del) delete invites[id]; else invites[id] = row;
      set({ invites });
    } else if (table === 'assignment_comments') {
      const aid = rec.assignment_id;
      if (del) { if (aid && state.comments[aid]) set({ comments: { ...state.comments, [aid]: state.comments[aid].filter((c) => c.id !== id) } }); }
      else if (state.comments[aid]) set({ comments: { ...state.comments, [aid]: mergeComments(state.comments[aid], [row]) } });
    } else if (table === 'shift_plan') {
      const shiftPlan = { ...state.shiftPlan };
      if (del) delete shiftPlan[id]; else shiftPlan[id] = row;
      set({ shiftPlan });
    } else if (table === 'staff_contracts') {
      const contracts = { ...state.contracts };
      const uid = rec.user_id;
      if (del) { if (uid) delete contracts[uid]; } else contracts[uid] = row;
      set({ contracts });
    } else if (table === 'weekly_checks') {
      const weekly = { ...state.weekly };
      if (del) delete weekly[weeklyKey(rec.week, rec.item)]; else weekly[weeklyKey(row.week, row.item)] = row;
      set({ weekly });
    } else if (table === 'room_notes') {
      const roomNotes = { ...state.roomNotes };
      if (del) delete roomNotes[id]; else roomNotes[id] = row;
      set({ roomNotes });
    } else if (table === 'logbook_entries') {
      const logbook = { ...state.logbook };
      if (del) delete logbook[id]; else logbook[id] = row;
      set({ logbook });
    } else if (table === 'messages') {
      if (del) { dropMessage(id); return; }
      const cur = chat(row.channel);
      set({ messages: { ...state.messages, [row.channel]: { ...cur, list: mergeMsgs(cur.list, [row]) } } });
    }
  });
}
export function stopLive() { if (stop) { stop(); stop = null; } }
