import { NativeModelEditor } from './NativeModelEditor';

export function CodexMinionModel({ resourceId }: { resourceId: string }) {
  return <NativeModelEditor resourceId={resourceId} harness="Codex" />;
}
