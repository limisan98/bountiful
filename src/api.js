import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { state } from './store.js';
import { combineStats, weeklyDay } from './mystats.js';

// The connection to Supabase (the database). `supabase` comes from assets/vendor/supabase.js
export const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const ok = ({ data, error }) => { if (error) throw error; return data; };
const rpc = async (name, args) => { const { error } = await sb.rpc(name, args); if (error) throw error; };

// After a "safe door" (rpc) runs, read the task and its report back so the screen can update.
async function fresh(id) {
  const [a, r] = await Promise.all([
    sb.from('assignments').select('*').eq('id', id).single(),
    sb.from('assignment_reports').select('*').eq('assignment_id', id).maybeSingle(),
  ]);
  return { assignment: ok(a), report: ok(r) };
}

// Every call to the database goes through here, so there is one place to look.
// (demo.js has a pretend copy of all of these, used by the ?demo= previews.)
const real = {
  // ---- invitations (supervisors) ----
  async listAllowlist() { return ok(await sb.from('allowlist').select('*').order('created_at')); },
  async addPerson({ email, full_name, role }) { ok(await sb.from('allowlist').insert({ email, full_name, role })); },
  async updateInvite(email, patch) { ok(await sb.from('allowlist').update(patch).eq('email', email)); },
  async removeInvite(email) { ok(await sb.from('allowlist').delete().eq('email', email).is('claimed_by', null)); },
  async adminUpdateMember(id, role, active) { await rpc('admin_update_member', { p_id: id, p_role: role, p_active: active }); },

  // ---- people and roles ----
  async loadProfiles() { return ok(await sb.from('profiles').select('id,display_name,avatar_url,role,active,created_at,can_assign,assign_until,is_ghost')); },
  async updateMyProfile(patch) {
    return ok(await sb.from('profiles').update(patch).eq('id', state.session.user.id)
      .select('id,display_name,avatar_url,role,active,created_at,can_assign,assign_until,is_ghost').single());
  },
  async uploadAvatar(blob) {
    const uid = state.session.user.id;
    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
    const path = `${uid}/${Date.now()}.${ext}`;
    const up = await sb.storage.from('avatars').upload(path, blob, { contentType: blob.type, cacheControl: '31536000' });
    if (up.error) throw up.error;
    const { data } = sb.storage.from('avatars').getPublicUrl(path);
    const old = await sb.storage.from('avatars').list(uid);
    if (old.data) {
      const stale = old.data.map((f) => `${uid}/${f.name}`).filter((p) => p !== path);
      if (stale.length) await sb.storage.from('avatars').remove(stale);
    }
    return data.publicUrl;
  },
  // Translate what people wrote (DeepL, through the "translate" edge function; every text is translated once and cached)
  async translate(texts, target) {
    const { data, error } = await sb.functions.invoke('translate', { body: { texts, target } });
    if (error) throw error;
    return data; // { results: [{ text, source }] } or { error }
  },
  // the supervisor lets a custodian hand out tasks (until a date, or until switched off)
  async setAssignDelegate(id, on, until) { await rpc('set_assign_delegate', { p_id: id, p_on: on, p_until: on && until ? until : null }); },
  async changePassword(password) { ok(await sb.auth.updateUser({ password })); },
  async saveNotifPrefs(notif) { ok(await sb.auth.updateUser({ data: { notif } })); },
  async savePushSubscription(endpoint, p256dh, auth, lang) { await rpc('save_push_subscription', { p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth, p_lang: lang }); },
  async dropPushSubscription(endpoint) { await rpc('drop_push_subscription', { p_endpoint: endpoint }); },
  async saveLanguage(lang) { ok(await sb.auth.updateUser({ data: { lang } })); },
  async loadSettings() { return Object.fromEntries(ok(await sb.from('app_settings').select('*')).map((r) => [r.key, r.value])); },
  async loadRoles() { return ok(await sb.from('roles').select('*').order('sort')); },
  async updateRole(id, patch) { return ok(await sb.from('roles').update(patch).eq('id', id).select().single()); },

  // ---- areas and tasks ----
  async loadAreas() { return ok(await sb.from('areas').select('*').order('sort')); },
  async loadGuestRooms() { return ok(await sb.from('guest_rooms').select('*').order('sort')); },
  async requestRoomCleaning(day, flow, rooms, note) { return ok(await sb.rpc('request_room_cleaning', { p_day: day, p_flow: flow, p_rooms: rooms, p_note: note || '' })); },
  async loadPresets() { return ok(await sb.from('task_presets').select('*')); },
  async loadTasks() { return ok(await sb.from('tasks').select('*').order('created_at')); },
  async saveTask(task) {
    const { id, ...rest } = task;
    if (id) return ok(await sb.from('tasks').update(rest).eq('id', id).select().single());
    return ok(await sb.from('tasks').insert(rest).select().single());
  },

  // ---- assignments ----
  async loadAssignments(from, to) { return ok(await sb.from('assignments').select('*').gte('day', from).lte('day', to).order('start_time')); },
  async loadReports(from, to) {
    const rows = ok(await sb.from('assignment_reports').select('*, assignments!inner(day)').gte('assignments.day', from).lte('assignments.day', to));
    return rows.map(({ assignments, ...r }) => r);
  },
  async saveAssignments(rows) { return ok(await sb.from('assignments').insert(rows).select()); },
  async updateAssignment(id, patch) { return ok(await sb.from('assignments').update(patch).eq('id', id).select().single()); },
  async deleteAssignment(id) { ok(await sb.from('assignments').delete().eq('id', id)); },
  async deleteFutureAssignments(taskId, fromDay) {
    return ok(await sb.from('assignments').delete().eq('task_id', taskId).gte('day', fromDay).eq('status', 'todo').select('id'));
  },
  async startAssignment(id) { await rpc('start_assignment', { p_id: id }); return fresh(id); },
  async setSteps(id, steps) { await rpc('set_assignment_steps', { p_id: id, p_steps: steps }); return fresh(id); },
  async completeAssignment(id, minutes, comment, delay) {
    await rpc('complete_assignment', { p_id: id, p_minutes: minutes, p_comment: comment, p_delay: delay });
    return fresh(id);
  },
  async reopenAssignment(id) { await rpc('reopen_assignment', { p_id: id }); return fresh(id); },
  async loadMyStats(since) {
    const me = state.session.user.id;
    const rows = ok(await sb.from('assignment_reports').select('minutes_spent, assignments!inner(day, assignee, kind, title)')
      .eq('assignments.assignee', me).gte('assignments.day', since));
    const from = new Date(since + 'T00:00:00'); from.setDate(from.getDate() - 7); // a week starts on Monday, before the first day
    const wkFrom = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
    const ticks = ok(await sb.from('weekly_checks').select('week, item, started_at, done_at').eq('user_id', me).eq('status', 'done').gte('week', wkFrom));
    return combineStats(rows.map((r) => ({ day: r.assignments.day, minutes: r.minutes_spent, room: r.assignments.kind === 'room' ? r.assignments.title : '' })), ticks.filter((r) => weeklyDay(r.week, r.item) >= since));
  },

  // ---- chat ----
  async loadMessages(channel, before, limit = 60) {
    let q = sb.from('messages').select('*').eq('channel', channel).order('created_at', { ascending: false }).limit(limit);
    if (before) q = q.lt('created_at', before);
    return ok(await q);
  },
  async loadRecentMessages(limit = 300) { return ok(await sb.from('messages').select('*').order('created_at', { ascending: false }).limit(limit)); },
  async sendMessage(channel, body) { return ok(await sb.from('messages').insert({ channel, body }).select().single()); },
  async deleteMessage(id) { ok(await sb.from('messages').delete().eq('id', id)); },

  // ---- automatic reports (supervisors) ----
  async loadDigests() {
    return ok(await sb.from('custodian_reports').select('*').order('period_end', { ascending: false }).order('created_at', { ascending: false }).limit(150));
  },

  // ---- task invitations between custodians ----
  async loadInvites(since) { return ok(await sb.from('task_invites').select('*').gte('created_at', since)); },
  async inviteToTask(assignmentId, to, note) {
    const { data, error } = await sb.rpc('invite_to_task', { p_assignment: assignmentId, p_to: to, p_note: note || '' });
    if (error) throw error;
    const [i, m] = await Promise.all([sb.from('task_invites').select('*').eq('id', data).single(), sb.from('messages').select('*').eq('invite_id', data).single()]);
    return { invite: ok(i), message: ok(m) };
  },
  async answerInvite(id, accept) {
    const { data, error } = await sb.rpc('answer_invite', { p_id: id, p_accept: accept });
    if (error) throw error;
    const i = ok(await sb.from('task_invites').select('*').eq('id', id).single());
    const a = ok(await sb.from('assignments').select('*').eq('id', i.assignment_id).maybeSingle());
    return { result: data, invite: i, assignment: a };
  },
  async cancelInvite(id) { await rpc('cancel_invite', { p_id: id }); return ok(await sb.from('task_invites').select('*').eq('id', id).single()); },

  // ---- meeting requests ----
  async loadMeetings(since) { return ok(await sb.from('meeting_requests').select('*').gte('day', since).order('day').order('start_time')); },
  async requestMeeting(supervisor, day, time, topic) {
    const { data, error } = await sb.rpc('request_meeting', { p_supervisor: supervisor, p_day: day, p_time: time, p_topic: topic });
    if (error) throw error;
    return ok(await sb.from('meeting_requests').select('*').eq('id', data).single());
  },
  async answerMeeting(id, accept, reply) {
    await rpc('answer_meeting', { p_id: id, p_accept: accept, p_reply: reply || '' });
    return ok(await sb.from('meeting_requests').select('*').eq('id', id).single());
  },
  async cancelMeeting(id) { await rpc('cancel_meeting', { p_id: id }); return ok(await sb.from('meeting_requests').select('*').eq('id', id).single()); },

  // ---- rooms (they are tasks now: Reception asks, the supervisor gives them out) ----
  async requestRooms(day, rooms, note) { return ok(await sb.rpc('request_rooms', { p_day: day, p_rooms: rooms, p_note: note || '' })); },
  async editRoomRequest(id, title, day, note) {
    await rpc('edit_room_request', { p_id: id, p_title: title, p_day: day, p_note: note });
    return ok(await sb.from('assignments').select('*').eq('id', id).single());
  },
  async renotifyAssignment(id) { await rpc('renotify_assignment', { p_id: id }); },

  // ---- comments on a task ----
  async loadComments(assignmentId) { return ok(await sb.from('assignment_comments').select('*').eq('assignment_id', assignmentId).order('created_at')); },
  async addComment(assignmentId, body) { return ok(await sb.from('assignment_comments').insert({ assignment_id: assignmentId, body }).select().single()); },
  async deleteComment(id) { ok(await sb.from('assignment_comments').delete().eq('id', id)); },

  // ---- shifts, contracts, the shift plan ----
  async loadShifts() { return ok(await sb.from('shifts').select('*').order('sort')); },
  async loadContracts() { return ok(await sb.from('staff_contracts').select('*')); },
  async loadShiftPlan(from, to) { return ok(await sb.from('shift_plan').select('*').gte('day', from).lte('day', to)); },
  async setShift(user, day, shiftId) {
    if (!shiftId) { ok(await sb.from('shift_plan').delete().eq('user_id', user).eq('day', day)); return null; }
    return ok(await sb.from('shift_plan').upsert({ user_id: user, day, shift_id: shiftId }, { onConflict: 'user_id,day' }).select().single());
  },
  async setShifts(rows) { return ok(await sb.from('shift_plan').upsert(rows, { onConflict: 'user_id,day' }).select()); },
  async setContract(user, minutes) { await rpc('set_contract', { p_user: user, p_minutes: minutes }); },
  async allocateWaiting(day, ids) {
    const { data, error } = await sb.rpc('allocate_waiting', { p_day: day, p_ids: ids || null, p_only_auto: false });
    if (error) throw error;
    return data;
  },

  // ---- handover logbook ----
  async loadLogbook(from, to) { return ok(await sb.from('logbook_entries').select('*').gte('day', from).lte('day', to).order('created_at')); },
  async addLogEntry(row) { return ok(await sb.from('logbook_entries').insert(row).select().single()); },
  async resolveLog(id, done) {
    await rpc('resolve_logbook', { p_id: id, p_done: done });
    return ok(await sb.from('logbook_entries').select('*').eq('id', id).single());
  },
  // ---- weekly checklist (who is doing / finished each item) ----
  async loadWeekly(week) { return ok(await sb.from('weekly_checks').select('*').eq('week', week)); },
  async assignWeekly(week, item, userId) { await rpc('assign_weekly_check', { p_week: week, p_item: item, p_user: userId || null }); },
  async supervisorMarkWeekly(week, item, userId, status) { await rpc('supervisor_mark_weekly', { p_week: week, p_item: item, p_user: userId || null, p_status: status || null }); },
  async setWeekly(week, item, status) { await rpc('set_weekly_check', { p_week: week, p_item: item, p_status: status }); },
  // ---- notes on guest rooms ----
  async loadRoomNotes(from, to) { let q = sb.from('room_notes').select('*').gte('day', from).order('created_at'); if (to) q = q.lte('day', to); return ok(await q); },
  async addRoomNote(row) { return ok(await sb.from('room_notes').insert(row).select().single()); },
  async deleteRoomNote(id) { ok(await sb.from('room_notes').delete().eq('id', id)); },
  async deleteLogEntry(id) { ok(await sb.from('logbook_entries').delete().eq('id', id)); },

  // ---- live updates: `handler(table, eventType, newRow, oldRow)` ----
  subscribe(handler) {
    const ch = sb.channel('bountiful-live');
    ['profiles', 'roles', 'areas', 'tasks', 'assignments', 'assignment_reports', 'messages', 'assignment_comments', 'custodian_reports', 'task_invites', 'meeting_requests', 'shift_plan', 'staff_contracts', 'logbook_entries', 'weekly_checks', 'room_notes'].forEach((table) => {
      ch.on('postgres_changes', { event: '*', schema: 'public', table }, (p) => handler(table, p.eventType, p.new, p.old));
    });
    ch.subscribe();
    return () => sb.removeChannel(ch);
  },
};

// "Demo mode" swaps these for pretend versions (see demo.js) so the design can be previewed.
let demo = null;
export function useDemoApi(impl) { demo = impl; }

export const api = new Proxy(real, {
  get: (target, key) => (demo && demo[key] ? demo[key] : target[key]),
});
