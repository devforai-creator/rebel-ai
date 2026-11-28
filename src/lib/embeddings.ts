import 'server-only'
import { VoyageAIClient } from 'voyageai'
import { createAdminClient } from '@/lib/supabase/admin'
import { getDecryptedSecret } from '@/lib/supabase/rpc'
import { getDefaultModelForProvider } from '@/lib/models'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ApiKey, Database, Profile } from '@/types/database.types'

type ServerSupabaseClient = SupabaseClient<Database>
export type FactEmbeddingProfileSettings = Pick<
  Profile,
  'voyage_embedding_api_key_id' | 'enable_episodic_rag'
>
type FactEmbeddingAccessResult =
  | {
      status: 'ready'
      client: VoyageAIClient
    }
  | {
      status: 'unconfigured'
    }
  | {
      status: 'error'
      error: Error
    }

/** Default embedding model from registry - change in registry.ts to update */
const VOYAGE_EMBEDDING_MODEL = getDefaultModelForProvider('voyage_embeddings')
const EMBEDDINGS_DEBUG_ENABLED = process.env.EMBEDDINGS_DEBUG === 'true'

const clientCache = new Map<string, VoyageAIClient>()
const embeddingAccessCache = new WeakMap<
  ServerSupabaseClient,
  Map<string, Promise<FactEmbeddingAccessResult>>
>()

function logEmbeddingsDebug(...args: unknown[]): void {
  if (EMBEDDINGS_DEBUG_ENABLED) {
    console.debug(...args)
  }
}

function getVoyageClient(apiKey: string): VoyageAIClient {
  let client = clientCache.get(apiKey)
  if (!client) {
    client = new VoyageAIClient({ apiKey })
    clientCache.set(apiKey, client)
  }
  return client
}

async function loadFactEmbeddingAccess({
  userId,
  supabase,
  profileSettings,
}: {
  userId: string
  supabase: ServerSupabaseClient
  profileSettings?: FactEmbeddingProfileSettings | null
}): Promise<FactEmbeddingAccessResult> {
  const profileResult = profileSettings
    ? ({ status: 'ok', profile: profileSettings } as const)
    : await loadFactEmbeddingProfileSettings(userId, supabase)

  if (profileResult.status === 'error') {
    return profileResult
  }

  const resolvedProfile = profileResult.profile
  if (!resolvedProfile?.enable_episodic_rag || !resolvedProfile.voyage_embedding_api_key_id) {
    logEmbeddingsDebug('[Embeddings] Early return: profile check failed', {
      userId,
      enableEpisodicRag: resolvedProfile?.enable_episodic_rag,
      hasVoyageApiKeyId: !!resolvedProfile?.voyage_embedding_api_key_id,
    })
    return { status: 'unconfigured' }
  }

  const apiKeyResult = await loadVoyageApiKey({
    supabase,
    userId,
    apiKeyId: resolvedProfile.voyage_embedding_api_key_id,
  })
  if (apiKeyResult.status !== 'ok') {
    return apiKeyResult
  }

  logEmbeddingsDebug('[Embeddings] Starting Vault secret retrieval', {
    userId,
    environment: process.env.NODE_ENV,
  })

  const adminClient = createAdminClient()
  const rpcArgs: Database['public']['Functions']['get_decrypted_secret']['Args'] = {
    secret_name: apiKeyResult.apiKey.vault_secret_name,
    requester: userId,
  }
  const { data: secret, error: decryptError } = await getDecryptedSecret(adminClient, rpcArgs)

  if (decryptError || typeof secret !== 'string' || secret.trim().length === 0) {
    console.error('[Embeddings] Failed to retrieve Voyage API key', {
      userId,
      apiKeyId: resolvedProfile.voyage_embedding_api_key_id,
      error: decryptError?.message,
      secretType: typeof secret,
      secretLength: typeof secret === 'string' ? secret.length : 0,
    })
    return {
      status: 'error',
      error: new Error(
        `Failed to retrieve Voyage API key${decryptError?.message ? `: ${decryptError.message}` : ''}`,
      ),
    }
  }

  return {
    status: 'ready',
    client: getVoyageClient(secret),
  }
}

async function loadFactEmbeddingProfileSettings(
  userId: string,
  supabase: ServerSupabaseClient,
): Promise<
  { status: 'ok'; profile: FactEmbeddingProfileSettings | null } | { status: 'error'; error: Error }
> {
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('voyage_embedding_api_key_id, enable_episodic_rag')
    .eq('id', userId)
    .single<FactEmbeddingProfileSettings>()

  if (profileError) {
    logEmbeddingsDebug('[Embeddings] Early return: profile lookup failed', {
      userId,
      hasProfileError: true,
      profileErrorMessage: profileError.message,
    })
    if (profileError.code === 'PGRST116') {
      return { status: 'ok', profile: null }
    }
    return {
      status: 'error',
      error: new Error(`Failed to load embedding profile settings: ${profileError.message}`),
    }
  }

  if (!profile) {
    logEmbeddingsDebug('[Embeddings] Early return: profile lookup failed', {
      userId,
      hasProfileError: false,
      profileErrorMessage: undefined,
    })
    return { status: 'ok', profile: null }
  }

  return { status: 'ok', profile }
}

