import { useEffect, useRef, useState } from 'react';
import { CheckCheck, ImagePlus, Mail, MessagesSquare, Send, Trash2, X } from 'lucide-react';
import { api, attachmentURL, UnauthorizedError } from '../lib/api';
import { fmtBytes, fmtTime } from '../lib/format';
import { MAX_IMAGES, prepareImage } from '../lib/images';
import { Linkified } from '../lib/linkify';
import type {
  Attachment,
  FeedbackDetail as Detail,
  FeedbackMessage,
  FeedbackStatus,
} from '../lib/types';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  cx,
  Field,
  Input,
  Select,
  Spinner,
  Textarea,
  statusTone,
  useToast,
} from '../components/ui';

/** What the composer starts with — the same wording the mailto: fallback uses. */
const replySubject = (f: Detail) => `Re: your feedback · ${f.app_name}`;

const STATUSES: FeedbackStatus[] = ['open', 'resolved', 'spam', 'pending'];

/** How often the tab in front picks up new messages — the same cadence the SDK polls at. */
const POLL_MS = 5000;

/** What a tab needs to label itself; reported up whenever the record loads or is saved. */
export interface DetailMeta {
  app: string;
  snippet: string;
  status: FeedbackStatus;
}

/** The diagnostics the client attaches, laid out as a definition list. */
function diagnostics(f: Detail): [string, string][] {
  const meta = f.metadata ? Object.entries(f.metadata) : [];
  return [
    ['App', f.app_name],
    ['Received', fmtTime(f.created_at)],
    ['Category', f.category || '—'],
    ['Email', f.email || 'not provided'],
    ['App version', `${f.app_version || '?'} (${f.build || '?'})`],
    ['Bundle ID', f.bundle_id || '—'],
    ['OS', f.os_version || '—'],
    ['Device', f.device_model || '—'],
    ['Language / region', `${f.locale || '?'} / ${f.region || '?'}`],
    ['Time zone', f.timezone || '—'],
    ['Days installed', String(f.install_days ?? '—')],
    ['Launches', String(f.launch_count ?? '—')],
    ['Country', f.ip_country || '—'],
    ...meta.map(([k, v]): [string, string] => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
  ];
}

/**
 * One feedback record, shown as a page inside its own tab.
 *
 * Every open tab stays mounted (the hidden ones with `display: none`), so a half-written
 * reply or note survives switching to another tab and back. Only the tab in front polls:
 * fetching the detail also marks the user's messages as read, which a tab nobody is
 * looking at must not do.
 */
export default function FeedbackDetail({
  id,
  active,
  onClose,
  onMeta,
  onDirty,
  onSaved,
  onDeleted,
  onUnauthorized,
}: {
  id: string;
  /** Whether this tab is the one in front. */
  active: boolean;
  onClose: () => void;
  onMeta: (meta: DetailMeta) => void;
  /** Whether closing the tab would throw away unsaved edits or an unsent reply. */
  onDirty: (dirty: boolean) => void;
  /** The list behind the tabs has to reload after a save or a delete. */
  onSaved: () => void;
  onDeleted: () => void;
  onUnauthorized: () => void;
}) {
  const toast = useToast();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [messages, setMessages] = useState<FeedbackMessage[]>([]);
  const [userReadSeq, setUserReadSeq] = useState(0);
  const [status, setStatus] = useState<FeedbackStatus>('open');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [subject, setSubject] = useState('');
  const [replyBody, setReplyBody] = useState('');
  const [alsoEmail, setAlsoEmail] = useState(false);
  const [sending, setSending] = useState(false);
  const [images, setImages] = useState<PendingImage[]>([]);
  // Whether the Worker can send mail itself. Failing quietly leaves the mailto: fallback.
  const [canReply, setCanReply] = useState(false);

  useEffect(() => {
    api
      .settings()
      .then((s) => setCanReply(s.reply_enabled))
      .catch(() => setCanReply(false));
  }, []);

  // The parent passes these as inline arrows, so their identity changes on every one of its
  // renders. Reading them through a ref keeps the effects below keyed on `id` alone.
  const handlers = useRef({ toast, onClose, onMeta, onDirty, onUnauthorized });
  handlers.current = { toast, onClose, onMeta, onDirty, onUnauthorized };

  useEffect(() => {
    let cancelled = false;
    api
      .feedbackDetail(id)
      .then((data) => {
        if (cancelled) return;
        setDetail(data.feedback);
        setAttachments(data.attachments);
        setMessages(data.messages);
        setUserReadSeq(data.user_read_seq);
        setStatus(data.feedback.status);
        setNote(data.feedback.admin_note ?? '');
        setSubject(replySubject(data.feedback));
        handlers.current.onMeta({
          app: data.feedback.app_name,
          snippet: data.feedback.message,
          status: data.feedback.status,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        const { toast: t, onClose: close, onUnauthorized: expired } = handlers.current;
        if (err instanceof UnauthorizedError) return expired();
        t(err instanceof Error ? err.message : 'Failed to load feedback', 'error');
        close();
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // While this tab is in front, pick up what the user writes in the meantime — at once on
  // coming back to it, then on a timer. Only the conversation is refreshed: status and note
  // may be mid-edit and must not be reset under the cursor.
  const loaded = detail !== null;
  // The first load has only just fetched; refreshing at once is for coming *back* to a tab.
  const shownBefore = useRef(false);
  useEffect(() => {
    if (!active || !loaded) return;
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      api
        .feedbackDetail(id)
        .then((data) => {
          setMessages((prev) =>
            data.messages.length === prev.length && data.messages.at(-1)?.id === prev.at(-1)?.id
              ? prev
              : data.messages,
          );
          setUserReadSeq(data.user_read_seq);
        })
        .catch((err) => {
          if (err instanceof UnauthorizedError) handlers.current.onUnauthorized();
          // Anything else is one missed beat; the next one tries again.
        });
    };
    if (shownBefore.current) refresh();
    shownBefore.current = true;
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [id, active, loaded]);

  const triageDirty =
    !!detail && (status !== detail.status || note !== (detail.admin_note ?? ''));
  const dirty = triageDirty || replyBody.trim() !== '' || images.length > 0;

  useEffect(() => {
    handlers.current.onDirty(dirty);
  }, [dirty]);

  async function save() {
    if (!detail) return;
    setSaving(true);
    try {
      await api.patchFeedback(id, { status, admin_note: note });
      // The tab stays open, so what was just saved becomes the new baseline.
      setDetail({ ...detail, status, admin_note: note });
      onMeta({ app: detail.app_name, snippet: detail.message, status });
      toast('Saved');
      onSaved();
    } catch (err) {
      if (err instanceof UnauthorizedError) return onUnauthorized();
      toast(err instanceof Error ? err.message : 'Save failed', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function sendReply() {
    if (!detail) return;
    // Without a reporter token the user can't see an in-app message, so email is the only way.
    const email = alsoEmail || !detail.in_app ? { subject } : undefined;
    setSending(true);
    try {
      // Pictures go up first; the message then names them. A key already uploaded on an
      // earlier, failed attempt is simply uploaded again — the Worker replaces it.
      for (const image of images) await api.uploadImage(id, image.key, image.blob);
      const { message } = await api.sendMessage(id, {
        body: replyBody,
        email,
        attachments: images.map((i) => i.key),
      });
      setMessages((prev) => [...prev, message]);
      setReplyBody('');
      images.forEach((i) => URL.revokeObjectURL(i.preview));
      setImages([]);
      toast(email ? 'Sent and emailed' : 'Sent');
    } catch (err) {
      if (err instanceof UnauthorizedError) return onUnauthorized();
      toast(err instanceof Error ? err.message : 'Send failed', 'error');
    } finally {
      setSending(false);
    }
  }

  async function remove() {
    const shots = attachments.length;
    if (
      !confirm(
        'Delete this feedback permanently?' +
          (shots > 0 ? `\n\nIts ${shots} screenshot${shots > 1 ? 's' : ''} will be deleted too.` : ''),
      )
    ) {
      return;
    }
    setDeleting(true);
    try {
      await api.deleteFeedback(id);
      toast('Deleted');
      onDeleted();
    } catch (err) {
      if (err instanceof UnauthorizedError) return onUnauthorized();
      toast(err instanceof Error ? err.message : 'Delete failed', 'error');
      setDeleting(false);
    }
  }

  return (
    <div hidden={!active} role="tabpanel" id={`fb-panel-${id}`} aria-labelledby={`fb-tab-${id}`}>
      {!detail ? (
        <Card className="flex justify-center py-24">
          <Spinner />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-5 py-3">
            <div className="mr-auto flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">{detail.app_name}</h2>
              <Badge tone={statusTone(detail.status)}>{detail.status}</Badge>
              {detail.category && <Badge>{detail.category}</Badge>}
              <span className="text-xs text-ink-3 tnum">{fmtTime(detail.created_at)}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {/* The wrapper sets the width: the kit's `w-full` outranks a `w-*` passed in. */}
              <div className="w-32">
                <Select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as FeedbackStatus)}
                  aria-label="Status"
                >
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {s[0].toUpperCase() + s.slice(1)}
                    </option>
                  ))}
                </Select>
              </div>
              <Button variant="primary" onClick={save} busy={saving} disabled={!triageDirty}>
                Save
              </Button>
              {detail.email && !canReply && (
                <a
                  href={`mailto:${detail.email}?subject=${encodeURIComponent(replySubject(detail))}`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3.5 text-sm font-medium text-ink-2 ring-1 ring-border ring-inset transition-colors hover:bg-surface-2 hover:text-ink"
                >
                  <Mail className="size-4" />
                  Reply by email
                </a>
              )}
              <Button
                variant="ghost"
                busy={deleting}
                onClick={remove}
                className="text-critical hover:text-critical"
                aria-label="Delete feedback"
                title="Delete feedback"
              >
                <Trash2 className="size-4" />
              </Button>
              <Button
                variant="ghost"
                onClick={onClose}
                className="px-2"
                aria-label="Close tab"
                title="Close tab"
              >
                <X className="size-4" />
              </Button>
            </div>
          </header>

          <div className="grid lg:grid-cols-[minmax(0,1fr)_20rem]">
            <div className="min-w-0 space-y-5 p-5">
              <blockquote className="rounded-xl bg-surface-2 p-4 text-sm leading-relaxed break-words whitespace-pre-wrap">
                <Linkified text={detail.message} />
              </blockquote>

              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-3">
                  {attachments.map((a) => (
                    <a
                      key={a.idx}
                      href={attachmentURL(a.r2_key)}
                      target="_blank"
                      rel="noreferrer"
                      title={`Screenshot ${a.idx + 1} · ${fmtBytes(a.bytes)}`}
                      className="block overflow-hidden rounded-xl ring-1 ring-border transition-shadow hover:ring-accent"
                    >
                      <img
                        src={attachmentURL(a.r2_key)}
                        alt={`Screenshot ${a.idx + 1}`}
                        loading="lazy"
                        className="max-h-64 w-auto"
                      />
                    </a>
                  ))}
                </div>
              )}

              <Conversation
                detail={detail}
                messages={messages}
                userReadSeq={userReadSeq}
                canEmail={canReply && !!detail.email}
                alsoEmail={alsoEmail}
                setAlsoEmail={setAlsoEmail}
                subject={subject}
                setSubject={setSubject}
                body={replyBody}
                setBody={setReplyBody}
                images={images}
                setImages={setImages}
                sending={sending}
                onSend={sendReply}
              />
            </div>

            <aside className="min-w-0 space-y-5 border-t border-border p-5 lg:border-t-0 lg:border-l">
              <Field label="Internal note" hint="Saved with the status — never sent to the user.">
                {(fid) => (
                  <Textarea
                    id={fid}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Only visible here."
                  />
                )}
              </Field>

              <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-[13px]">
                {diagnostics(detail).map(([k, v]) => (
                  <div key={k} className="col-span-2 grid grid-cols-subgrid">
                    <dt className="text-ink-3">{k}</dt>
                    <dd className="break-words text-ink-2">{v}</dd>
                  </div>
                ))}
              </dl>
            </aside>
          </div>
        </Card>
      )}
    </div>
  );
}

/**
 * The thread after the feedback itself, and the composer.
 *
 * A message goes into the app by default. Email is an extra the admin opts into per
 * message — or the only route, for feedback from a client that predates conversations.
 */
function Conversation({
  detail,
  messages,
  userReadSeq,
  canEmail,
  alsoEmail,
  setAlsoEmail,
  subject,
  setSubject,
  body,
  setBody,
  images,
  setImages,
  sending,
  onSend,
}: {
  detail: Detail;
  messages: FeedbackMessage[];
  userReadSeq: number;
  canEmail: boolean;
  alsoEmail: boolean;
  setAlsoEmail: (v: boolean) => void;
  subject: string;
  setSubject: (v: string) => void;
  body: string;
  setBody: (v: string) => void;
  images: PendingImage[];
  setImages: (update: (prev: PendingImage[]) => PendingImage[]) => void;
  sending: boolean;
  onSend: () => void;
}) {
  const emailOnly = !detail.in_app;
  const emailing = emailOnly || alsoEmail;
  const canCompose = detail.in_app || canEmail;
  // Pictures reach the user only inside the app.
  const canAttach = detail.in_app;
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);

  async function addImages(files: Iterable<File>) {
    const picked = [...files].filter((f) => f.type.startsWith('image/'));
    const room = MAX_IMAGES - images.length;
    if (picked.length > room) toast(`Up to ${MAX_IMAGES} images per message.`, 'error');
    for (const file of picked.slice(0, Math.max(room, 0))) {
      try {
        const blob = await prepareImage(file);
        const key = `console-${crypto.randomUUID()}`;
        setImages((prev) =>
          prev.length >= MAX_IMAGES ? prev : [...prev, { key, blob, preview: URL.createObjectURL(blob) }],
        );
      } catch (err) {
        toast(err instanceof Error ? err.message : 'That image couldn’t be read.', 'error');
      }
    }
  }

  function removeImage(key: string) {
    setImages((prev) => {
      const gone = prev.find((i) => i.key === key);
      if (gone) URL.revokeObjectURL(gone.preview);
      return prev.filter((i) => i.key !== key);
    });
  }

  // Nothing to show and no way to say anything: leave the footer's mailto: to it.
  if (messages.length === 0 && !canCompose) return null;

  return (
    <section className="space-y-3 rounded-xl ring-1 ring-border ring-inset p-4">
      <header className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink-2">
        <MessagesSquare className="size-4 text-ink-3" />
        Conversation
        <span className="font-normal text-ink-3">
          {emailOnly
            ? 'This app version predates in-app conversations — replies go by email.'
            : 'Replies show up in the app.'}
        </span>
      </header>

      {messages.length > 0 && (
        <ol className="space-y-2">
          {messages.map((m) => {
            const mine = m.author === 'admin';
            return (
              <li key={m.id} className={cx('flex', mine ? 'justify-end' : 'justify-start')}>
                <div
                  className={cx(
                    'max-w-[85%] rounded-xl p-3 text-[13px]',
                    mine ? 'bg-accent-wash ring-1 ring-accent/30 ring-inset' : 'bg-surface-2',
                  )}
                >
                  {m.body && (
                    <p className="break-words whitespace-pre-wrap text-ink">
                      <Linkified text={m.body} />
                    </p>
                  )}
                  {m.attachments && m.attachments.length > 0 && (
                    <div className={cx('flex flex-wrap gap-2', m.body && 'mt-2', mine && 'justify-end')}>
                      {m.attachments.map((a, i) => (
                        <a
                          key={a.id}
                          href={attachmentURL(a.r2_key)}
                          target="_blank"
                          rel="noreferrer"
                          title={`Image ${i + 1} · ${fmtBytes(a.bytes)}`}
                          className="block overflow-hidden rounded-lg ring-1 ring-border transition-shadow hover:ring-accent"
                        >
                          <img
                            src={attachmentURL(a.r2_key)}
                            alt={`Image ${i + 1}`}
                            loading="lazy"
                            className="max-h-48 w-auto"
                          />
                        </a>
                      ))}
                    </div>
                  )}
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-ink-3">
                    <span>{mine ? 'You' : 'User'} · {fmtTime(m.created_at)}</span>
                    {m.email_to && (
                      <span className="inline-flex items-center gap-1" title={m.email_subject ?? ''}>
                        <Mail className="size-3" />
                        emailed to {m.email_to}
                      </span>
                    )}
                    {mine && detail.in_app && m.seq <= userReadSeq && (
                      <span className="inline-flex items-center gap-1">
                        <CheckCheck className="size-3" />
                        Seen
                      </span>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {canCompose ? (
        <>
          <Field label="Message">
            {(fid) => (
              <Textarea
                id={fid}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                onPaste={(e) => {
                  if (!canAttach) return;
                  const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
                  if (files.length === 0) return;
                  e.preventDefault();
                  void addImages(files);
                }}
                rows={4}
                placeholder={
                  emailOnly
                    ? 'Sent to the user as plain text. Their reply goes to your support inbox, not back into this console.'
                    : 'Plain text — links become tappable. Paste or attach images. The user sees it next time they open the conversation in the app.'
                }
              />
            )}
          </Field>
          {canAttach && (
            <div className="flex flex-wrap items-center gap-2">
              {images.map((image) => (
                <div key={image.key} className="relative">
                  <img
                    src={image.preview}
                    alt=""
                    className="size-16 rounded-lg object-cover ring-1 ring-border"
                  />
                  <button
                    type="button"
                    onClick={() => removeImage(image.key)}
                    className="absolute -top-1.5 -right-1.5 rounded-full bg-ink p-0.5 text-surface shadow"
                    aria-label="Remove image"
                    title="Remove image"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ))}
              {images.length < MAX_IMAGES && (
                <Button variant="ghost" onClick={() => fileInput.current?.click()} disabled={sending}>
                  <ImagePlus className="size-4" />
                  Add image
                </Button>
              )}
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files) void addImages(e.target.files);
                  e.target.value = '';
                }}
              />
              {images.length > 0 && alsoEmail && (
                <span className="text-xs text-ink-3">The email carries the text only; images stay in the app.</span>
              )}
            </div>
          )}
          {!emailOnly && canEmail && (
            <Checkbox
              label={`Also email it to ${detail.email}`}
              checked={alsoEmail}
              onChange={(e) => setAlsoEmail(e.target.checked)}
            />
          )}
          {emailing && (
            <Field label="Email subject">
              {(fid) => (
                <Input id={fid} value={subject} onChange={(e) => setSubject(e.target.value)} />
              )}
            </Field>
          )}
          <Button
            variant="primary"
            busy={sending}
            disabled={
              (!body.trim() && images.length === 0) ||
              (emailing && (!subject.trim() || !body.trim()))
            }
            onClick={onSend}
          >
            <Send className="size-4" />
            {emailOnly ? 'Send email' : 'Send'}
          </Button>
        </>
      ) : detail.email ? (
        <p className="text-xs text-ink-3">
          Sending from the console needs the EMAIL_FROM secret and a sender domain onboarded
          to Cloudflare Email Sending. Until then, use the “Reply by email” button above to
          open your mail client.
        </p>
      ) : (
        <p className="text-xs text-ink-3">
          No email address was left, and this app version can't receive in-app replies.
        </p>
      )}
    </section>
  );
}

/** A picture waiting in the composer. `key` is what it's uploaded under. */
interface PendingImage {
  key: string;
  blob: Blob;
  preview: string;
}
