import { APICallError, generateText } from 'ai'
import { generateFactEmbedding } from '@/lib/embeddings'
import { getProviderOptions } from '@/lib/llm/provider-options'
import { resolvePromptCacheDecision } from '@/lib/llm/prompt-cache'
import { loadProjectedConversationRange } from '@/lib/chat/turns'
import type {
  MessageTranscriptRow,
  ProcessChunkOptions,
  CreateChunkSummaryOptions,
  CreateChunkFactsOptions,
  SummaryWithFallbackOptions,
  SummaryWithFallbackResult,
} from './types'
import {
  CHUNK_SIZE,
  CHUNK_TRANSCRIPT_BATCH_CHUNKS,
  SUMMARY_LEVEL_CHUNK,
  CHUNK_TRANSCRIPT_WARNING_CHAR_THRESHOLD,
  DEFAULT_LLM_CONFIG,
  CHUNK_SUMMARY_MAX_TOKENS,
} from './config'
import {
  estimateTokenCount,
  buildChunkFallbackSummary,
  calculateChunkBoundaries,
} from './formatters'
import { persistChatSummaryRow } from './db-helpers'

const FACTS_EXTRACTION_DEBUG_ENABLED = process.env.FACTS_EXTRACTION_DEBUG === 'true'

function logFactsExtractionDebug(...args: unknown[]): void {
  if (FACTS_EXTRACTION_DEBUG_ENABLED) {
    console.debug(...args)
  }
}

function formatChunkTranscript({
  messages,
  chatId,
  startSeq,
  endSeq,
  purpose,
}: {
  messages: MessageTranscriptRow[]
  chatId: string
  startSeq: number
  endSeq: number
  purpose: 'summary' | 'facts'
}): string {
  const formattedTranscript = messages
    .map((message) => `${message.role.toUpperCase()}: ${message.content}`)
    .join('\n')

  if (formattedTranscript.length > CHUNK_TRANSCRIPT_WARNING_CHAR_THRESHOLD) {
    console.warn('[Chat Memory] Chunk transcript exceeds warning threshold', {
      chatId,
      startSeq,
      endSeq,
      purpose,
      transcriptChars: formattedTranscript.length,
      warningThresholdChars: CHUNK_TRANSCRIPT_WARNING_CHAR_THRESHOLD,
    })
  }

  return formattedTranscript
}

/**
 * Generate summary with fallback on error
 */
