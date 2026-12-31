import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { getAttachmentUrl, type AttachmentRow } from '../lib/api';
import { NO_INLINE_PDF, useMediaQuery } from '../lib/useMediaQuery';

const URL_FRESH_MS = 4 * 60 * 1000; // signed URLs last 5 minutes

/** Shows the ORIGINAL document so every extracted value can be checked against its source. */
export function OriginalViewer({ attachments }: { attachments: AttachmentRow[] }) {
  const [index, setIndex] = useState(0);
  const current = attachments[index];
  const linkOnly = useMediaQuery(NO_INLINE_PDF) && current?.mime_type === 'application/pdf';
  const url = useQuery({
    queryKey: ['attachment-url', current?.id],
    queryFn: () => getAttachmentUrl(current!.id),
    enabled: !!current,
    staleTime: URL_FRESH_MS,
    // The link is the only way to the file here, so it must not expire. (A new URL would reload an open preview.)
    refetchInterval: linkOnly ? URL_FRESH_MS : false,
  });

  if (!current) return <p className="muted">No original file is attached to this source.</p>;

  return (
    <section aria-label="Original document" className="viewer">
      {attachments.length > 1 && (
        <div role="tablist" className="tabs">
          {attachments.map((a, i) => (
            <button key={a.id} role="tab" aria-selected={i === index} className={i === index ? 'tab active' : 'tab'} onClick={() => setIndex(i)}>
              {a.original_filename ?? `File ${i + 1}`}
            </button>
          ))}
        </div>
      )}
      {url.isLoading && <p className="muted">Loading the original…</p>}
      {url.isError && <p role="alert" className="error">Could not load the original: {(url.error as Error).message}</p>}
      {url.data && current.mime_type === 'application/pdf' && !linkOnly && (
        <iframe title={current.original_filename ?? 'Original PDF'} src={url.data.url} className="viewer-frame" />
      )}
      {url.data && current.mime_type.startsWith('image/') && (
        <img src={url.data.url} alt={current.original_filename ?? 'Original image'} className="viewer-img" />
      )}
      {url.data && current.mime_type.startsWith('audio/') && (
        <audio controls preload="metadata" src={url.data.url} aria-label={current.original_filename ?? 'Original voice note'} className="viewer-audio" />
      )}
      {url.data && (
        <p className="muted small viewer-open">
          <a className={linkOnly ? 'button' : undefined} href={url.data.url} target="_blank" rel="noreferrer noopener">Open original in a new tab</a>
        </p>
      )}
    </section>
  );
}
