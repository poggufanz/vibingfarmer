// The one loading state. Every page that is still loading shows this same outline, sized like the
// page frame, so the real page replaces it without moving anything. It is deliberately not a
// `.pc-route`: anything waiting for the page must not mistake the outline for it.
export function Skeleton({ width = '100%', height = 16, className = '' }) {
  return (
    <span
      className={`ui-skeleton${className ? ` ${className}` : ''}`}
      style={{ width, height }}
      aria-hidden="true"
    />
  )
}

export function PageSkeleton({ label = 'Loading page…' }) {
  return (
    <div
      className="route-loading ui-page-skeleton"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="pc-visually-hidden">{label}</span>
      <Skeleton width={180} height={34} />
      <div className="ui-card" aria-hidden="true">
        <Skeleton width={120} />
        <Skeleton width="min(320px, 70%)" height={52} />
        <Skeleton width="min(220px, 50%)" height={44} />
      </div>
      <div className="ui-card" aria-hidden="true">
        <Skeleton />
        <Skeleton />
        <Skeleton width="60%" />
      </div>
    </div>
  )
}
