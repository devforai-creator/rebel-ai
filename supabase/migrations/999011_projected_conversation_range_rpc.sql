-- Load an exact 1-based ordinal slice of active projected conversation messages
-- from chat_turns joined against existing messages rows in a single query.
-- Joining against messages guarantees that any turn pointer whose message row
-- does not exist (for example during a two-phase write) does not shift ordinals.

create or replace function public.get_projected_conversation_range(
  p_chat_id uuid,
  p_start_ordinal integer,
  p_end_ordinal integer
)
returns table (
  id uuid,
  role text,
  content text,
  chat_id uuid,
  user_id uuid,
  sequence bigint,
  model_used text,
  prompt_tokens integer,
  completion_tokens integer,
  latency_ms integer,
  error_code text,
  debug_info jsonb,
  content_en text,
  created_at timestamptz,
  turn_id uuid,
  variant_index integer,
  supersedes_message_id uuid,
  message_status text
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_start_ordinal integer;
  v_end_ordinal integer;
begin
  if p_chat_id is null then
    raise exception 'chat_id is required'
      using errcode = '22023';
  end if;

  if p_start_ordinal is null or p_end_ordinal is null then
    return;
  end if;

  v_start_ordinal := greatest(1, p_start_ordinal);
  v_end_ordinal := p_end_ordinal;

  if v_end_ordinal < v_start_ordinal then
    return;
  end if;

  return query
  with target_ids as (
    select
      m.id,
      t.turn_index,
      slot.slot_order
    from public.chat_turns as t
    cross join lateral (
      values
        (1, t.user_message_id, 'user'::text),
        (2, t.active_assistant_message_id, 'assistant'::text)
    ) as slot(slot_order, message_id, expected_role)
    inner join public.messages as m
      on m.id = slot.message_id
     and m.chat_id = p_chat_id
     and m.role = slot.expected_role
    where t.chat_id = p_chat_id
      and slot.message_id is not null
    order by t.turn_index asc, slot.slot_order asc
    limit (v_end_ordinal - v_start_ordinal + 1)
    offset (v_start_ordinal - 1)
  )
  select
    m.id,
    m.role,
    m.content,
    m.chat_id,
    m.user_id,
    m.sequence,
    m.model_used,
    m.prompt_tokens,
    m.completion_tokens,
    m.latency_ms,
    m.error_code,
    m.debug_info,
    m.content_en,
    m.created_at,
    m.turn_id,
    m.variant_index,
    m.supersedes_message_id,
    m.message_status
  from target_ids
  inner join public.messages as m
    on m.id = target_ids.id
  order by target_ids.turn_index asc, target_ids.slot_order asc;
end;
$$;

revoke all on function public.get_projected_conversation_range(uuid, integer, integer)
  from public, anon, authenticated, service_role;

grant execute on function public.get_projected_conversation_range(uuid, integer, integer)
  to authenticated, service_role;

comment on function public.get_projected_conversation_range(uuid, integer, integer) is
  'Returns an exact 1-based ordinal slice of active projected user/assistant messages for one chat using existing message rows.';

-- Count active projected user/assistant messages using the exact same
-- existing-message join semantics as get_projected_conversation_range.
create or replace function public.count_projected_conversation_messages(
  p_chat_id uuid,
  p_exclude_assistant_turn_id uuid default null
)
returns integer
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_chat_id is null then
    raise exception 'chat_id is required'
      using errcode = '22023';
  end if;

  select count(*)::integer
    into v_count
    from public.chat_turns as t
    cross join lateral (
      values
        (1, t.user_message_id, 'user'::text),
        (
          2,
          case
            when p_exclude_assistant_turn_id is not null and t.id = p_exclude_assistant_turn_id
              then null
            else t.active_assistant_message_id
          end,
          'assistant'::text
        )
    ) as slot(slot_order, message_id, expected_role)
    inner join public.messages as m
      on m.id = slot.message_id
     and m.chat_id = p_chat_id
     and m.role = slot.expected_role
   where t.chat_id = p_chat_id
     and slot.message_id is not null;

  return coalesce(v_count, 0);
end;
$$;

revoke all on function public.count_projected_conversation_messages(uuid, uuid)
  from public, anon, authenticated, service_role;

grant execute on function public.count_projected_conversation_messages(uuid, uuid)
  to authenticated, service_role;

comment on function public.count_projected_conversation_messages(uuid, uuid) is
  'Counts active projected user/assistant messages for one chat using existing message rows, optionally excluding one turn assistant.';