export async function generateSummaryWithFallback({
  model,
  provider,
  modelName,
  systemPrompt,
  prompt,
  maxTokens,
  fallbackLabel,
  fallbackTextFactory,
  promptCache,
}: SummaryWithFallbackOptions): Promise<SummaryWithFallbackResult> {
  try {
    // Keep sampling parameters implicit for provider compatibility while enforcing one
    // provider-agnostic output ceiling through the AI SDK.
    const baseParams = {
      model,
      system: systemPrompt,
      prompt,
      maxOutputTokens: maxTokens,
    }

    const providerOptions = getProviderOptions(provider, {
      modelName,
      promptCacheKey: promptCache?.key ?? undefined,
      promptCacheRetention: promptCache?.retention ?? undefined,
    })

    const { text, usage, finishReason } = await generateText({
      ...baseParams,
      providerOptions,
    })

    // Critical: Detect MAX_TOKENS failure before it silently fails
    if (finishReason === 'length' && (!text || text.trim() === '')) {
      throw new Error(
        `[Critical Failure] Summary generation failed due to MAX_TOKENS. ` +
          `Model consumed all tokens without generating output. ` +
          `maxTokens: ${maxTokens}, fallback: ${fallbackLabel}`,
      )
    }

    const summaryText = text.trim()
    if (!summaryText) {
      throw new Error('Empty summary text returned from model')
    }
    return {
      summaryText,
      summaryStatus: 'ok',
      tokenCount: usage?.outputTokens ?? null,
      finishReason,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error during summarization'

    if (APICallError.isInstance(error)) {
      const status = error.statusCode ?? 'unknown'
      let providerMessage: string | undefined
      let safetyCategories: string[] | undefined

      if (error.responseBody) {
        try {
          const parsedBody = JSON.parse(error.responseBody)
          if (parsedBody?.error?.message) {
            providerMessage = parsedBody.error.message as string
          }
          const promptFeedback = parsedBody?.promptFeedback
          if (promptFeedback?.safetyRatings) {
            type SafetyRating = { category?: unknown } & Record<string, unknown>
            const ratings: SafetyRating[] = Array.isArray(promptFeedback.safetyRatings)
              ? (promptFeedback.safetyRatings as SafetyRating[])
              : []
            safetyCategories = ratings
              .map((entry: SafetyRating) =>
                entry && typeof entry === 'object' && 'category' in entry
                  ? (entry.category as string | undefined)
                  : undefined,
              )
              .filter((cat): cat is string => Boolean(cat))
          }
        } catch {
          providerMessage = `Unparseable response (${error.responseBody.slice(0, 120)})`
        }
      }

      console.error(
        `[summaries] LLM summary failed (${fallbackLabel}) - ${message} ` +
          `(status: ${status}${providerMessage ? `, provider: ${providerMessage}` : ''}` +
          `${safetyCategories?.length ? `, safety: ${safetyCategories.join(', ')}` : ''})`,
      )
    } else {
      console.error(`[summaries] LLM summary failed (${fallbackLabel}) - ${message}`)
    }

    const fallbackText = fallbackTextFactory()
    return {
      summaryText: fallbackText,
      summaryStatus: 'fallback',
      tokenCount: null,
      finishReason: 'error',
    }
  }
}

type ChunkSeqRange = {
  start: number
  end: number
}

type ContiguousChunkBatch = {
  start: number
  end: number
  ranges: ChunkSeqRange[]
}

type LoadedTranscriptWindow = {
  transcriptMessages: MessageTranscriptRow[]
  transcriptStartSeq: number
}

export function groupContiguousChunkBatches(
  ranges: ChunkSeqRange[],
  maxBatchChunks = CHUNK_TRANSCRIPT_BATCH_CHUNKS,
): ContiguousChunkBatch[] {
  if (ranges.length === 0) {
    return []
  }

  const normalizedMaxBatchChunks = Math.max(1, Math.trunc(maxBatchChunks))
  const sortedRanges = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const batches: ContiguousChunkBatch[] = []

  for (const range of sortedRanges) {
    const currentBatch = batches[batches.length - 1]
    if (
      currentBatch &&
      range.start === currentBatch.end + 1 &&
      currentBatch.ranges.length < normalizedMaxBatchChunks
    ) {
      currentBatch.end = range.end
      currentBatch.ranges.push(range)
      continue
    }

    batches.push({
      start: range.start,
      end: range.end,
      ranges: [range],
    })
  }

  return batches
}

async function loadProjectedTranscriptSlice({
  supabase,
  chatId,
  startSeq,
  endSeq,
}: {
  supabase: CreateChunkSummaryOptions['supabase']
  chatId: string
  startSeq: number
  endSeq: number
}): Promise<MessageTranscriptRow[]> {
  return (
    await loadProjectedConversationRange({
      supabase,
      chatId,
      startOrdinal: startSeq,
      endOrdinal: endSeq,
    })
  ).map((message) => ({
    role: message.role,
    content: message.content,
  }))
}

async function loadTranscriptBatchWindow({
  supabase,
  chatId,
  batch,
}: {
  supabase: CreateChunkSummaryOptions['supabase']
  chatId: string
  batch: ContiguousChunkBatch
}): Promise<LoadedTranscriptWindow | null> {
  const batchMessages = await loadProjectedTranscriptSlice({
    supabase,
    chatId,
    startSeq: batch.start,
    endSeq: batch.end,
  })
  const expectedBatchCount = batch.end - batch.start + 1

  // If a multi-chunk batch returned fewer messages than expected (for example due to an
  // incomplete turn pointer), avoid shifting subsequent chunk offsets and let each chunk
  // load independently.
  if (batch.ranges.length > 1 && batchMessages.length !== expectedBatchCount) {
    return null
  }

  return {
    transcriptMessages: batchMessages,
    transcriptStartSeq: batch.start,
  }
}

async function loadChunkTranscriptMessages({
  supabase,
  chatId,
  startSeq,
  endSeq,
  transcriptMessages,
  transcriptStartSeq = 1,
}: {
  supabase: CreateChunkSummaryOptions['supabase']
  chatId: string
  startSeq: number
  endSeq: number
  transcriptMessages?: MessageTranscriptRow[]
  transcriptStartSeq?: number
}): Promise<MessageTranscriptRow[]> {
  if (transcriptMessages) {
    const sliceStart = startSeq - transcriptStartSeq
    const sliceEnd = endSeq - transcriptStartSeq + 1
    if (sliceStart < 0 || sliceEnd < sliceStart) {
      return []
    }

    return transcriptMessages.slice(sliceStart, sliceEnd)
  }

  return loadProjectedTranscriptSlice({
    supabase,
    chatId,
    startSeq,
    endSeq,
  })
}

async function backfillMissingChunkFacts({
  supabase,
  chatId,
  userId,
  model,
  provider,
  modelName,
  factPrompt,
  latestCanonicalChunkEnd,
}: {
  supabase: ProcessChunkOptions['supabase']
  chatId: string
  userId: string
  model: ProcessChunkOptions['model']
  provider: ProcessChunkOptions['provider']
  modelName: ProcessChunkOptions['modelName']
  factPrompt: string
  latestCanonicalChunkEnd: number
}): Promise<void> {
  if (latestCanonicalChunkEnd < CHUNK_SIZE) {
    return
  }

  const [{ data: chunkRows, error: chunkError }, { data: factRows, error: factError }] =
    await Promise.all([
      supabase
        .from('chat_summaries')
        .select<'start_seq, end_seq'>('start_seq, end_seq')
        .eq('chat_id', chatId)
        .eq('level', SUMMARY_LEVEL_CHUNK)
        .lte('end_seq', latestCanonicalChunkEnd)
        .order('start_seq', { ascending: true }),
      supabase
        .from('chat_facts')
        .select<'start_seq, end_seq'>('start_seq, end_seq')
        .eq('chat_id', chatId)
        .lte('end_seq', latestCanonicalChunkEnd)
        .order('start_seq', { ascending: true }),
    ])

  if (chunkError) {
    throw new Error(`Failed to load chunk summaries for fact backfill: ${chunkError.message}`)
  }

  if (factError) {
    throw new Error(`Failed to load existing facts for fact backfill: ${factError.message}`)
  }

  const factKeys = new Set(
    ((factRows ?? []) as Array<{ start_seq: number; end_seq: number }>)
      .filter((row) => row.end_seq === row.start_seq + CHUNK_SIZE - 1)
      .map((row) => `${row.start_seq}-${row.end_seq}`),
  )

  const missingFactRanges = ((chunkRows ?? []) as Array<{ start_seq: number; end_seq: number }>)
    .filter((row) => row.end_seq === row.start_seq + CHUNK_SIZE - 1)
    .filter((row) => !factKeys.has(`${row.start_seq}-${row.end_seq}`))

  if (missingFactRanges.length === 0) {
    return
  }

  const batches = groupContiguousChunkBatches(
    missingFactRanges.map((range) => ({
      start: range.start_seq,
      end: range.end_seq,
    })),
  )

  for (const batch of batches) {
    const batchWindow = await loadTranscriptBatchWindow({
      supabase,
      chatId,
      batch,
    })

    for (const range of batch.ranges) {
      await createChunkFacts({
        supabase,
        chatId,
        userId,
        model,
        provider,
        modelName,
        startSeq: range.start,
        endSeq: range.end,
        factPrompt,
        transcriptMessages: batchWindow?.transcriptMessages,
        transcriptStartSeq: batchWindow?.transcriptStartSeq,
      })
    }
  }
}

/**
 * Create a chunk summary for a message range
 */
export async function createChunkSummary({
  supabase,
  chatId,
  userId,
  model,
  provider,
  modelName,
  startSeq,
  endSeq,
  systemPrompt,
  expectedMessageCount = CHUNK_SIZE,
  transcriptMessages,
  transcriptStartSeq,
}: CreateChunkSummaryOptions): Promise<void> {
  let chunkMessages: MessageTranscriptRow[] = []

  try {
    chunkMessages = await loadChunkTranscriptMessages({
      supabase,
      chatId,
      startSeq,
      endSeq,
      transcriptMessages,
      transcriptStartSeq,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to load chunk messages: ${message}`)
  }

  if (typeof expectedMessageCount === 'number' && chunkMessages.length !== expectedMessageCount) {
    throw new Error(
      `Expected ${expectedMessageCount} messages for chunk but received ${chunkMessages.length}`,
    )
  }

  const formattedTranscript = formatChunkTranscript({
    messages: chunkMessages,
    chatId,
    startSeq,
    endSeq,
    purpose: 'summary',
  })

  const summaryPromptContent = `Summarize the following conversation segment:\n\n${formattedTranscript}`

  const promptCache = resolvePromptCacheDecision({
    provider,
    modelName,
    systemPrompt,
    messages: [{ role: 'user', content: summaryPromptContent }],
    totalInputTokens: estimateTokenCount(systemPrompt) + estimateTokenCount(summaryPromptContent),
    cacheKeyOverride: provider === 'openai' ? `summary:${chatId}:${startSeq}-${endSeq}` : undefined,
    retentionPreference: '24h',
  })

  const { summaryText, summaryStatus, tokenCount } = await generateSummaryWithFallback({
    model,
    provider,
    modelName,
    systemPrompt,
    prompt: summaryPromptContent,
    maxTokens: CHUNK_SUMMARY_MAX_TOKENS,
    fallbackLabel: `chunk ${startSeq}-${endSeq}`,
    fallbackTextFactory: () => buildChunkFallbackSummary(chunkMessages),
    promptCache,
  })

  await persistChatSummaryRow(supabase, {
    chat_id: chatId,
    user_id: userId,
    level: SUMMARY_LEVEL_CHUNK,
    start_seq: startSeq,
    end_seq: endSeq,
    summary: summaryText,
    summary_status: summaryStatus,
    token_count: tokenCount,
  })
}

async function deleteExistingChunkFacts({
  supabase,
  chatId,
  userId,
  startSeq,
  endSeq,
}: {
  supabase: CreateChunkFactsOptions['supabase']
  chatId: string
  userId: string
  startSeq: number
  endSeq: number
}): Promise<void> {
  const { error } = await supabase
    .from('chat_facts')
    .delete()
    .eq('chat_id', chatId)
    .eq('user_id', userId)
    .eq('start_seq', startSeq)
    .eq('end_seq', endSeq)

  if (error) {
    throw new Error(`Failed to delete existing facts: ${error.message}`)
  }
}

async function persistChunkFactsRow({
  supabase,
  chatId,
  userId,
  startSeq,
  endSeq,
  facts,
  embedding,
  replaceExisting,
}: {
  supabase: CreateChunkFactsOptions['supabase']
  chatId: string
  userId: string
  startSeq: number
  endSeq: number
  facts: string
  embedding: number[] | null
  replaceExisting: boolean
}): Promise<void> {
  if (replaceExisting) {
    const factsTable = supabase.from('chat_facts')
    if ('update' in factsTable && typeof factsTable.update === 'function') {
      const { data: updatedRow, error: updateError } = await factsTable
        .update({
          facts,
          embedding,
        })
        .eq('chat_id', chatId)
        .eq('user_id', userId)
        .eq('start_seq', startSeq)
        .eq('end_seq', endSeq)
        .select('start_seq')
        .maybeSingle<{ start_seq: number }>()

      if (updateError && updateError.code !== 'PGRST116') {
        throw new Error(`Failed to update facts: ${updateError.message}`)
      }

      if (updatedRow) {
        return
      }
    }
  }

  const { error: insertError } = await supabase.from('chat_facts').insert({
    chat_id: chatId,
    user_id: userId,
    start_seq: startSeq,
    end_seq: endSeq,
    facts,
    embedding,
  })

  if (insertError) {
    throw new Error(`Failed to insert facts: ${insertError.message}`)
  }
}

/**
 * Create facts (episodic memory) for a message range
 */
export async function createChunkFacts({
  supabase,
  chatId,
  userId,
  model,
  provider,
  modelName,
  startSeq,
  endSeq,
  factPrompt,
  transcriptMessages,
  transcriptStartSeq,
  replaceExisting = false,
  throwOnError = false,
}: CreateChunkFactsOptions): Promise<void> {
  logFactsExtractionDebug('[Facts Extraction] Function called', {
    chatId,
    userId,
    startSeq,
    endSeq,
  })

  logFactsExtractionDebug('[Facts Extraction] Loading messages from database', {
    chatId,
    startSeq,
    endSeq,
  })
  let chunkMessages: MessageTranscriptRow[] = []

  try {
    chunkMessages = await loadChunkTranscriptMessages({
      supabase,
      chatId,
      startSeq,
      endSeq,
      transcriptMessages,
      transcriptStartSeq,
    })
  } catch (error) {
    console.error('[Facts Extraction] Failed to load messages', {
      chatId,
      startSeq,
      endSeq,
      error: error instanceof Error ? error.message : String(error),
    })
    if (throwOnError) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Failed to load chunk messages for fact extraction: ${message}`)
    }
    return
  }

  logFactsExtractionDebug('[Facts Extraction] Messages loaded from database', {
    chatId,
    startSeq,
    endSeq,
    messageCount: chunkMessages.length,
    messagesIsNull: false,
    messagesIsArray: true,
  })

  const expectedMessageCount = endSeq - startSeq + 1
  if (expectedMessageCount < 1 || chunkMessages.length !== expectedMessageCount) {
    logFactsExtractionDebug(
      '[Facts Extraction] Incomplete messages in range - skipping so backfill can retry',
      {
        chatId,
        startSeq,
        endSeq,
        expectedMessageCount,
        actualMessageCount: chunkMessages.length,
      },
    )
    if (throwOnError) {
      throw new Error(
        `Expected ${expectedMessageCount} messages for fact extraction (${startSeq}-${endSeq}) but received ${chunkMessages.length}`,
      )
    }
    return
  }

  const formattedTranscript = formatChunkTranscript({
    messages: chunkMessages,
    chatId,
    startSeq,
    endSeq,
    purpose: 'facts',
  })

  logFactsExtractionDebug('[Facts Extraction] Starting fact extraction', {
    chatId,
    startSeq,
    endSeq,
    messageCount: chunkMessages.length,
  })

  logFactsExtractionDebug('[Facts Extraction] LLM input', {
    chatId,
    startSeq,
    endSeq,
    systemPromptLength: factPrompt.length,
    transcriptLength: formattedTranscript.length,
  })

  try {
    const promptCache = resolvePromptCacheDecision({
      provider,
      modelName,
      systemPrompt: factPrompt,
      messages: [{ role: 'user', content: formattedTranscript }],
      totalInputTokens: estimateTokenCount(factPrompt) + estimateTokenCount(formattedTranscript),
      cacheKeyOverride: provider === 'openai' ? `facts:${chatId}:${startSeq}-${endSeq}` : undefined,
      retentionPreference: '24h',
    })

    const providerOptions = getProviderOptions(provider, {
      modelName,
      promptCacheKey: promptCache?.key ?? undefined,
      promptCacheRetention: promptCache?.retention ?? undefined,
    })

    const { text, finishReason } = await generateText({
      model,
      system: factPrompt,
      prompt: formattedTranscript,
      providerOptions,
      ...DEFAULT_LLM_CONFIG,
    })

    logFactsExtractionDebug('[Facts Extraction] LLM response received', {
      chatId,
      startSeq,
      endSeq,
      finishReason,
      textLength: text.length,
    })

    // Critical: Detect MAX_TOKENS failure
    if (finishReason === 'length' && (!text || text.trim() === '')) {
      throw new Error(
        `[Critical Failure] Fact extraction failed due to MAX_TOKENS. ` +
          `Model consumed all tokens without generating output. ` +
          `maxOutputTokens: ${DEFAULT_LLM_CONFIG.maxOutputTokens}`,
      )
    }

    const rawText = text.trim()
    const isAbnormalFinish =
      finishReason === 'content-filter' ||
      finishReason === 'error' ||
      (throwOnError && finishReason === 'length')
    const isNormalFinish = finishReason === 'stop' || finishReason === undefined
    const normalizedNoFactsText = rawText
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/[.。!！]+$/g, '')
      .trim()
      .toLowerCase()
    const isExplicitNoFacts =
      normalizedNoFactsText === '기록할 사실 없음' ||
      normalizedNoFactsText === 'no significant facts' ||
      normalizedNoFactsText === 'no significant facts to record'

    if (isAbnormalFinish) {
      if (throwOnError) {
        throw new Error(`Fact extraction stopped abnormally (finishReason: ${finishReason})`)
      }
      logFactsExtractionDebug('[Facts Extraction] Skipped - abnormal model finish reason', {
        chatId,
        startSeq,
        endSeq,
        finishReason,
      })
      return
    }

    // Explicit no-facts response from a normally completed model call
    if (isExplicitNoFacts && isNormalFinish) {
      logFactsExtractionDebug('[Facts Extraction] Skipped - no significant facts detected', {
        chatId,
        startSeq,
        endSeq,
        reason: 'explicit_skip_message',
        factsLength: rawText.length,
      })
      if (replaceExisting) {
        await deleteExistingChunkFacts({ supabase, chatId, userId, startSeq, endSeq })
      }
      return
    }

    if (rawText.length < 10) {
      logFactsExtractionDebug('[Facts Extraction] Skipped - empty or too-short model response', {
        chatId,
        startSeq,
        endSeq,
        reason: 'too_short',
        factsLength: rawText.length,
      })
      if (throwOnError) {
        throw new Error('Fact extraction returned an empty or truncated response')
      }
      return
    }

    // Extract only bullet points
    const bulletLines = rawText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[-*•]\s+.+/.test(line))

    logFactsExtractionDebug('[Facts Extraction] Parsed bullet points', {
      chatId,
      startSeq,
      endSeq,
      rawTextLength: rawText.length,
      bulletCount: bulletLines.length,
    })

    if (bulletLines.length === 0) {
      logFactsExtractionDebug('[Facts Extraction] Skipped - no bullet points found in LLM output', {
        chatId,
        startSeq,
        endSeq,
        rawTextLength: rawText.length,
      })
      if (throwOnError) {
        throw new Error('Fact extraction output did not contain any bullet points')
      }
      return
    }

    const facts = bulletLines.join('\n')

    logFactsExtractionDebug('[Facts Extraction] Generating embedding', {
      chatId,
      startSeq,
      endSeq,
      factsLength: facts.length,
    })

    const embedding = throwOnError
      ? await generateFactEmbedding(facts, userId, supabase, { throwOnError: true })
      : await generateFactEmbedding(facts, userId, supabase)

    logFactsExtractionDebug('[Facts Extraction] Storing facts to database', {
      chatId,
      startSeq,
      endSeq,
      hasEmbedding: !!embedding,
    })

    await persistChunkFactsRow({
      supabase,
      chatId,
      userId,
      startSeq,
      endSeq,
      facts,
      embedding,
      replaceExisting,
    })

    logFactsExtractionDebug('[Facts Extraction] Successfully stored facts', {
      chatId,
      startSeq,
      endSeq,
      factsLength: facts.length,
      hasEmbedding: !!embedding,
    })
  } catch (error) {
    console.error('[Facts Extraction] Failed to extract/store facts', {
      chatId,
      startSeq,
      endSeq,
      error: error instanceof Error ? error.message : String(error),
      errorStack: error instanceof Error ? error.stack : undefined,
    })
    if (throwOnError) {
      throw error
    }
    // Don't throw during background summarization - fact extraction failure shouldn't block summary generation
  }
}

