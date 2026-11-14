import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CHAT_DELIVERY_MODE_STREAMING } from '@/lib/chat/delivery-mode'
import { CHAT_JOB_PAYLOAD_VERSION, type ChatGenerationJobPayload } from '@/lib/chat/job-payload'
import { CHAT_RUNNER_LIMITS } from '@/lib/chat/runtime-limits'
import { createChatJobRunnerSupabaseMock } from '@/tests/mocks/supabase'

const buildMemoryPlanMock = vi.fn()
const loadGenerationTranscriptMock = vi.fn()
const countProjectedConversationMessagesMock = vi.fn()
const loadProjectedConversationTailMock = vi.fn()
const applyBilingualContextMock = vi.fn()
const isBilingualEnabledMock = vi.fn()
const ensureUserFirstForAnthropicMock = vi.fn()
const loadChatLorebookStateMock = vi.fn()
const lorebookNeedsChatHistoryMock = vi.fn()
const renderActiveLorebookBlockMock = vi.fn()
const buildSystemPromptMock = vi.fn()
const decryptSecretMock = vi.fn()
const resolveAgenticTranscriptRecallRuntimeConfigMock = vi.fn()
const loadAgenticTranscriptRecallSourceMapMock = vi.fn()

vi.mock('@/lib/chat/anthropic-user-first', () => ({
  ensureUserFirstForAnthropic: (...args: unknown[]) => ensureUserFirstForAnthropicMock(...args),
}))

vi.mock('@/lib/chat-memory', () => ({
  buildMemoryPlan: (...args: unknown[]) => buildMemoryPlanMock(...args),
}))

vi.mock('@/lib/chat/global-system-prompt', () => ({
  getGlobalSystemPrompt: vi.fn(() => 'GLOBAL'),
}))

vi.mock('@/lib/chat/bilingual-context', () => ({
  applyBilingualContext: (...args: unknown[]) => applyBilingualContextMock(...args),
  isBilingualEnabled: (...args: unknown[]) => isBilingualEnabledMock(...args),
}))

vi.mock('@/lib/chat/model-config', () => ({
  normalizeChatModelConfig: vi.fn((config: unknown) => config ?? {}),
  resolveChatMemoryConfig: vi.fn((config: { memory?: { mode?: string } } | null | undefined) => ({
    mode: config?.memory?.mode === 'prefix_live_blocks' ? 'prefix_live_blocks' : 'summary_window',
    retainTailMessages: 4,
  })),
}))

vi.mock('@/lib/experimental/agentic-transcript-recall/config', () => ({
  resolveAgenticTranscriptRecallRuntimeConfig: (...args: unknown[]) =>
    resolveAgenticTranscriptRecallRuntimeConfigMock(...args),
}))

vi.mock('@/lib/experimental/agentic-transcript-recall/source-map', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/experimental/agentic-transcript-recall/source-map')
  >('@/lib/experimental/agentic-transcript-recall/source-map')

  return {
    ...actual,
    loadAgenticTranscriptRecallSourceMap: (...args: unknown[]) =>
      loadAgenticTranscriptRecallSourceMapMock(...args),
  }
})

vi.mock('@/lib/lorebook/runtime', () => ({
  loadChatLorebookState: (...args: unknown[]) => loadChatLorebookStateMock(...args),
  lorebookNeedsChatHistory: (...args: unknown[]) => lorebookNeedsChatHistoryMock(...args),
  renderLorebookContext: (...args: unknown[]) => ({
    combined: renderActiveLorebookBlockMock(...args),
    alwaysActive: null,
    conditional: 'LORE',
  }),
}))

vi.mock('@/lib/chat/turns', () => ({
  countProjectedConversationMessages: (...args: unknown[]) =>
    countProjectedConversationMessagesMock(...args),
  loadGenerationTranscript: (...args: unknown[]) => loadGenerationTranscriptMock(...args),
  loadProjectedConversationTail: (...args: unknown[]) => loadProjectedConversationTailMock(...args),
}))

vi.mock('./system-prompt-builder', () => ({
  buildSystemPrompt: (...args: unknown[]) => buildSystemPromptMock(...args),
}))

vi.mock('./vault', () => ({
  decryptSecret: (...args: unknown[]) => decryptSecretMock(...args),
}))

function buildValidPayload(
  overrides: Partial<ChatGenerationJobPayload> = {},
): ChatGenerationJobPayload {
  return {
    version: CHAT_JOB_PAYLOAD_VERSION,
    requestId: 'req-default',
    chatId: 'chat-1',
    userId: 'user-1',
    apiKeyId: 'key-1',
    provider: 'openai',
    modelName: 'gpt-4o-mini',
    deliveryMode: CHAT_DELIVERY_MODE_STREAMING,
    sanitizedMessages: [{ role: 'user', content: 'Hello' }],
    turnId: null,
    isRegeneration: false,
    regenerateAssistantMessageId: null,
    ...overrides,
  }
}

function makeChunkSummaries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    chat_id: 'chat-1',
    level: 0,
    start_seq: index * 10 + 1,
    end_seq: index * 10 + 10,
    summary: `chunk ${index + 1}`,
  }))
}

