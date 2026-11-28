import { readMaybeSingleQuery, readRowsQuery } from '@/lib/supabase/query'
import { MESSAGE_STATUS_GENERATING, MESSAGE_STATUS_SUPERSEDED } from './message-status'
import type {
  PersistedTurnRow,
  ProjectedConversationMessage,
  ProjectedTurnMessage,
  TurnSequenceRow,
  TurnClient,
} from './turn-types'
import { PROJECTED_CHAT_MESSAGE_COLUMNS } from './turn-types'

const MESSAGE_ID_QUERY_CHUNK_SIZE = 100
export const PROJECTION_PAGE_SIZE = 1000

export async function loadMessageRowsByIds<Row extends { id: string }>({
  supabase,
  columns,
  messageIds,
}: {
  supabase: TurnClient
  columns: string
  messageIds: string[]
}): Promise<Row[]> {
  if (messageIds.length === 0) {
    return []
  }

  const uniqueMessageIds = [...new Set(messageIds)]
  const rows: Row[] = []

  for (let index = 0; index < uniqueMessageIds.length; index += MESSAGE_ID_QUERY_CHUNK_SIZE) {
    const chunk = uniqueMessageIds.slice(index, index + MESSAGE_ID_QUERY_CHUNK_SIZE)
    const { data, error } = await supabase.from('messages').select(columns).in('id', chunk)

    if (error) {
      throw new Error(error.message)
    }

    rows.push(...((data ?? []) as unknown as Row[]))
  }

  return rows
}

export function getTurnMessageIds(turn: PersistedTurnRow | null): string[] {
  if (!turn) return []

  const ids: string[] = []
  if (turn.user_message_id) {
    ids.push(turn.user_message_id)
  }
  if (turn.active_assistant_message_id) {
    ids.push(turn.active_assistant_message_id)
  }
  return ids
}

export function buildProjectedConversationMessages({
  turns,
  messageMap,
}: {
  turns: PersistedTurnRow[]
  messageMap: Map<string, ProjectedTurnMessage>
}): ProjectedConversationMessage[] {
  const messages: ProjectedConversationMessage[] = []

  for (const turn of turns) {
    if (turn.user_message_id) {
      const userMessage = messageMap.get(turn.user_message_id)
      if (userMessage?.role === 'user') {
        messages.push(userMessage as ProjectedConversationMessage)
      }
    }

    if (turn.active_assistant_message_id) {
      const assistantMessage = messageMap.get(turn.active_assistant_message_id)
      if (assistantMessage?.role === 'assistant') {
        messages.push(assistantMessage as ProjectedConversationMessage)
      }
    }
  }

  return messages
}

export function getLowerSequenceBound(
  turn: PersistedTurnRow | null,
  messageMap: Map<string, ProjectedTurnMessage>,
): number | null {
  if (!turn) return null

  const sequences = getTurnMessageIds(turn)
    .map((messageId) => messageMap.get(messageId)?.sequence ?? null)
    .filter((value): value is number => typeof value === 'number')

  if (sequences.length === 0) {
    return null
  }

  return Math.min(...sequences)
}

