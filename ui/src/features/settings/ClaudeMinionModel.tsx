import { NativeModelEditor } from './NativeModelEditor';

export function ClaudeMinionModel({ resourceId }: { resourceId: string }) {
  return <NativeModelEditor resourceId={resourceId} harness="Claude" />;
}
