import { api, jsonMutation } from '../../app/api';
import type { McpAppResource } from './mcpAppBridge';
import { createMcpAppSandbox } from './mcpAppSandbox';

/** A reference issued by Core, not metadata extracted from arbitrary tool output. */
export type McpAppDescriptor = {
  appId: string;
  resourceUri: string;
  title?: string;
  provider?: string;
};
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
export function mcpAppDescriptor(value: unknown): McpAppDescriptor | undefined {
  if (
    !object(value) ||
    typeof value.appId !== 'string' ||
    !value.appId ||
    value.appId.length > 256 ||
    typeof value.resourceUri !== 'string' ||
    !value.resourceUri.startsWith('ui://')
  )
    return undefined;
  return {
    appId: value.appId,
    resourceUri: value.resourceUri,
    ...(typeof value.title === 'string' ? { title: value.title.slice(0, 256) } : {}),
    ...(typeof value.provider === 'string' ? { provider: value.provider.slice(0, 128) } : {}),
  };
}

export async function loadMcpApp(appId: string, signal: AbortSignal): Promise<McpAppResource> {
  const response = await api<{ app: unknown }>(
    `/api/mcp/apps/${encodeURIComponent(appId)}/resource`,
    { signal },
  );
  const app = response.app;
  if (
    !object(app) ||
    app.mimeType !== 'text/html;profile=mcp-app' ||
    typeof app.html !== 'string' ||
    app.html.length > 2097152 ||
    typeof app.sandboxUrl !== 'string' ||
    typeof app.bootstrapId !== 'string' ||
    !object(app.tool) ||
    typeof app.tool.name !== 'string' ||
    !object(app.input) ||
    !object(app.result) ||
    !Array.isArray(app.result.content)
  )
    throw new Error('The App resource is not supported.');
  createMcpAppSandbox(app.sandboxUrl, app.bootstrapId);
  return app as McpAppResource;
}

export async function callMcpApp(
  appId: string,
  method: 'tools/call' | 'resources/read',
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  // SDK transport metadata (for example progressToken) is not part of Core's
  // strict REST contract. Project supported fields without mutating the App request.
  const rpcParams =
    method === 'tools/call'
      ? {
          name: params.name,
          ...(params.arguments === undefined ? {} : { arguments: params.arguments }),
        }
      : { uri: params.uri };
  const response = await api<{ result: unknown }>(
    `/api/mcp/apps/${encodeURIComponent(appId)}/rpc`,
    jsonMutation('POST', { method, params: rpcParams }, { signal }),
  );
  if (!Object.prototype.hasOwnProperty.call(response, 'result'))
    throw new Error('The App request returned an invalid response.');
  return response.result;
}