export async function loadProjectedMessagesByIds({
  supabase,
  messageIds,
}: {
  supabase: TurnClient
  messageIds: string[]
}): Promise<Map<string, ProjectedTurnMessage>> {
  if (messageIds.length === 0) {
    return new Map()
  }

  const data = await loadMessageRowsByIds<ProjectedTurnMessage>({
    supabase,
    columns: PROJECTED_CHAT_MESSAGE_COLUMNS,
    messageIds,
  }).catch((error) => {
    throw new Error(
      `Failed to load projected messages: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  })

  return new Map(
    ((data ?? []) as ProjectedTurnMessage[]).map((message) => [message.id, message] as const),
  )
}

export async function loadStandaloneSystemMessages({
  supabase,
  chatId,
  lowerSequenceBound,
  upperSequenceBound,
}: {
  supabase: TurnClient
  chatId: string
  lowerSequenceBound?: number | null
  upperSequenceBound?: number | null
}): Promise<ProjectedTurnMessage[]> {
  const messages: ProjectedTurnMessage[] = []
  let cursor: number | null = null
  while (true) {
    let query = supabase
      .from('messages')
      .select(PROJECTED_CHAT_MESSAGE_COLUMNS)
      .eq('chat_id', chatId)
      .eq('role', 'system')
      .neq('message_status', MESSAGE_STATUS_SUPERSEDED)
      .neq('message_status', MESSAGE_STATUS_GENERATING)
      .order('sequence', { ascending: true })
      .limit(PROJECTION_PAGE_SIZE)
    if (typeof lowerSequenceBound === 'number') query = query.gte('sequence', lowerSequenceBound)
    if (typeof upperSequenceBound === 'number') query = query.lt('sequence', upperSequenceBound)
    if (cursor !== null) query = query.gt('sequence', cursor)
    const { data, error } = await query
    if (error) throw new Error('Failed to load standalone system messages: ' + error.message)
    const page = (data ?? []) as ProjectedTurnMessage[]
    messages.push(...page)
    if (page.length < PROJECTION_PAGE_SIZE) return messages
    cursor = page[page.length - 1].sequence
  }
}

export async function loadTurnsForChat({
  supabase,
  chatId,
  ascending,
  limit,
  minTurnIndex,
  maxTurnIndex,
}: {
  supabase: TurnClient
  chatId: string
  ascending: boolean
  limit?: number
  minTurnIndex?: number
  maxTurnIndex?: number
}): Promise<PersistedTurnRow[]> {
  const turns: PersistedTurnRow[] = []
  let cursor: number | null = null

  while (limit === undefined || turns.length < limit) {
    const pageSize = Math.min(PROJECTION_PAGE_SIZE, (limit ?? Infinity) - turns.length)
    let query = supabase
      .from('chat_turns')
      .select('id, turn_index, user_message_id, active_assistant_message_id')
      .eq('chat_id', chatId)
      .order('turn_index', { ascending })
      .limit(pageSize)

    if (typeof minTurnIndex === 'number') query = query.gte('turn_index', minTurnIndex)
    if (typeof maxTurnIndex === 'number') query = query.lte('turn_index', maxTurnIndex)
    if (cursor !== null) {
      query = ascending ? query.gt('turn_index', cursor) : query.lt('turn_index', cursor)
    }

    const result = await readRowsQuery<PersistedTurnRow>(query)
    if (result.error) throw new Error('Failed to load chat turns: ' + result.error.message)
    const page = result.data ?? []
    turns.push(...page)
    if (page.length < pageSize) break
    cursor = page[page.length - 1].turn_index
  }

  return turns
}

async function countTurnsWithMessageField({
  supabase,
  chatId,
  field,
  maxTurnIndex,
  excludeTurnId,
}: {
  supabase: TurnClient
  chatId: string
  field: 'user_message_id' | 'active_assistant_message_id'
  maxTurnIndex?: number
  excludeTurnId?: string | null
}): Promise<number> {
  let query = supabase
    .from('chat_turns')
    .select('id', { count: 'exact', head: true })
    .eq('chat_id', chatId)
    .not(field, 'is', null)

  if (typeof maxTurnIndex === 'number') {
    query = query.lte('turn_index', maxTurnIndex)
  }

  if (excludeTurnId) {
    query = query.neq('id', excludeTurnId)
  }

  const { count, error } = await query

  if (error) {
    throw new Error(error.message)
  }

  return count ?? 0
}

export async function countTurnsWithUserMessage({
  supabase,
  chatId,
  maxTurnIndex,
}: {
  supabase: TurnClient
  chatId: string
  maxTurnIndex?: number
}): Promise<number> {
  return countTurnsWithMessageField({
    supabase,
    chatId,
    field: 'user_message_id',
    maxTurnIndex,
  })
}

export async function countTurnsWithActiveAssistantMessage({
  supabase,
  chatId,
  maxTurnIndex,
  excludeTurnId,
}: {
  supabase: TurnClient
  chatId: string
  maxTurnIndex?: number
  excludeTurnId?: string | null
}): Promise<number> {
  return countTurnsWithMessageField({
    supabase,
    chatId,
    field: 'active_assistant_message_id',
    maxTurnIndex,
    excludeTurnId,
  })
}

export async function countProjectedConversationMessagesUpToTurnIndex({
  supabase,
  chatId,
  maxTurnIndex,
}: {
  supabase: TurnClient
  chatId: string
  maxTurnIndex: number
}): Promise<number> {
  if (maxTurnIndex < 1) {
    return 0
  }

  const [userMessageCount, activeAssistantCount] = await Promise.all([
    countTurnsWithUserMessage({
      supabase,
      chatId,
      maxTurnIndex,
    }),
    countTurnsWithActiveAssistantMessage({
      supabase,
      chatId,
      maxTurnIndex,
    }),
  ])

  return userMessageCount + activeAssistantCount
}

export async function loadLatestTurnIndex({
  supabase,
  chatId,
}: {
  supabase: TurnClient
  chatId: string
}): Promise<number | null> {
  const latestTurnResult = await readMaybeSingleQuery<TurnSequenceRow>(
    supabase
      .from('chat_turns')
      .select('turn_index')
      .eq('chat_id', chatId)
      .order('turn_index', { ascending: false })
      .limit(1)
      .maybeSingle(),
  )

  if (latestTurnResult.error && latestTurnResult.error.code !== 'PGRST116') {
    throw new Error(`Failed to load latest chat turn: ${latestTurnResult.error.message}`)
  }

  return latestTurnResult.data?.turn_index ?? null
}

export async function loadLatestActiveAssistantMessageId({
  supabase,
  chatId,
}: {
  supabase: TurnClient
  chatId: string
}): Promise<string | null> {
  const latestAssistantTurnResult = await readMaybeSingleQuery<{
    active_assistant_message_id: string | null
  }>(
    supabase
      .from('chat_turns')
      .select('active_assistant_message_id')
      .eq('chat_id', chatId)
      .not('active_assistant_message_id', 'is', null)
      .order('turn_index', { ascending: false })
      .limit(1)
      .maybeSingle(),
  )

  if (latestAssistantTurnResult.error && latestAssistantTurnResult.error.code !== 'PGRST116') {
    throw new Error(latestAssistantTurnResult.error.message)
  }

  return latestAssistantTurnResult.data?.active_assistant_message_id ?? null
}
