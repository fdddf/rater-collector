/**
 * Binding types (DB, ATTACHMENTS, the rate limiters, secrets) are generated from
 * wrangler.jsonc into worker-configuration.d.ts by `wrangler types`, so this is only
 * an alias — edit wrangler.jsonc, regenerate, and there is nothing to keep in sync
 * by hand. The exception is the required secrets, which live in no config file and so
 * are declared in src/env.d.ts.
 */
export type Env = Cloudflare.Env;

/**
 * Reads the optional notification webhook URL.
 *
 * It's an optional secret, so `wrangler types` omits the field in environments where
 * it isn't set — hence the explicit assertion. Augmenting `Cloudflare.Env` globally
 * would collide the moment someone does set it in their local .dev.vars: the
 * generated `string` and the augmented `string | undefined` conflict.
 */
export function notifyWebhookURL(env: Env): string | undefined {
  return (env as Env & { NOTIFY_WEBHOOK_URL?: string }).NOTIFY_WEBHOOK_URL || undefined;
}

/**
 * Reads the Bark push target, if one is configured.
 *
 * Bark gets its own pair of variables rather than riding on `NOTIFY_WEBHOOK_URL`,
 * because a self-hosted Bark server has no recognisable host — `m.example.com` looks
 * like any other endpoint, so host sniffing would send it the generic JSON shape and
 * the push would silently render as nothing. The two are independent: set both and
 * each new feedback goes to both.
 *
 * Optional, so read off a widened Env — same reason as `notifyWebhookURL`.
 */
export function barkPushURL(env: Env): string | undefined {
  const { BARK_SERVER_URL, BARK_DEVICE_KEY } = env as Env & {
    BARK_SERVER_URL?: string;
    BARK_DEVICE_KEY?: string;
  };
  if (!BARK_SERVER_URL || !BARK_DEVICE_KEY) return undefined;
  return `${BARK_SERVER_URL.replace(/\/+$/, '')}/${BARK_DEVICE_KEY}`;
}

/** The app record attached to the context after X-Rater-Key authentication. */
export interface AppRecord {
  id: string;
  name: string;
  app_store_id: string | null;
  enabled: number;
}

export type Variables = {
  app: AppRecord;
  /** SHA-256 of the caller's reporter token — set by `requireReporter` on conversation routes. */
  reporter?: string;
};

export type HonoEnv = { Bindings: Env; Variables: Variables };

/** Hard caps on request and upload sizes. */
export const LIMITS = {
  /** Maximum bytes for a single attachment. */
  attachmentBytes: 5 * 1024 * 1024,
  /** Maximum screenshots per feedback. */
  maxAttachments: 3,
  /** Maximum bytes for a JSON request body. */
  jsonBodyBytes: 64 * 1024,
  /** Upload token lifetime, in seconds. */
  uploadTokenTTL: 15 * 60,
  /** Maximum images in one conversation message. */
  maxMessageAttachments: 4,
  /** Maximum characters in one conversation message. */
  messageChars: 4000,
  /** Accepted attachment MIME types. */
  imageTypes: ['image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp'] as const,
} as const;
