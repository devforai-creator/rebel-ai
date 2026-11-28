begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(15);

create temporary table range_rpc_ids as
select
  gen_random_uuid() as owner_a,
  gen_random_uuid() as owner_b,
  gen_random_uuid() as card_a,
  gen_random_uuid() as chat_a,
  gen_random_uuid() as dangling_before_id,
  gen_random_uuid() as dangling_tail_id;
grant select on range_rpc_ids to authenticated, anon, service_role;

insert into auth.users (id, aud, role, email)
select owner_a, 'authenticated', 'authenticated', owner_a::text || '@range.test' from range_rpc_ids
union all
select owner_b, 'authenticated', 'authenticated', owner_b::text || '@range.test' from range_rpc_ids;

insert into public.profiles (id)
select owner_a from range_rpc_ids union all select owner_b from range_rpc_ids
on conflict do nothing;

insert into public.characters (id, user_id, name, system_prompt, visibility)
select card_a, owner_a, 'Range Test Card', 'Prompt', 'private'::public.character_visibility
from range_rpc_ids;

insert into public.chats (id, user_id, character_id)
select chat_a, owner_a, card_a from range_rpc_ids;

-- Seed 12 turns with:
-- - turn 1: u1, a1 (plus a standalone system message and a superseded assistant variant)
-- - turn 2: dangling user_message_id (no matching row in messages) + real a2
-- - turns 3..12: 10 user+assistant pairs (20 real messages)
-- - turn 13: in-flight tail two-phase write (dangling user_message_id)
-- Total real active projected messages = 23 (ordinals 1..23).
do $$
declare
  v_owner uuid;
  v_chat uuid;
  v_dangling_before uuid;
  v_dangling_tail uuid;
  v_turn_id uuid;
  v_user_id uuid;
  v_asst_id uuid;
  v_superseded_id uuid;
  i integer;
begin
  select owner_a, chat_a, dangling_before_id, dangling_tail_id
    into v_owner, v_chat, v_dangling_before, v_dangling_tail
    from range_rpc_ids;

  -- Standalone system message (must not affect ordinals)
  insert into public.messages (chat_id, user_id, role, content, message_status)
  values (v_chat, v_owner, 'system', 'sys-ignored', 'completed');

  -- Turn 1: real u1 + superseded variant + real a1
  v_turn_id := gen_random_uuid();
  v_user_id := gen_random_uuid();
  v_superseded_id := gen_random_uuid();
  v_asst_id := gen_random_uuid();
  insert into public.chat_turns (id, chat_id, user_id, turn_index, user_message_id, active_assistant_message_id)
  values (v_turn_id, v_chat, v_owner, 1, v_user_id, v_asst_id);
  insert into public.messages (id, chat_id, user_id, role, content, turn_id, variant_index, message_status)
  values
    (v_user_id, v_chat, v_owner, 'user', 'real-1', v_turn_id, null, 'completed'),
    (v_superseded_id, v_chat, v_owner, 'assistant', 'superseded-ignored', v_turn_id, 1, 'superseded'),
    (v_asst_id, v_chat, v_owner, 'assistant', 'real-2', v_turn_id, 2, 'completed');

  -- Turn 2: dangling user pointer (never inserted into messages) + real assistant (real-3)
  v_turn_id := gen_random_uuid();
  v_asst_id := gen_random_uuid();
  insert into public.chat_turns (id, chat_id, user_id, turn_index, user_message_id, active_assistant_message_id)
  values (v_turn_id, v_chat, v_owner, 2, v_dangling_before, v_asst_id);
  insert into public.messages (id, chat_id, user_id, role, content, turn_id, variant_index, message_status)
  values (v_asst_id, v_chat, v_owner, 'assistant', 'real-3', v_turn_id, 1, 'completed');

  -- Turns 3..12: 10 full turns -> real-4 through real-23
  for i in 1..10 loop
    v_turn_id := gen_random_uuid();
    v_user_id := gen_random_uuid();
    v_asst_id := gen_random_uuid();
    insert into public.chat_turns (id, chat_id, user_id, turn_index, user_message_id, active_assistant_message_id)
    values (v_turn_id, v_chat, v_owner, i + 2, v_user_id, v_asst_id);
    insert into public.messages (id, chat_id, user_id, role, content, turn_id, variant_index, message_status)
    values
      (v_user_id, v_chat, v_owner, 'user', 'real-' || (2 * i + 2)::text, v_turn_id, null, 'completed'),
      (v_asst_id, v_chat, v_owner, 'assistant', 'real-' || (2 * i + 3)::text, v_turn_id, 1, 'completed');
  end loop;

  -- Turn 13: in-flight tail two-phase write
  insert into public.chat_turns (chat_id, user_id, turn_index, user_message_id, active_assistant_message_id)
  values (v_chat, v_owner, 13, v_dangling_tail, null);
end;
$$;

-- 1. Service role reads exact 1..10 skipping dangling pointer in turn 2
select set_config('request.jwt.claim.role', 'service_role', true);
set local role service_role;

select is(
  (
    select array_agg(content)
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 1, 10)
  ),
  array['real-1', 'real-2', 'real-3', 'real-4', 'real-5', 'real-6', 'real-7', 'real-8', 'real-9', 'real-10'],
  'range 1..10 skips earlier dangling pointer, system rows, and superseded variants'
);