/**
 * Process all pending chunk summaries for a chat
 */
export async function processChunkSummaries({
  supabase,
  chatId,
  userId,
  model,
  provider,
  modelName,
  totalMessages,
  previousEnd,
  chunkPrompt,
  factPrompt,
  enableFactGeneration = true,
}: ProcessChunkOptions): Promise<void> {
  const boundaries = calculateChunkBoundaries(totalMessages, previousEnd, CHUNK_SIZE)
  const latestCanonicalChunkEnd = totalMessages - CHUNK_SIZE

  if (boundaries.length === 0) {
    if (enableFactGeneration) {
      await backfillMissingChunkFacts({
        supabase,
        chatId,
        userId,
        model,
        provider,
        modelName,
        factPrompt,
        latestCanonicalChunkEnd,
      })
    }
    return
  }

  // Race condition prevention: check for existing chunks in a single query
  const { data: existingChunks } = await supabase
    .from('chat_summaries')
    .select('start_seq, end_seq')
    .eq('chat_id', chatId)
    .eq('level', SUMMARY_LEVEL_CHUNK)
    .in(
      'start_seq',
      boundaries.map((b) => b.start),
    )

  const existingSet = new Set(existingChunks?.map((c) => c.start_seq) ?? [])
  const toCreate = boundaries.filter((b) => !existingSet.has(b.start))
  const batches = groupContiguousChunkBatches(toCreate)

  for (const batch of batches) {
    const batchWindow = await loadTranscriptBatchWindow({
      supabase,
      chatId,
      batch,
    })

    for (const boundary of batch.ranges) {
      try {
        // Create chunk summary (semantic memory)
        await createChunkSummary({
          supabase,
          chatId,
          userId,
          model,
          provider,
          modelName,
          startSeq: boundary.start,
          endSeq: boundary.end,
          systemPrompt: chunkPrompt,
          transcriptMessages: batchWindow?.transcriptMessages,
          transcriptStartSeq: batchWindow?.transcriptStartSeq,
        })

        if (enableFactGeneration) {
          // Extract facts (episodic memory)
          await createChunkFacts({
            supabase,
            chatId,
            userId,
            model,
            provider,
            modelName,
            startSeq: boundary.start,
            endSeq: boundary.end,
            factPrompt,
            transcriptMessages: batchWindow?.transcriptMessages,
            transcriptStartSeq: batchWindow?.transcriptStartSeq,
          })
        }
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
          continue
        } else {
          throw error
        }
      }
    }
  }

  if (enableFactGeneration) {
    await backfillMissingChunkFacts({
      supabase,
      chatId,
      userId,
      model,
      provider,
      modelName,
      factPrompt,
      latestCanonicalChunkEnd,
    })
  }
}
