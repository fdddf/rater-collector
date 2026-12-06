import { Errors } from './errors';
import { newID } from './crypto';
import { LIMITS, type Env } from '../types';

/** D1 caps bound parameters per statement at 100, so `IN (…)` lists go out in chunks. */
const DELETE_CHUNK = 100;

/**
 * Deletes feedback rows, their conversations, and the screenshots behind them.
 *
 * Order matters: the R2 keys only exist in the `attachments` rows, so they have to be
 * read and the objects dropped *before* the rows go — reversing it strands the images in
 * the bucket with nothing left pointing at them.
 */
export async function deleteFeedback(env: Env, ids: string[]): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    deleted += await deleteChunk(env, ids.slice(i, i + DELETE_CHUNK));
  }
  return deleted;
}

async function deleteChunk(env: Env, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => '?').join(',');

  const { results } = await env.DB.prepare(
    `SELECT r2_key FROM attachments WHERE feedback_id IN (${placeholders})`,
  )
    .bind(...ids)
    .all<{ r2_key: string }>();

  const { results: pictures } = await env.DB.prepare(
    `SELECT r2_key FROM message_attachments WHERE feedback_id IN (${placeholders})`,
  )
    .bind(...ids)
    .all<{ r2_key: string }>();

  const keys = [...(results ?? []), ...(pictures ?? [])].map((r) => r.r2_key);
  // R2 takes at most 1000 keys per delete call.
  for (let i = 0; i < keys.length; i += 1000) await env.ATTACHMENTS.delete(keys.slice(i, i + 1000));

  // ON DELETE CASCADE would cover the child rows, but foreign-key enforcement is a
  // database setting rather than something this code controls — so say it explicitly.
  for (const table of ['attachments', 'message_attachments', 'feedback_messages', 'feedback_replies']) {
    await env.DB.prepare(`DELETE FROM ${table} WHERE feedback_id IN (${placeholders})`)
      .bind(...ids)
      .run();
  }

  const res = await env.DB.prepare(`DELETE FROM feedback WHERE id IN (${placeholders})`)
    .bind(...ids)
    .run();
  return res.meta.changes;
}

/** One message in a conversation, as both the client API and the console return it. */
export interface MessageRow {
  seq: number;
  id: string;
  author: 'user' | 'admin';
  body: string;
  created_at: number;
}

export const MESSAGE_COLUMNS = 'seq, id, author, body, created_at';

// ── Pictures in conversations ────────────────────────────────────────────────

export type Author = 'user' | 'admin';

/** A picture as both sides see it. The console also gets `r2_key`, to fetch it. */
export interface MessageAttachment {
  id: string;
  content_type: string;
  bytes: number;
}

/** Upload keys are client-chosen, so they're held to a shape that is safe anywhere. */
const UPLOAD_KEY = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Stores one picture for a thread, not yet part of any message.
 *
 * Idempotent on (thread, author, upload key): a retry replaces the earlier bytes rather
 * than adding a second picture, which is what a client resending after a lost response
 * needs. Once a message has claimed the upload it is fixed, and a re-upload is refused.
 */
