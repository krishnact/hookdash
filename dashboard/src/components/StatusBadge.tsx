interface StatusBadgeProps {
  status: 'pending' | 'success' | 'failed' | 'retrying' | 'dead' | 'transform_failed';
}

const STATUS_META: Record<StatusBadgeProps['status'], { label: string; className: string }> = {
  success: { label: 'Delivered', className: 'badge badge-success' },
  pending: { label: 'Pending', className: 'badge badge-pending' },
  retrying: { label: 'Retrying', className: 'badge badge-retrying' },
  failed: { label: 'Failed', className: 'badge badge-failed' },
  dead: { label: 'Dead Letter', className: 'badge badge-dead' },
  transform_failed: { label: 'Transform Failed', className: 'badge badge-transform-failed' },
};

export function StatusBadge({ status }: StatusBadgeProps) {
  const meta = STATUS_META[status] ?? { label: status, className: 'badge badge-neutral' };
  return (
    <span className={meta.className}>
      <span className="badge-dot" />
      {meta.label}
    </span>
  );
}
