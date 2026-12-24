import type { ModelPricingTier } from '../types'
import { defineProviderCatalog, flatPricing } from './helpers'

export const ANTHROPIC_CACHE_MIN_TOKENS: Record<string, number> = {
  fable: 512,
  mythos: 512,
  mythosPreview: 2048,
  opus5: 512,
  opus48: 1024,
  opus: 4096,
  opusLegacy: 1024,
  sonnet: 1024,
  sonnet55: 512,
  sonnet56: 512,
  haiku: 4096,
  haiku55: 512,
  haikuLegacy: 2048,
}

const CLAUDE_OPUS_46_PRICING: ModelPricingTier[] = [
  {
    rates: {
      input: 5,
      output: 25,
      cachedInput: 0.5,
    },
  },
]

const CLAUDE_HAIKU_55_PRICING: ModelPricingTier[] = [
  {
    maxPromptTokens: 100_000,
    rates: { input: 0.1, output: 0.5, cachedInput: 0.01 },
  },
  {
    rates: { input: 0.5, output: 2.5, cachedInput: 0.05 },
  },
]

export const anthropicModelCatalog = defineProviderCatalog({
  provider: 'anthropic',
  defaults: {
    defaultModel: 'claude-haiku-4-5',
    lightweightModel: 'claude-haiku-4-5',
  },
  models: [
    {
      id: 'claude-opus-5-6',
      displayName: 'Claude Opus 5.6',
      matches: { contains: ['claude-opus-5-6'] },
      pricing: flatPricing({ input: 4, output: 20, cachedInput: 0.2 }),
      features: {
        anthropicThinking: 'adaptive-always-on',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.opus5,
        requiredToolChoice: false,
      },
    },
    {
      id: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      matches: { contains: ['claude-opus-5-5'] },
      pricing: flatPricing({ input: 4, output: 20, cachedInput: 0.2 }),
      features: {
        anthropicThinking: 'adaptive-always-on',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.opus5,
        requiredToolChoice: false,
      },
    },
    {
      id: 'claude-fable-5-2',
      displayName: 'Claude Fable 5.2',
      matches: { contains: ['claude-fable-5-2'] },
      pricing: flatPricing({ input: 8, output: 40, cachedInput: 0.2 }),
      features: {
        anthropicThinking: 'adaptive-always-on',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.fable,
        requiredToolChoice: false,
      },
    },
    {
      id: 'claude-fable-5-1',
      displayName: 'Claude Fable 5.1',
      matches: { contains: ['claude-fable-5-1'] },
      pricing: flatPricing({ input: 10, output: 50, cachedInput: 0.25 }),
      features: {
        anthropicThinking: 'adaptive-always-on',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.fable,
        requiredToolChoice: false,
      },
    },
    {
      id: 'claude-fable-5',
      displayName: 'Claude Fable 5',
      matches: { contains: ['claude-fable-5'] },
      pricing: flatPricing({ input: 10, output: 50, cachedInput: 1 }),
      features: {
        anthropicThinking: 'adaptive-always-on',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.fable,
      },
    },
    {
      id: 'claude-opus-5',
      displayName: 'Claude Opus 5',
      matches: { contains: ['claude-opus-5'] },
      pricing: flatPricing({ input: 5, output: 25, cachedInput: 0.5 }),
      features: {
        anthropicThinking: 'adaptive-default-disabled',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.opus5,
      },
    },
    {
      id: 'claude-opus-4-8',
      displayName: 'Claude Opus 4.8',
      aliases: ['claude-opus-4.8'],
      matches: { contains: ['claude-opus-4-8', 'claude-opus-4.8'] },
      pricing: flatPricing({ input: 5, output: 25, cachedInput: 0.5 }),
      features: {
        anthropicThinking: 'adaptive-supported',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.opus48,
      },
    },
    {
      id: 'claude-opus-4-7',
      displayName: 'Claude Opus 4.7',
      aliases: ['claude-opus-4.7'],
      matches: { contains: ['claude-opus-4-7', 'claude-opus-4.7'] },
      pricing: flatPricing({ input: 5, output: 25, cachedInput: 0.5 }),
      features: {
        anthropicThinking: 'adaptive-supported',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.opus,
      },
    },
    {
      id: 'claude-opus-4-6',
      displayName: 'Claude Opus 4.6',
      aliases: ['claude-opus-4.6'],
      matches: { contains: ['claude-opus-4-6', 'claude-opus-4.6'] },
      pricing: CLAUDE_OPUS_46_PRICING,
      features: {
        anthropicThinking: 'adaptive-supported',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.opus,
      },
    },
    {
      id: 'claude-opus-4-5',
      displayName: 'Claude Opus 4.5',
      aliases: ['claude-opus-4.5'],
      matches: { contains: ['claude-opus-4-5', 'claude-opus-4.5'] },
      pricing: flatPricing({ input: 5, output: 25, cachedInput: 0.5 }),
      features: {
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.opus,
      },
    },
    {
      id: 'claude-sonnet-5-6',
      displayName: 'Claude Sonnet 5.6',
      matches: { contains: ['claude-sonnet-5-6'] },
      pricing: flatPricing({ input: 2, output: 10, cachedInput: 0.1 }),
      features: {
        anthropicThinking: 'adaptive-always-on',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.sonnet56,
        requiredToolChoice: false,
      },
    },
    {
      id: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5',
      matches: { contains: ['claude-sonnet-5-5'] },
      pricing: flatPricing({ input: 2, output: 10, cachedInput: 0.1 }),
      features: {
        anthropicThinking: 'adaptive-supported',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.sonnet55,
        requiredToolChoice: false,
      },
    },
    {
      id: 'claude-sonnet-5',
      displayName: 'Claude Sonnet 5',
      matches: { contains: ['claude-sonnet-5'] },
      pricing: flatPricing({ input: 2, output: 10, cachedInput: 0.2 }),
      features: {
        anthropicThinking: 'adaptive-default-disabled',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.sonnet,
      },
    },
    {
      id: 'claude-sonnet-4-5',
      displayName: 'Claude Sonnet 4.5',
      aliases: ['claude-sonnet-4.5'],
      matches: { contains: ['claude-sonnet-4-5', 'claude-sonnet-4.5'] },
      pricing: flatPricing({ input: 3, output: 15, cachedInput: 0.3 }),
      features: { promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.sonnet },
    },
    {
      id: 'claude-haiku-5-5',
      displayName: 'Claude Haiku 5.5',
      matches: { contains: ['claude-haiku-5-5'] },
      pricing: CLAUDE_HAIKU_55_PRICING,
      features: {
        anthropicThinking: 'adaptive-supported',
        batchChat: true,
        promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.haiku55,
      },
    },
    {
      id: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
      aliases: ['claude-haiku-4.5'],
      matches: { contains: ['claude-haiku-4-5', 'claude-haiku-4.5'] },
      pricing: flatPricing({ input: 1, output: 5, cachedInput: 0.1 }),
      features: { promptCacheMinTokens: ANTHROPIC_CACHE_MIN_TOKENS.haiku },
    },
  ],
})
