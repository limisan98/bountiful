-- 034: a supervisor can mark a checklist item / room as done (or in progress) FOR any custodian, including ghost (placeholder) accounts, or clear the mark.
-- Used by the long-press card ("Mark as done by ...").
create or replace function public.supervisor_mark_weekly(p_week date, p_item text, p_user uuid, p_status text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_supervisor() then raise exception 'Only a supervisor can do this.'; end if;
  if p_status is not null and p_status not in ('doing', 'done') then raise exception 'bad status'; end if;
  if p_status is null then
    delete from public.weekly_checks where week = p_week and item = p_item;
    return;
  end if;
  if not exists (select 1 from public.profiles p join public.roles r on r.id = p.role where p.id = p_user and p.active and r.department = 'custodian') then raise exception 'not allowed'; end if;
  insert into public.weekly_checks (week, item, status, user_id, started_at, done_at)
  values (p_week, p_item, p_status, p_user, now(), case when p_status = 'done' then now() end)
  on conflict (week, item) do update set
    status = excluded.status, user_id = excluded.user_id,
    started_at = coalesce(public.weekly_checks.started_at, excluded.started_at),
    done_at = case when excluded.status = 'done' then now() else null end,
    updated_at = now();
end $$;
revoke execute on function public.supervisor_mark_weekly(date, text, uuid, text) from public, anon;
grant execute on function public.supervisor_mark_weekly(date, text, uuid, text) to authenticated;
