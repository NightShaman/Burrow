import { importReceipt } from '../../app/api';
export type Receipt = ReturnType<typeof importReceipt>;
export function confirmedImport(result: Record<string, unknown>, receipt: Receipt) {
  return !(
    !receipt ||
    result.ok !== true ||
    result.failed !== undefined ||
    (result.partial !== undefined && result.partial !== false)
  );
}
export function ImportAttempt({ attempt }: { attempt: { success: boolean; receipt: Receipt } }) {
  return (
    <div className="import-preview" role="status" style={{ overflowWrap: 'anywhere' }}>
      <strong>{attempt.success ? 'Import complete' : 'Last import attempt'}</strong>
      {attempt.receipt && (
        <>
          {attempt.receipt.completed.length ? (
            <>
              Saved this attempt:
              <ul>
                {attempt.receipt.completed.map(({ item, deleted }, index) => (
                  <li key={index}>
                    {deleted
                      ? item.replace(/^model-connections:delete:/, 'Deleted connection: ')
                      : item
                          .replace(/^model-catalog-refresh:/, 'Refreshed model catalog: ')
                          .replace(/^model-connections:/, 'Model connection: ')}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <span>No changes reported this attempt.</span>
          )}
          {attempt.receipt.skipped > 0 && <span>Skipped: {attempt.receipt.skipped}</span>}
          {attempt.receipt.failed && (
            <span>
              Failed: {attempt.receipt.failed.replace(/^model-connections:/, 'Model connection: ')}
            </span>
          )}
        </>
      )}
    </div>
  );
}