export async function storeMessageUpload(
  env: Env,
  args: {
    appID: string;
    feedbackID: string;
    author: Author;
    uploadKey: string;
    contentType: string | undefined;
    declaredLength: string | undefined;
    body: () => Promise<ArrayBuffer>;
  },
): Promise<{ upload_key: string; bytes: number }> {
  if (!UPLOAD_KEY.test(args.uploadKey)) {
    throw Errors.badRequest('Upload key must be 8–128 characters of A–Z, a–z, 0–9, ".", "_" or "-".');
  }
  const contentType = (args.contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (!(LIMITS.imageTypes as readonly string[]).includes(contentType)) {
    throw Errors.unsupportedMedia(`Only ${LIMITS.imageTypes.join(' / ')} are accepted.`);
  }
  if (Number(args.declaredLength ?? '0') > LIMITS.attachmentBytes) {
    throw Errors.payloadTooLarge(`An image must not exceed ${LIMITS.attachmentBytes} bytes.`);
  }

  const existing = await env.DB.prepare(
    `SELECT id, message_id, r2_key FROM message_attachments
      WHERE feedback_id = ? AND author = ? AND upload_key = ?`,
  )
    .bind(args.feedbackID, args.author, args.uploadKey)
    .first<{ id: string; message_id: string | null; r2_key: string }>();
  if (existing?.message_id) throw Errors.conflict('This upload is already part of a sent message.');

  const bytes = await args.body();
  if (bytes.byteLength === 0) throw Errors.badRequest('Image body is empty.');
  if (bytes.byteLength > LIMITS.attachmentBytes) {
    throw Errors.payloadTooLarge(`An image must not exceed ${LIMITS.attachmentBytes} bytes.`);
  }

  const id = existing?.id ?? newID('matt');
  const ext = contentType.split('/')[1] ?? 'bin';
  const month = new Date().toISOString().slice(0, 7); // yyyy-mm
  const key = existing?.r2_key ?? `${args.appID}/${month}/${args.feedbackID}/messages/${id}.${ext}`;
  await env.ATTACHMENTS.put(key, bytes, { httpMetadata: { contentType } });

  await env.DB.prepare(
    `INSERT INTO message_attachments
       (id, feedback_id, author, upload_key, r2_key, content_type, bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (feedback_id, author, upload_key)
     DO UPDATE SET content_type = excluded.content_type, bytes = excluded.bytes`,
  )
    .bind(id, args.feedbackID, args.author, args.uploadKey, key, contentType, bytes.byteLength, Date.now())
    .run();

  return { upload_key: args.uploadKey, bytes: bytes.byteLength };
}

/**
 * Before a message is written: every upload key it names must be one this side uploaded
 * to this thread and that no other message has claimed. Checked up front, so a message
 * naming a picture that never arrived is refused instead of going out without it.
 */
export async function checkUploads(
  env: Env,
  feedbackID: string,
  author: Author,
  uploadKeys: string[],
  /** A resent message may find its pictures already claimed — by itself. */
  claimedBy?: string,
): Promise<void> {
  if (uploadKeys.length === 0) return;
  if (new Set(uploadKeys).size !== uploadKeys.length) throw Errors.badRequest('An image is listed twice.');

  const placeholders = uploadKeys.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT upload_key, message_id FROM message_attachments
      WHERE feedback_id = ? AND author = ? AND upload_key IN (${placeholders})`,
  )
    .bind(feedbackID, author, ...uploadKeys)
    .all<{ upload_key: string; message_id: string | null }>();

  const found = new Map((results ?? []).map((r) => [r.upload_key, r.message_id]));
  for (const key of uploadKeys) {
    if (!found.has(key)) throw Errors.badRequest(`No uploaded image "${key}" — upload it first.`);
    const owner = found.get(key);
    if (owner && owner !== claimedBy) throw Errors.conflict(`Image "${key}" belongs to another message.`);
  }
}

/** Hands the uploads to the message, in the order it named them. Safe to repeat. */
export async function claimUploads(
  env: Env,
  feedbackID: string,
  author: Author,
  messageID: string,
  uploadKeys: string[],
): Promise<void> {
  if (uploadKeys.length === 0) return;
  await env.DB.batch(
    uploadKeys.map((key, idx) =>
      env.DB.prepare(
        `UPDATE message_attachments SET message_id = ?, idx = ?
          WHERE feedback_id = ? AND author = ? AND upload_key = ?
            AND (message_id IS NULL OR message_id = ?)`,
      ).bind(messageID, idx, feedbackID, author, key, messageID),
    ),
  );
}

/**
 * The pictures of the given messages, keyed by message id. With `withKeys`, each one also
 * carries its R2 key — what the console fetches it by. The app fetches by id instead.
 */
export async function attachmentsFor<T extends { id: string }>(
  env: Env,
  feedbackID: string,
  messages: T[],
  withKeys = false,
): Promise<(T & { attachments: (MessageAttachment & { r2_key?: string })[] })[]> {
  if (messages.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, message_id, r2_key, content_type, bytes FROM message_attachments
      WHERE feedback_id = ? AND message_id IS NOT NULL ORDER BY message_id, idx`,
  )
    .bind(feedbackID)
    .all<{ id: string; message_id: string; r2_key: string; content_type: string; bytes: number }>();

  const byMessage = new Map<string, (MessageAttachment & { r2_key?: string })[]>();
  for (const row of results ?? []) {
    const list = byMessage.get(row.message_id) ?? [];
    list.push({
      id: row.id,
      content_type: row.content_type,
      bytes: row.bytes,
      ...(withKeys ? { r2_key: row.r2_key } : {}),
    });
    byMessage.set(row.message_id, list);
  }
  return messages.map((m) => ({ ...m, attachments: byMessage.get(m.id) ?? [] }));
}
