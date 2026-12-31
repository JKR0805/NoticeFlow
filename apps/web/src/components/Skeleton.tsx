/** Placeholder blocks with the shape of the content that is loading. */
export function Skeleton({ rows = 3, tall = false }: { rows?: number; tall?: boolean }) {
  return (
    <div className="skeleton" role="status">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: rows }, (_, i) => <span key={i} className={tall ? 'bone tall' : 'bone'} />)}
    </div>
  );
}