async function loadVoyageApiKey({
  supabase,
  userId,
  apiKeyId,
}: {
  supabase: ServerSupabaseClient
  userId: string
  apiKeyId: string
}): Promise<
  | { status: 'ok'; apiKey: Pick<ApiKey, 'vault_secret_name'> }
  | { status: 'unconfigured' }
  | { status: 'error'; error: Error }
> {
  type VoyageApiKeyRow = Pick<ApiKey, 'vault_secret_name' | 'provider' | 'is_active'>
  const { data: apiKey, error: apiKeyError } = await supabase
    .from('api_keys')
    .select('vault_secret_name, provider, is_active')
    .eq('id', apiKeyId)
    .eq('user_id', userId)
    .single<VoyageApiKeyRow>()

  if (apiKeyError && apiKeyError.code !== 'PGRST116') {
    logEmbeddingsDebug('[Embeddings] Early return: API key check failed', {
      userId,
      hasApiKeyError: true,
      apiKeyErrorMessage: apiKeyError.message,
      expectedProvider: 'voyage_embeddings',
    })
    return {
      status: 'error',
      error: new Error(`Failed to load Voyage API key: ${apiKeyError.message}`),
    }
  }

  if (!apiKey || !apiKey.is_active || apiKey.provider !== 'voyage_embeddings') {
    logEmbeddingsDebug('[Embeddings] Early return: API key check failed', {
      userId,
      hasApiKeyError: !!apiKeyError,
      apiKeyErrorMessage: apiKeyError?.message,
      hasApiKey: !!apiKey,
      isActive: apiKey?.is_active,
      provider: apiKey?.provider,
      expectedProvider: 'voyage_embeddings',
    })
    return { status: 'unconfigured' }
  }

  return { status: 'ok', apiKey }
}

function getCachedFactEmbeddingAccess({
  userId,
  supabase,
  profileSettings,
}: {
  userId: string
  supabase: ServerSupabaseClient
  profileSettings?: FactEmbeddingProfileSettings | null
}): Promise<FactEmbeddingAccessResult> {
  let perClientCache = embeddingAccessCache.get(supabase)
  if (!perClientCache) {
    perClientCache = new Map<string, Promise<FactEmbeddingAccessResult>>()
    embeddingAccessCache.set(supabase, perClientCache)
  }

  const cached = perClientCache.get(userId)
  if (cached) {
    logEmbeddingsDebug('[Embeddings] Reusing cached embedding access', { userId })
    return cached
  }

  const accessPromise = loadFactEmbeddingAccess({
    userId,
    supabase,
    profileSettings,
  }).then((result) => {
    if (result.status === 'error') {
      perClientCache?.delete(userId)
    }
    return result
  })
  perClientCache.set(userId, accessPromise)
  return accessPromise
}

export async function generateFactEmbedding(
  text: string,
  userId: string,
  supabase: ServerSupabaseClient,
  options?: {
    profileSettings?: FactEmbeddingProfileSettings | null
    throwOnError?: boolean
  },
): Promise<number[] | null> {
  const throwOnError = options?.throwOnError ?? false

  if (!text?.trim()) {
    return null
  }

  const access = await getCachedFactEmbeddingAccess({
    userId,
    supabase,
    profileSettings: options?.profileSettings,
  })
  if (access.status === 'unconfigured') {
    return null
  }
  if (access.status === 'error') {
    if (throwOnError) {
      throw access.error
    }
    return null
  }

  logEmbeddingsDebug('[Embeddings] Vault secret retrieved successfully, generating embedding', {
    userId,
    model: VOYAGE_EMBEDDING_MODEL,
    textLength: text.length,
  })

  try {
    const response = await access.client.embed({
      model: VOYAGE_EMBEDDING_MODEL,
      input: text,
    })

    const embedding = response.data?.[0]?.embedding
    const success = Array.isArray(embedding)

    logEmbeddingsDebug('[Embeddings] Embedding generation result', {
      userId,
      success,
      embeddingDimensions: success ? embedding.length : 0,
      responseKeys: Object.keys(response),
      dataLength: response.data?.length,
    })

    if (!success) {
      if (throwOnError) {
        throw new Error('Voyage embedding response did not include an embedding vector')
      }
      return null
    }

    return embedding
  } catch (error) {
    console.error('[Embeddings] Failed to generate embedding', {
      userId,
      error: error instanceof Error ? error.message : String(error),
      errorStack: error instanceof Error ? error.stack : undefined,
      errorName: error instanceof Error ? error.name : undefined,
    })
    if (throwOnError) {
      throw error
    }
    return null
  }
}
