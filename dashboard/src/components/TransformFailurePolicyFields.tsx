export type TransformFailurePolicy = 'passthrough' | 'park';

interface TransformFailurePolicyFieldsProps {
  value: TransformFailurePolicy;
  onChange: (value: TransformFailurePolicy) => void;
  disabled?: boolean;
  canReprocess?: boolean;
  reprocessing?: boolean;
  onReprocess?: () => void;
}

export function TransformFailurePolicyFields({
  value,
  onChange,
  disabled,
  canReprocess,
  reprocessing,
  onReprocess,
}: TransformFailurePolicyFieldsProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '12px' }}>
      <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxWidth: '520px' }}>
        <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>If the transform fails</span>
        <select
          className="input"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value === 'passthrough' ? 'passthrough' : 'park')}
        >
          <option value="park">Park the payload as Transform Failed</option>
          <option value="passthrough">Treat it as if no transform was configured</option>
        </select>
      </label>
      <span className="field-hint">
        Parked payloads keep their original receipt and delivery timestamps. After you fix the transform, reprocess them to continue delivery.
      </span>
      {canReprocess && onReprocess && (
        <div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onReprocess}
            disabled={disabled || reprocessing}
          >
            {reprocessing ? 'Reprocessing...' : 'Reprocess Transform Failed'}
          </button>
        </div>
      )}
    </div>
  );
}
