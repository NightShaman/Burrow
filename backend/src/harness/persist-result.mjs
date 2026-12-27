import fs from 'node:fs/promises';
import path from 'node:path';

// The trace owner chooses storage. Keep the logical locator in the result
// before serialization so timeout recovery and normal handoff agree.
export async function persistResult(logger, resultPath, result) {
  if (logger.persistResult) return logger.persistResult(resultPath, result);
  await fs.mkdir(path.dirname(resultPath), { recursive: true });
  await fs.writeFile(resultPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
}
