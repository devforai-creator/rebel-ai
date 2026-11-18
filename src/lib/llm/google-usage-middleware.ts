import {
  APICallError,
  type LanguageModelV2Middleware,
  type LanguageModelV2StreamPart,
} from '@ai-sdk/provider'
import { isGoogleServiceTier } from './service-tier'

const promptBlockReasons = new Set([
  'SAFETY',
  'OTHER',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'IMAGE_SAFETY',
])
const filteredFinishReasons = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
])

function logGoogleContentFilter(modelId: string, body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const response = body as {
    promptFeedback?: { blockReason?: unknown }
    candidates?: Array<{ finishReason?: unknown }>
  }
  const blockReason = response.promptFeedback?.blockReason
  if (typeof blockReason === 'string' && promptBlockReasons.has(blockReason)) {
    console.warn('[Google Gemini] Content filtered', {
      modelId,
      stage: 'input',
      reason: blockReason,
    })
    return true
  }

  // The SDK uses the first candidate and maps several raw codes to content-filter.
  const finishReason = Array.isArray(response.candidates) && response.candidates[0]?.finishReason
  if (typeof finishReason === 'string' && filteredFinishReasons.has(finishReason)) {
    console.warn('[Google Gemini] Content filtered', {
      modelId,
      stage: 'generation',
      reason: finishReason,
    })
    return true
  }

  return false
}

function logGoogleContentFilterAndRethrow(modelId: string, error: unknown): never {
  if (APICallError.isInstance(error) && error.responseBody) {
    let body: unknown
    try {
      body = JSON.parse(error.responseBody)
    } catch {
      throw error
    }
    logGoogleContentFilter(modelId, body)
  }
  throw error
}

function readServiceTier(body: unknown) {
  if (!body || typeof body !== 'object') return undefined
  const response = body as Record<string, unknown>
  const usage = response.usageMetadata as Record<string, unknown> | undefined
  const tier = usage?.serviceTier ?? response.serviceTier
  return isGoogleServiceTier(tier) ? tier : undefined
}

// @ai-sdk/google 2.x only reads response.serviceTier. Live Gemini responses also
// report usageMetadata.serviceTier, which its usage schema currently strips.
export const googleUsageMiddleware: LanguageModelV2Middleware = {
  middlewareVersion: 'v2',
  wrapGenerate: async ({ model, doGenerate }) => {
    const pricingTimestamp = new Date().toISOString()
    const result = await Promise.resolve(doGenerate()).catch((error) =>
      logGoogleContentFilterAndRethrow(model.modelId, error),
    )
    logGoogleContentFilter(model.modelId, result.response?.body)
    const serviceTier = readServiceTier(result.response?.body)
    return {
      ...result,
      providerMetadata: {
        ...result.providerMetadata,
        google: {
          ...result.providerMetadata?.google,
          pricingTimestamp,
          ...(serviceTier ? { serviceTier } : {}),
        },
      },
    }
  },
  wrapStream: async ({ model, params }) => {
    const pricingTimestamp = new Date().toISOString()
    const result = await Promise.resolve(
      model.doStream({ ...params, includeRawChunks: true }),
    ).catch((error) => logGoogleContentFilterAndRethrow(model.modelId, error))
    let serviceTier: 'standard' | 'flex' | undefined
    let loggedContentFilter = false
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream<LanguageModelV2StreamPart, LanguageModelV2StreamPart>({
          transform(chunk, controller) {
            if (chunk.type === 'raw') {
              serviceTier = readServiceTier(chunk.rawValue) ?? serviceTier
              if (!loggedContentFilter) {
                loggedContentFilter = logGoogleContentFilter(model.modelId, chunk.rawValue)
              }
              // Keep raw payloads internal unless the caller explicitly requested them.
              if (params.includeRawChunks) controller.enqueue(chunk)
              return
            }
            if (chunk.type === 'finish') {
              controller.enqueue({
                ...chunk,
                providerMetadata: {
                  ...chunk.providerMetadata,
                  google: {
                    ...chunk.providerMetadata?.google,
                    pricingTimestamp,
                    ...(serviceTier ? { serviceTier } : {}),
                  },
                },
              })
              return
            }
            controller.enqueue(chunk)
          },
        }),
      ),
    }
  },
}