-- 2. Service role reads exact 11..20 with zero ordinal drift from earlier dangling pointer
select is(
  (
    select array_agg(content)
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 11, 20)
  ),
  array['real-11', 'real-12', 'real-13', 'real-14', 'real-15', 'real-16', 'real-17', 'real-18', 'real-19', 'real-20'],
  'range 11..20 does not drift when an earlier turn has a missing message row'
);

-- 3. Partial tail range 21..30 returns only the remaining 3 real messages (skips tail dangling pointer)
select is(
  (
    select array_agg(content)
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 21, 30)
  ),
  array['real-21', 'real-22', 'real-23'],
  'range 21..30 returns only existing tail messages'
);

-- 4. Empty/reversed bounds return 0 rows
select is(
  (
    select count(*)::int
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 15, 10)
  ),
  0,
  'reversed range returns empty result'
);

-- 5. Out-of-bounds range returns 0 rows
select is(
  (
    select count(*)::int
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 100, 110)
  ),
  0,
  'out-of-bounds range returns empty result'
);

-- 6. Authenticated owner can read own chat via security invoker RLS
reset role;
select set_config('request.jwt.claim.sub', owner_a::text, true),
       set_config('request.jwt.claim.role', 'authenticated', true)
from range_rpc_ids;
set local role authenticated;

select is(
  (
    select count(*)::int
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 11, 20)
  ),
  10,
  'authenticated owner can read own projected conversation range'
);

-- 7. Different authenticated user gets 0 rows (RLS enforced)
reset role;
select set_config('request.jwt.claim.sub', owner_b::text, true),
       set_config('request.jwt.claim.role', 'authenticated', true)
from range_rpc_ids;
set local role authenticated;

select is(
  (
    select count(*)::int
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 1, 10)
  ),
  0,
  'other authenticated user cannot read another owner chat range'
);

-- 8. Anon cannot execute the RPC
reset role;
select set_config('request.jwt.claim.role', 'anon', true);
set local role anon;

select throws_ok(
  $$select * from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 1, 10)$$,
  '42501',
  null,
  'anon role cannot execute get_projected_conversation_range'
);

-- 9. Explicit function privilege check
reset role;
select ok(
  not has_function_privilege('anon', 'public.get_projected_conversation_range(uuid, integer, integer)', 'execute')
  and has_function_privilege('authenticated', 'public.get_projected_conversation_range(uuid, integer, integer)', 'execute')
  and has_function_privilege('service_role', 'public.get_projected_conversation_range(uuid, integer, integer)', 'execute')
  and not has_function_privilege('anon', 'public.count_projected_conversation_messages(uuid, uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.count_projected_conversation_messages(uuid, uuid)', 'execute')
  and has_function_privilege('service_role', 'public.count_projected_conversation_messages(uuid, uuid)', 'execute'),
  'RPC execute grants are restricted to authenticated and service_role'
);

-- 10. count_projected_conversation_messages counts only existing active messages (23, not 25)
select set_config('request.jwt.claim.role', 'service_role', true);
set local role service_role;

select is(
  public.count_projected_conversation_messages((select chat_a from range_rpc_ids)),
  23,
  'count_projected_conversation_messages excludes dangling pointers, system rows, and superseded variants'
);

-- 11. count_projected_conversation_messages excludes the specified regeneration turn assistant
select is(
  public.count_projected_conversation_messages(
    (select chat_a from range_rpc_ids),
    (select id from public.chat_turns where chat_id = (select chat_a from range_rpc_ids) and turn_index = 1)
  ),
  22,
  'count_projected_conversation_messages excludes target turn active assistant when requested'
);

-- 12. Authenticated owner can count own chat messages
reset role;
select set_config('request.jwt.claim.sub', owner_a::text, true),
       set_config('request.jwt.claim.role', 'authenticated', true)
from range_rpc_ids;
set local role authenticated;

select is(
  public.count_projected_conversation_messages((select chat_a from range_rpc_ids)),
  23,
  'authenticated owner can count own projected conversation messages'
);

-- 13. Other authenticated user gets 0 via RLS
reset role;
select set_config('request.jwt.claim.sub', owner_b::text, true),
       set_config('request.jwt.claim.role', 'authenticated', true)
from range_rpc_ids;
set local role authenticated;

select is(
  public.count_projected_conversation_messages((select chat_a from range_rpc_ids)),
  0,
  'other authenticated user receives 0 count for another owner chat'
);

-- 14. Anon cannot execute count_projected_conversation_messages
reset role;
select set_config('request.jwt.claim.role', 'anon', true);
set local role anon;

select throws_ok(
  $$select public.count_projected_conversation_messages((select chat_a from range_rpc_ids))$$,
  '42501',
  null,
  'anon role cannot execute count_projected_conversation_messages'
);

-- 15. Range length matches exact count across the entire chat
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
set local role service_role;

select is(
  (
    select count(*)::int
    from public.get_projected_conversation_range((select chat_a from range_rpc_ids), 1, 100)
  ),
  public.count_projected_conversation_messages((select chat_a from range_rpc_ids)),
  'range RPC total row count matches count RPC exactly'
);

select * from finish();
rollback;