describe('resolveTranscriptSourcePlan', () => {
  it('requests only the generation window when the payload is too short', async () => {
    const { resolveTranscriptSourcePlan } = await import('./execution-context')

    expect(
      resolveTranscriptSourcePlan({
        memoryMode: 'summary_window',
        payloadTranscriptLength: 12,
        effectiveConversationMessageCount: 40,
        payloadTranscriptCanRepresentGeneration: true,
        visibleSummaryEnd: null,
      }),
    ).toEqual({
      requiredMessageCount: 20,
      payloadCoversFullConversation: false,
      shouldUsePayloadWindow: false,
      reason: 'payload_shorter_than_required_window',
    })
  })

  it('rejects payload transcript reuse when regeneration payload still includes the replaced assistant', async () => {
    const { resolveTranscriptSourcePlan } = await import('./execution-context')

    expect(
      resolveTranscriptSourcePlan({
        memoryMode: 'prefix_live_blocks',
        payloadTranscriptLength: 8,
        effectiveConversationMessageCount: 14,
        payloadTranscriptCanRepresentGeneration: false,
        visibleSummaryEnd: 10,
      }),
    ).toEqual({
      requiredMessageCount: 4,
      payloadCoversFullConversation: false,
      shouldUsePayloadWindow: false,
      reason: 'payload_missing_regeneration_exclusion',
    })
  })

  it('uses the visible summary cutoff for prefix-live chats instead of the latest chunk end', async () => {
    const { resolveTranscriptSourcePlan } = await import('./execution-context')

    expect(
      resolveTranscriptSourcePlan({
        memoryMode: 'prefix_live_blocks',
        payloadTranscriptLength: 8,
        effectiveConversationMessageCount: 110,
        payloadTranscriptCanRepresentGeneration: true,
        visibleSummaryEnd: 90,
      }),
    ).toEqual({
      requiredMessageCount: 20,
      payloadCoversFullConversation: false,
      shouldUsePayloadWindow: false,
      reason: 'payload_shorter_than_required_window',
    })
  })
})

describe('resolveLorebookHistoryPlan', () => {
  it('marks lorebook history as not needed when no history-dependent entries are active', async () => {
    const { resolveLorebookHistoryPlan } = await import('./execution-context')

    expect(
      resolveLorebookHistoryPlan({
        hasPersistedTurn: true,
        lorebookRequiresHistory: false,
        payloadCoversRecentWindow: false,
      }),
    ).toEqual({
      source: 'not_needed',
      reason: 'history_not_needed',
    })
  })

  it('marks payload history as provisional when no persisted turn exists yet', async () => {
    const { resolveLorebookHistoryPlan } = await import('./execution-context')

    expect(
      resolveLorebookHistoryPlan({
        hasPersistedTurn: false,
        lorebookRequiresHistory: true,
        payloadCoversRecentWindow: true,
      }),
    ).toEqual({
      source: 'payload',
      reason: 'no_persisted_turn',
    })
  })

  it('reuses a payload that covers the recent window without requiring the full conversation', async () => {
    const { resolveLorebookHistoryPlan } = await import('./execution-context')

    expect(
      resolveLorebookHistoryPlan({
        hasPersistedTurn: true,
        lorebookRequiresHistory: true,
        payloadCoversRecentWindow: true,
      }),
    ).toEqual({ source: 'payload', reason: 'payload_covers_recent_window' })
  })

  it('requests a DB tail when the payload cannot cover the recent window', async () => {
    const { resolveLorebookHistoryPlan } = await import('./execution-context')

    expect(
      resolveLorebookHistoryPlan({
        hasPersistedTurn: true,
        lorebookRequiresHistory: true,
        payloadCoversRecentWindow: false,
      }),
    ).toEqual({ source: 'db_tail', reason: 'lorebook_requires_recent_window' })
  })
})

