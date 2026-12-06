import { Fragment } from 'react';

/**
 * Web addresses in free text: `http(s)://…` and bare `www.…`. Trailing punctuation is
 * left out, so "see https://example.com." links without the full stop.
 */
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/gi;

/**
 * Renders text with its web addresses as links. React escapes everything else, and only
 * http(s) targets are produced, so text from users can't smuggle in a `javascript:` href.
 */
export function Linkified({ text }: { text: string }) {
  const parts: (string | { href: string; label: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    const label = match[0];
    parts.push({ href: /^www\./i.test(label) ? `https://${label}` : label, label });
    last = start + label.length;
  }
  if (last < text.length) parts.push(text.slice(last));

  return (
    <>
      {parts.map((part, i) =>
        typeof part === 'string' ? (
          <Fragment key={i}>{part}</Fragment>
        ) : (
          <a
            key={i}
            href={part.href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="break-all text-accent underline underline-offset-2 hover:opacity-80"
          >
            {part.label}
          </a>
        ),
      )}
    </>
  );
}