describe('loadChatJobExecutionContext', () => {
  beforeEach(async () => {
    buildMemoryPlanMock.mockReset()
    loadGenerationTranscriptMock.mockReset()
    countProjectedConversationMessagesMock.mockReset()
    loadProjectedConversationTailMock.mockReset()
    applyBilingualContextMock.mockReset()
    isBilingualEnabledMock.mockReset()
    ensureUserFirstForAnthropicMock.mockReset()
    loadChatLorebookStateMock.mockReset()
    lorebookNeedsChatHistoryMock.mockReset()
    renderActiveLorebookBlockMock.mockReset()
    buildSystemPromptMock.mockReset()
    decryptSecretMock.mockReset()
    resolveAgenticTranscriptRecallRuntimeConfigMock.mockReset()
    loadAgenticTranscriptRecallSourceMapMock.mockReset()

    const actualSourceMap = await vi.importActual<
      typeof import('@/lib/experimental/agentic-transcript-recall/source-map')
    >('@/lib/experimental/agentic-transcript-recall/source-map')
    loadAgenticTranscriptRecallSourceMapMock.mockImplementation(
      actualSourceMap.loadAgenticTranscriptRecallSourceMap,
    )

    buildMemoryPlanMock.mockResolvedValue({
      mode: 'summary_window',
      dynamicContext: 'DYNAMIC',
      fallbackMessages: [{ role: 'user', content: 'Hello' }],
      fallbackSystemPrompt: 'FINAL',
      promptBlocks: [
        {
          role: 'system',
          content: 'CTX',
          cachePreference: 'prefer-cache',
          stability: 'static',
        },
      ],
      staticSystemPrompt: 'STATIC',
      ragInfo: null,
    })
    loadGenerationTranscriptMock.mockResolvedValue([{ role: 'user', content: 'From transcript' }])
    countProjectedConversationMessagesMock.mockResolvedValue(2)
    loadProjectedConversationTailMock.mockResolvedValue([])
    applyBilingualContextMock.mockImplementation(async ({ messages }) => messages)
    isBilingualEnabledMock.mockResolvedValue(false)
    ensureUserFirstForAnthropicMock.mockImplementation((messages) => ({
      messages,
      placeholderAdded: false,
    }))
    loadChatLorebookStateMock.mockResolvedValue({
      entries: [{ moduleId: 'module-1', key: 'magic', content: 'Lore' }],
      overrideMap: new Map(),
    })
    lorebookNeedsChatHistoryMock.mockReturnValue(true)
    renderActiveLorebookBlockMock.mockReturnValue('LORE')
    buildSystemPromptMock.mockResolvedValue('SYSTEM')
    decryptSecretMock.mockResolvedValue('sk-test')
    resolveAgenticTranscriptRecallRuntimeConfigMock.mockReturnValue({
      configured: false,
      accountDefaultEnabled: false,
      preferenceSource: 'account_default',
      globallyEnabled: false,
      providerSupported: true,
      providerAllowed: true,
      enabled: false,
      skipReason: 'disabled_by_global_flag',
      maxToolCalls: 1,
      maxMessagesPerCall: 12,
      maxTotalMessages: 12,
      providerAllowlist: ['openai'],
    })
  })

  it.each([
    { user_id: 'other', visibility: 'private', archived_at: null },
    { user_id: 'other', visibility: 'public', archived_at: '2026-01-01' },
  ])('rejects inaccessible linked characters before building a prompt: %j', async (access) => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    await expect(
      loadChatJobExecutionContext({
        supabase: createChatJobRunnerSupabaseMock({
          character: { id: 'char-1', name: 'Private', system_prompt: 'SECRET', ...access },
        }) as never,
        payload: buildValidPayload(),
        timings: {},
      }),
    ).rejects.toThrow('Character not found')
    expect(buildMemoryPlanMock).not.toHaveBeenCalled()
    expect(buildSystemPromptMock).not.toHaveBeenCalled()
  })

  it('allows another user’s visible public character', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    await expect(
      loadChatJobExecutionContext({
        supabase: createChatJobRunnerSupabaseMock({
          character: {
            id: 'char-1',
            user_id: 'other',
            visibility: 'public',
            archived_at: null,
            name: 'Public',
            system_prompt: 'PUBLIC',
          },
        }) as never,
        payload: buildValidPayload(),
        timings: {},
      }),
    ).resolves.toMatchObject({ finalSystemPrompt: 'FINAL' })
  })

  it.each(['standard', 'flex', undefined] as const)(
    'carries OpenAI queued tier %s into provider and cost stages',
    async (serviceTier) => {
      const { loadChatJobExecutionContext } = await import('./execution-context')
      const result = await loadChatJobExecutionContext({
        supabase: createChatJobRunnerSupabaseMock() as never,
        payload: buildValidPayload({ serviceTier, modelName: 'gpt-6-luna' }),
        timings: {},
      })
      expect(result.apiKeyData.service_tier).toBe(serviceTier ?? 'standard')
    },
  )

  it('reloads the live save for each queued generation and fails closed on foreign saves', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const row = { id: 'save-1', user_id: 'user-1', content: 'Old promise' }
    const supabase = createChatJobRunnerSupabaseMock({
      chat: {
        id: 'chat-1',
        user_id: 'user-1',
        character_id: 'char-1',
        save_id: row.id,
        persona_id: null,
      },
      saves: [row],
    })
    const args = { supabase: supabase as never, payload: buildValidPayload(), timings: {} }
    await loadChatJobExecutionContext(args)
    expect(buildSystemPromptMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ storySave: { content: 'Old promise' } }),
    )
    await supabase.from('character_saves').update({ content: 'New promise' }).eq('id', row.id)
    await loadChatJobExecutionContext(args)
    expect(buildSystemPromptMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ storySave: { content: 'New promise' } }),
    )
    await supabase.from('character_saves').update({ user_id: 'other' }).eq('id', row.id)
    await expect(loadChatJobExecutionContext(args)).rejects.toThrow(
      'Failed to load the attached save',
    )
  })

  it('resolves the latest account prompt and preserves explicit chat overrides', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const { buildSystemPrompt } =
      await vi.importActual<typeof import('./system-prompt-builder')>('./system-prompt-builder')
    buildSystemPromptMock.mockImplementation(buildSystemPrompt)
    const supabase = createChatJobRunnerSupabaseMock({
      profile: { id: 'user-1', default_system_prompt: 'First account prompt' },
    })
    const args = { supabase: supabase as never, payload: buildValidPayload(), timings: {} }

    await loadChatJobExecutionContext(args)
    expect(buildMemoryPlanMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseSystemPrompt: 'First account prompt\n\n---\n\nCHAR PROMPT' }),
    )

    await supabase
      .from('profiles')
      .update({ default_system_prompt: 'Second account prompt' })
      .eq('id', 'user-1')
    await loadChatJobExecutionContext(args)
    expect(buildMemoryPlanMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseSystemPrompt: 'Second account prompt\n\n---\n\nCHAR PROMPT' }),
    )

    await supabase.from('chats').update({ custom_system_prompt: 'Chat prompt' }).eq('id', 'chat-1')
    await loadChatJobExecutionContext(args)
    expect(buildMemoryPlanMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseSystemPrompt: 'Chat prompt\n\n---\n\nCHAR PROMPT' }),
    )

    await supabase.from('chats').update({ custom_system_prompt: null }).eq('id', 'chat-1')
    await supabase.from('profiles').update({ default_system_prompt: null }).eq('id', 'user-1')
    await loadChatJobExecutionContext(args)
    expect(buildMemoryPlanMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseSystemPrompt: 'GLOBAL\n\n---\n\nCHAR PROMPT' }),
    )
  })

  it('loads the current execution context before requesting the provider', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock()
    const payload = buildValidPayload()
    const timings: Record<string, number> = {}

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload,
      timings,
    })

    expect(result).toMatchObject({
      decryptedApiKey: 'sk-test',
      memoryMode: 'summary_window',
      finalSystemPrompt: 'FINAL',
      staticSystemPrompt: 'STATIC',
      dynamicContext: 'DYNAMIC',
      promptBlocks: [
        expect.objectContaining({
          role: 'system',
          content: 'CTX',
        }),
      ],
      recentMessages: [{ role: 'user', content: 'Hello' }],
      generationTranscript: payload.sanitizedMessages,
      agenticTranscriptRecall: {
        configured: false,
        accountDefaultEnabled: false,
        preferenceSource: 'account_default',
        globallyEnabled: false,
        providerSupported: true,
        providerAllowed: true,
        enabled: false,
        skipReason: 'disabled_by_global_flag',
        maxToolCalls: 1,
        maxMessagesPerCall: 12,
        maxTotalMessages: 12,
        providerAllowlist: ['openai'],
      },
      bilingualEnabled: false,
      anthropicPlaceholderAdded: false,
    })
    expect(result.totalInputTokens).toBeGreaterThan(0)
    expect(result.staticPromptTokens).toBeGreaterThan(0)
    expect(result.dynamicContextTokens).toBeGreaterThan(0)
    expect(result.debugMetrics).toEqual(
      expect.objectContaining({
        transcript_source: 'payload',
        transcript_source_reason: 'payload_covers_full_conversation',
        transcript_required_message_count: payload.sanitizedMessages.length,
        lorebook_history_source: 'payload',
        lorebook_history_source_reason: 'no_persisted_turn',
        lorebook_history_message_count: payload.sanitizedMessages.length,
        transcript_message_count: payload.sanitizedMessages.length,
        lorebook_context_chars: 4,
        memory_mode: 'summary_window',
        memory_recent_message_count: 1,
        memory_prompt_block_count: 1,
        experimental_agentic_transcript_recall_enabled: false,
        experimental_agentic_transcript_recall_skip_reason: 'disabled_by_global_flag',
        bilingual_enabled: false,
        bilingual_query_executed: false,
      }),
    )
    expect(buildSystemPromptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultSystemPrompt: 'GLOBAL',
        customSystemPrompt: null,
      }),
    )
    expect(buildMemoryPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        sanitizedMessages: payload.sanitizedMessages,
        transcriptCoverage: 'full',
        transcriptStartOrdinal: 1,
        extraDynamicContext: ['LORE'],
      }),
    )
    expect(resolveAgenticTranscriptRecallRuntimeConfigMock).toHaveBeenCalledWith({
      modelConfig: {},
      accountDefaultEnabled: false,
      provider: 'openai',
      deliveryMode: CHAT_DELIVERY_MODE_STREAMING,
    })
    expect(timings).toEqual(
      expect.objectContaining({
        '1_api_key_query': expect.any(Number),
        '2_chat_query': expect.any(Number),
        '5b_load_generation_transcript': expect.any(Number),
        '6_build_system_prompt': expect.any(Number),
        '7_build_context': expect.any(Number),
        '7a_bilingual_flag_query': expect.any(Number),
        '7b_bilingual_context': expect.any(Number),
      }),
    )
  })

  it('rejects a queued provider that does not match the stored credential', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock({
      apiKey: {
        id: 'key-1',
        user_id: 'user-1',
        is_active: true,
        provider: 'google',
        vault_secret_name: 'vault-key',
        service_tier: 'standard',
        reasoning_effort: null,
      },
    })

    await expect(
      loadChatJobExecutionContext({
        supabase: supabase as never,
        payload: buildValidPayload({ provider: 'openai' }),
        timings: {},
      }),
    ).rejects.toThrow('API key provider does not match queued model provider')
    expect(decryptSecretMock).not.toHaveBeenCalled()
  })

  it('loads a bounded persisted tail with the replaced assistant excluded for regeneration', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock()
    const transcript = [{ role: 'user', content: 'From transcript' }]
    const payload = buildValidPayload({
      requestId: 'req-turn',
      turnId: 'turn-1',
      isRegeneration: true,
      sanitizedMessages: [{ role: 'user', content: 'Ignored' }],
    })

    loadProjectedConversationTailMock.mockResolvedValueOnce([
      { id: 'db-user-1', role: 'user', content: 'From transcript' },
    ])
    const expectedTranscript = [{ ...transcript[0], messageId: 'db-user-1' }]
    countProjectedConversationMessagesMock.mockResolvedValueOnce(1)

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload,
      timings: {},
    })

    expect(loadGenerationTranscriptMock).not.toHaveBeenCalled()
    expect(loadProjectedConversationTailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        limitMessages: 1,
        excludeAssistantForTurnId: 'turn-1',
      }),
    )
    expect(buildMemoryPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sanitizedMessages: expectedTranscript,
        totalConversationMessages: 1,
        transcriptCoverage: 'full',
        transcriptStartOrdinal: 1,
      }),
    )
    expect(result.generationTranscript).toEqual(expectedTranscript)
    expect(renderActiveLorebookBlockMock).toHaveBeenCalledWith(
      expect.objectContaining({ chatHistory: expectedTranscript }),
    )
    expect(result.debugMetrics).toEqual(
      expect.objectContaining({
        transcript_source: 'db_tail',
        transcript_source_reason: 'payload_missing_regeneration_exclusion',
        transcript_required_message_count: 1,
        lorebook_history_source: 'db_tail',
        lorebook_history_source_reason: 'lorebook_requires_recent_window',
        lorebook_history_message_count: transcript.length,
        transcript_message_count: transcript.length,
        transcript_excluded_assistant: true,
      }),
    )
  })

  it('derives bounded source hints from sealed prompt blocks for configured experimental chats', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock({
      chat: {
        id: 'chat-1',
        user_id: 'user-1',
        character_id: 'char-1',
        persona_id: null,
        custom_system_prompt: null,
        model_config: {
          experimental: {
            agenticTranscriptRecall: {
              enabled: true,
            },
          },
        },
      },
    })
    const payload = buildValidPayload({
      sanitizedMessages: Array.from({ length: 21 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `payload-${index + 1}`,
      })),
    })

    buildMemoryPlanMock.mockResolvedValueOnce({
      mode: 'summary_window',
      dynamicContext: [
        '=== Previous Conversation Summary ===',
        '[Summary 1-10]',
        'Old summary',
        '',
        '[Meta Summary 1-20]',
        'Parent summary',
        '',
        '=== Key Facts to Remember ===',
        '[11-20]',
        'Old fact',
      ].join('\n'),
      fallbackMessages: [{ role: 'assistant', content: 'payload-21' }],
      fallbackSystemPrompt: 'FINAL',
      promptBlocks: [
        {
          role: 'system',
          content: 'STATIC',
          cachePreference: 'prefer-cache',
          stability: 'static',
        },
        {
          role: 'system',
          content: [
            '=== Previous Conversation Summary ===',
            '[Summary 1-10]',
            'Old summary',
            '',
            '[Meta Summary 1-20]',
            'Parent summary',
            '',
            '=== Key Facts to Remember ===',
            '[11-20]',
            'Old fact',
          ].join('\n'),
          cachePreference: 'avoid-cache',
          stability: 'sealed',
        },
      ],
      staticSystemPrompt: 'STATIC',
      ragInfo: null,
    })
    resolveAgenticTranscriptRecallRuntimeConfigMock.mockReturnValueOnce({
      configured: true,
      accountDefaultEnabled: false,
      preferenceSource: 'chat_override',
      globallyEnabled: true,
      providerSupported: true,
      providerAllowed: true,
      enabled: true,
      skipReason: null,
      maxToolCalls: 1,
      maxMessagesPerCall: 12,
      maxTotalMessages: 12,
      providerAllowlist: ['openai'],
    })

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload,
      timings: {},
    })

    expect(result.agenticTranscriptRecallSourceHints).toEqual({
      rawContextStartOrdinal: 21,
      cutoffOrdinal: 20,
      hints: [
        {
          kind: 'summary',
          label: 'summary',
          startSeq: 1,
          endSeq: 10,
          preview: 'Old summary',
        },
        {
          kind: 'summary',
          label: 'meta_summary',
          startSeq: 1,
          endSeq: 20,
          preview: 'Parent summary',
        },
        {
          kind: 'fact',
          label: null,
          startSeq: 11,
          endSeq: 20,
          preview: 'Old fact',
        },
      ],
    })
    expect(result.agenticTranscriptRecallSourceMap).toEqual({
      rawContextStartOrdinal: 21,
      cutoffOrdinal: 20,
      directFetchRanges: [
        {
          kind: 'summary',
          label: 'summary',
          rangeId: 'R1',
          startSeq: 1,
          endSeq: 10,
          preview: 'Old summary',
        },
        {
          kind: 'fact',
          label: null,
          rangeId: 'R2',
          startSeq: 11,
          endSeq: 20,
          preview: 'Old fact',
        },
      ],
      navigationParents: [
        {
          parentRange: {
            kind: 'summary',
            label: 'meta_summary',
            parentId: 'P1',
            startSeq: 1,
            endSeq: 20,
            preview: 'Parent summary',
          },
          childRanges: [
            {
              kind: 'summary',
              label: 'summary',
              rangeId: 'R1',
              startSeq: 1,
              endSeq: 10,
              preview: 'Old summary',
            },
            {
              kind: 'fact',
              label: null,
              rangeId: 'R2',
              startSeq: 11,
              endSeq: 20,
              preview: 'Old fact',
            },
          ],
        },
      ],
    })
    expect(result.debugMetrics).toEqual(
      expect.objectContaining({
        experimental_agentic_transcript_recall_source_hint_count: 3,
        experimental_agentic_transcript_recall_source_hint_raw_context_start_ordinal: 21,
        experimental_agentic_transcript_recall_source_hint_summary_count: 2,
        experimental_agentic_transcript_recall_source_hint_fact_count: 1,
        experimental_agentic_transcript_recall_direct_fetch_range_count: 2,
        experimental_agentic_transcript_recall_navigation_parent_count: 1,
        experimental_agentic_transcript_recall_navigation_parent_with_children_count: 1,
      }),
    )
  })

  it('fails closed when ATR source-map loading throws', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock({
      chat: {
        id: 'chat-1',
        user_id: 'user-1',
        character_id: 'char-1',
        persona_id: null,
        custom_system_prompt: null,
        model_config: {
          experimental: {
            agenticTranscriptRecall: {
              enabled: true,
            },
          },
        },
      },
    })

    buildMemoryPlanMock.mockResolvedValueOnce({
      mode: 'summary_window',
      dynamicContext: [
        '=== Previous Conversation Summary ===',
        '[Summary 1-10]',
        'Old summary',
      ].join('\n'),
      fallbackMessages: [{ role: 'assistant', content: 'payload-11' }],
      fallbackSystemPrompt: 'FINAL',
      promptBlocks: [
        {
          role: 'system',
          content: 'STATIC',
          cachePreference: 'prefer-cache',
          stability: 'static',
        },
        {
          role: 'system',
          content: ['=== Previous Conversation Summary ===', '[Summary 1-10]', 'Old summary'].join(
            '\n',
          ),
          cachePreference: 'avoid-cache',
          stability: 'sealed',
        },
      ],
      staticSystemPrompt: 'STATIC',
      ragInfo: null,
    })
    resolveAgenticTranscriptRecallRuntimeConfigMock.mockReturnValueOnce({
      configured: true,
      accountDefaultEnabled: false,
      preferenceSource: 'chat_override',
      globallyEnabled: true,
      providerSupported: true,
      providerAllowed: true,
      enabled: true,
      skipReason: null,
      maxToolCalls: 1,
      maxMessagesPerCall: 12,
      maxTotalMessages: 12,
      providerAllowlist: ['openai'],
    })
    loadAgenticTranscriptRecallSourceMapMock.mockRejectedValueOnce(new Error('source map exploded'))

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload: buildValidPayload({
        sanitizedMessages: Array.from({ length: 11 }, (_, index) => ({
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: `payload-${index + 1}`,
        })),
      }),
      timings: {},
    })

    expect(result.agenticTranscriptRecallSourceHints).toBeNull()
    expect(result.agenticTranscriptRecallSourceMap).toBeNull()
    expect(result.debugMetrics).toEqual(
      expect.objectContaining({
        experimental_agentic_transcript_recall_source_hint_count: 0,
        experimental_agentic_transcript_recall_direct_fetch_range_count: 0,
        experimental_agentic_transcript_recall_navigation_parent_count: 0,
        experimental_agentic_transcript_recall_navigation_parent_with_children_count: 0,
      }),
    )
  })

  it('accepts cloud input at 200K tokens', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock()
    const systemPrompt = 'x'.repeat(599_994)

    buildMemoryPlanMock.mockResolvedValueOnce({
      mode: 'summary_window',
      dynamicContext: null,
      fallbackMessages: [{ role: 'user', content: 'Hello' }],
      fallbackSystemPrompt: systemPrompt,
      promptBlocks: [],
      staticSystemPrompt: systemPrompt,
      ragInfo: null,
    })

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload: buildValidPayload(),
      timings: {},
    })

    expect(result.totalInputTokens).toBe(200_000)
  })

  it('fails in loading_context before provider execution when the token budget is too large', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock()

    buildMemoryPlanMock.mockResolvedValueOnce({
      mode: 'summary_window',
      dynamicContext: null,
      fallbackMessages: [{ role: 'user', content: 'Hello' }],
      fallbackSystemPrompt: 'x'.repeat(CHAT_RUNNER_LIMITS.maxTotalInputTokens * 4),
      promptBlocks: [],
      staticSystemPrompt: 'x'.repeat(CHAT_RUNNER_LIMITS.maxTotalInputTokens * 4),
      ragInfo: null,
    })

    await expect(
      loadChatJobExecutionContext({
        supabase: supabase as never,
        payload: buildValidPayload(),
        timings: {},
      }),
    ).rejects.toThrow('Input context too large')
  })

  it.each([
    ['summary_window', 20],
    ['prefix_live_blocks', 4],
  ] as const)(
    'limits lorebook to ten payload messages without changing %s generation',
    async (mode, generationCount) => {
      const { loadChatJobExecutionContext } = await import('./execution-context')
      const messages = Array.from({ length: 30 }, (_, index) => ({
        role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `message-${index}`,
        messageId: `message-${index}`,
      }))
      const supabase = createChatJobRunnerSupabaseMock({
        initialChatSummaries: makeChunkSummaries(5),
        chat: {
          id: 'chat-1',
          user_id: 'user-1',
          character_id: 'char-1',
          persona_id: null,
          custom_system_prompt: null,
          model_config: { memory: { mode } },
        },
      })
      countProjectedConversationMessagesMock.mockResolvedValueOnce(54)

      const result = await loadChatJobExecutionContext({
        supabase: supabase as never,
        payload: buildValidPayload({ turnId: 'turn-50', sanitizedMessages: messages }),
        timings: {},
      })

      expect(loadGenerationTranscriptMock).not.toHaveBeenCalled()
      expect(loadProjectedConversationTailMock).not.toHaveBeenCalled()
      expect(renderActiveLorebookBlockMock).toHaveBeenCalledWith(
        expect.objectContaining({ chatHistory: messages.slice(-10) }),
      )
      expect(result.generationTranscript).toEqual(messages.slice(-generationCount))
      expect(result.debugMetrics).toMatchObject({
        lorebook_history_source: 'payload',
        lorebook_history_source_reason: 'payload_covers_recent_window',
        lorebook_history_message_count: 10,
        lorebook_scan_depth: 10,
      })
    },
  )

  it.each([
    ['summary_window', 20, 20],
    ['prefix_live_blocks', 10, 4],
  ] as const)(
    'fetches one bounded tail for lorebook and %s generation',
    async (mode, queryCount, generationCount) => {
      const { loadChatJobExecutionContext } = await import('./execution-context')
      const messages = Array.from({ length: queryCount }, (_, index) => ({
        id: `db-${index}`,
        role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `db-message-${index}`,
      }))
      const payloadMessages = Array.from({ length: 5 }, (_, index) => ({
        role: 'user' as const,
        content: `payload-${index}`,
      }))
      const transcript = messages.map(({ id, ...message }) => ({ ...message, messageId: id }))
      const supabase = createChatJobRunnerSupabaseMock({
        initialChatSummaries: makeChunkSummaries(5),
        chat: {
          id: 'chat-1',
          user_id: 'user-1',
          character_id: 'char-1',
          persona_id: null,
          custom_system_prompt: null,
          model_config: { memory: { mode } },
        },
      })
      countProjectedConversationMessagesMock.mockResolvedValueOnce(54)
      loadProjectedConversationTailMock.mockResolvedValueOnce(messages)

      const result = await loadChatJobExecutionContext({
        supabase: supabase as never,
        payload: buildValidPayload({ turnId: 'turn-50', sanitizedMessages: payloadMessages }),
        timings: {},
      })

      expect(loadGenerationTranscriptMock).not.toHaveBeenCalled()
      expect(loadProjectedConversationTailMock).toHaveBeenCalledTimes(1)
      expect(loadProjectedConversationTailMock).toHaveBeenCalledWith(
        expect.objectContaining({ limitMessages: queryCount, excludeAssistantForTurnId: null }),
      )
      expect(renderActiveLorebookBlockMock).toHaveBeenCalledWith(
        expect.objectContaining({ chatHistory: transcript.slice(-10) }),
      )
      expect(result.generationTranscript).toEqual(
        mode === 'summary_window' ? transcript : payloadMessages.slice(-generationCount),
      )
      expect(result.debugMetrics).toMatchObject({
        lorebook_history_source: 'db_tail',
        lorebook_history_message_count: 10,
        transcript_message_count: generationCount,
      })
    },
  )

  it('limits lorebook history for jobs without a persisted turn while preserving their generation input', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const messages = Array.from({ length: 20 }, (_, index) => ({
      role: 'user' as const,
      content: `message-${index}`,
    }))

    const result = await loadChatJobExecutionContext({
      supabase: createChatJobRunnerSupabaseMock() as never,
      payload: buildValidPayload({ sanitizedMessages: messages }),
      timings: {},
    })

    expect(renderActiveLorebookBlockMock).toHaveBeenCalledWith(
      expect.objectContaining({ chatHistory: messages.slice(-10) }),
    )
    expect(result.generationTranscript).toEqual(messages)
    expect(loadProjectedConversationTailMock).not.toHaveBeenCalled()
  })

  it('uses the payload tail for summary-window chats when the latest visible window is sufficient', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const payloadMessages = Array.from({ length: 30 }, (_, index) => ({
      role: (index + 1) % 2 === 0 ? 'assistant' : 'user',
      content: `message-${index + 1}`,
      messageId: `msg-${index + 1}`,
    })) as ChatGenerationJobPayload['sanitizedMessages']
    const supabase = createChatJobRunnerSupabaseMock()

    countProjectedConversationMessagesMock.mockResolvedValueOnce(50)
    loadChatLorebookStateMock.mockResolvedValueOnce({
      entries: [],
      overrideMap: new Map(),
    })
    lorebookNeedsChatHistoryMock.mockReturnValueOnce(false)
    renderActiveLorebookBlockMock.mockReturnValueOnce(null)

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload: buildValidPayload({
        turnId: 'turn-30',
        sanitizedMessages: payloadMessages,
      }),
      timings: {},
    })

    expect(loadGenerationTranscriptMock).not.toHaveBeenCalled()
    expect(loadProjectedConversationTailMock).not.toHaveBeenCalled()
    expect(buildMemoryPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sanitizedMessages: payloadMessages.slice(-20),
        totalConversationMessages: 50,
        transcriptCoverage: 'window',
        transcriptStartOrdinal: 31,
      }),
    )
    expect(result.generationTranscript).toEqual(payloadMessages.slice(-20))
    expect(result.debugMetrics).toEqual(
      expect.objectContaining({
        transcript_source: 'payload_tail',
        transcript_source_reason: 'payload_satisfies_required_window',
        transcript_required_message_count: 20,
        lorebook_history_source: 'not_needed',
        lorebook_history_source_reason: 'history_not_needed',
        lorebook_history_message_count: 0,
        transcript_message_count: 20,
        transcript_total_message_count: 50,
        transcript_start_ordinal: 31,
      }),
    )
  })

  it('uses the visible summary cutoff for prefix-live chats when the payload is too short', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const projectedTail = Array.from({ length: 60 }, (_, index) => ({
      id: `db-msg-${index + 1}`,
      role: (index + 1) % 2 === 0 ? 'assistant' : 'user',
      content: `db-message-${index + 1}`,
    }))
    const supabase = createChatJobRunnerSupabaseMock({
      initialChatSummaries: makeChunkSummaries(9),
      chat: {
        id: 'chat-1',
        user_id: 'user-1',
        character_id: 'char-1',
        persona_id: null,
        max_context_messages: 20,
        custom_system_prompt: null,
        model_config: {
          memory: {
            mode: 'prefix_live_blocks',
          },
        },
      },
    })

    countProjectedConversationMessagesMock.mockResolvedValueOnce(110)
    loadProjectedConversationTailMock.mockResolvedValueOnce(projectedTail)
    loadChatLorebookStateMock.mockResolvedValueOnce({
      entries: [],
      overrideMap: new Map(),
    })
    lorebookNeedsChatHistoryMock.mockReturnValueOnce(false)
    renderActiveLorebookBlockMock.mockReturnValueOnce(null)

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload: buildValidPayload({
        turnId: 'turn-55',
        sanitizedMessages: [
          { role: 'user', content: 'payload-1', messageId: 'payload-1' },
          { role: 'assistant', content: 'payload-2', messageId: 'payload-2' },
          { role: 'user', content: 'payload-3', messageId: 'payload-3' },
          { role: 'assistant', content: 'payload-4', messageId: 'payload-4' },
        ],
      }),
      timings: {},
    })

    expect(loadGenerationTranscriptMock).not.toHaveBeenCalled()
    expect(loadProjectedConversationTailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        limitMessages: 60,
        excludeAssistantForTurnId: null,
      }),
    )
    expect(buildMemoryPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sanitizedMessages: projectedTail.map((message) => ({
          role: message.role,
          content: message.content,
          messageId: message.id,
        })),
        totalConversationMessages: 110,
        transcriptCoverage: 'window',
        transcriptStartOrdinal: 51,
        prefixSummaryState: expect.objectContaining({ visibleSummaryEnd: 50 }),
      }),
    )
    expect(result.debugMetrics).toEqual(
      expect.objectContaining({
        transcript_source: 'db_tail',
        transcript_source_reason: 'payload_shorter_than_required_window',
        transcript_required_message_count: 60,
        lorebook_history_source: 'not_needed',
        lorebook_history_source_reason: 'history_not_needed',
        lorebook_history_message_count: 0,
        transcript_message_count: 60,
        transcript_total_message_count: 110,
        transcript_start_ordinal: 51,
        memory_last_chunk_end: 90,
        memory_visible_summary_end: 50,
      }),
    )
  })

  it('keeps the protected tail raw when regeneration moves back across a rollover boundary', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const supabase = createChatJobRunnerSupabaseMock({
      initialChatSummaries: makeChunkSummaries(5),
      chat: {
        id: 'chat-1',
        user_id: 'user-1',
        character_id: 'char-1',
        model_config: { memory: { mode: 'prefix_live_blocks' } },
      },
    })
    countProjectedConversationMessagesMock.mockResolvedValueOnce(53)
    const tail = Array.from({ length: 53 }, (_, index) => ({
      id: `msg-${index + 1}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `message ${index + 1}`,
    }))
    loadProjectedConversationTailMock.mockResolvedValueOnce(tail)

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload: buildValidPayload({
        turnId: 'turn-27',
        isRegeneration: true,
        regenerateAssistantMessageId: 'msg-54',
      }),
      timings: {},
    })

    expect(loadProjectedConversationTailMock).toHaveBeenCalledWith(
      expect.objectContaining({ limitMessages: 53, excludeAssistantForTurnId: 'turn-27' }),
    )
    expect(result.generationTranscript).toHaveLength(53)
    expect(buildMemoryPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({
        transcriptStartOrdinal: 1,
        prefixSummaryState: expect.objectContaining({ visibleSummaryEnd: 0, summaries: [] }),
      }),
    )
  })

  it('falls back to a DB tail when regeneration payload cannot represent the assistant exclusion', async () => {
    const { loadChatJobExecutionContext } = await import('./execution-context')
    const projectedTail = [
      { id: 'db-msg-1', role: 'user', content: 'db-message-1' },
      { id: 'db-msg-2', role: 'assistant', content: 'db-message-2' },
      { id: 'db-msg-3', role: 'user', content: 'db-message-3' },
      { id: 'db-msg-4', role: 'assistant', content: 'db-message-4' },
    ]
    const supabase = createChatJobRunnerSupabaseMock({
      initialChatSummaries: makeChunkSummaries(5),
      chat: {
        id: 'chat-1',
        user_id: 'user-1',
        character_id: 'char-1',
        persona_id: null,
        custom_system_prompt: null,
        model_config: {
          memory: {
            mode: 'prefix_live_blocks',
          },
        },
      },
    })

    countProjectedConversationMessagesMock.mockResolvedValueOnce(54)
    loadProjectedConversationTailMock.mockResolvedValueOnce(projectedTail)
    loadChatLorebookStateMock.mockResolvedValueOnce({
      entries: [],
      overrideMap: new Map(),
    })
    lorebookNeedsChatHistoryMock.mockReturnValueOnce(false)
    renderActiveLorebookBlockMock.mockReturnValueOnce(null)

    const result = await loadChatJobExecutionContext({
      supabase: supabase as never,
      payload: buildValidPayload({
        turnId: 'turn-3',
        isRegeneration: true,
        regenerateAssistantMessageId: 'assistant-target',
        sanitizedMessages: [
          { role: 'user', content: 'payload-1', messageId: 'payload-1' },
          { role: 'assistant', content: 'payload-2', messageId: 'payload-2' },
          { role: 'assistant', content: 'payload-target', messageId: 'other-assistant' },
        ],
      }),
      timings: {},
    })

    expect(loadGenerationTranscriptMock).not.toHaveBeenCalled()
    expect(loadProjectedConversationTailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        limitMessages: 4,
        excludeAssistantForTurnId: 'turn-3',
      }),
    )
    expect(result.generationTranscript).toEqual([
      { role: 'user', content: 'db-message-1', messageId: 'db-msg-1' },
      { role: 'assistant', content: 'db-message-2', messageId: 'db-msg-2' },
      { role: 'user', content: 'db-message-3', messageId: 'db-msg-3' },
      { role: 'assistant', content: 'db-message-4', messageId: 'db-msg-4' },
    ])
    expect(result.debugMetrics).toEqual(
      expect.objectContaining({
        transcript_source: 'db_tail',
        transcript_source_reason: 'payload_missing_regeneration_exclusion',
        transcript_required_message_count: 4,
        lorebook_history_source: 'not_needed',
        lorebook_history_source_reason: 'history_not_needed',
        lorebook_history_message_count: 0,
        transcript_payload_can_represent_generation: false,
        transcript_payload_covers_full_conversation: false,
        transcript_excluded_assistant: true,
      }),
    )
  })
})
