/** Same-window notification after a successful operator Settings write, not authorization. */
export const mcpAppsSettingsChanged = 'burrow:mcp-apps-settings-changed';

export type McpAppsSettings = {
  enabled: boolean;
  sandboxPort: number | null;
  sandboxPublicOrigin: string | null;
};
export type McpAppsSettingsResponse = {
  ok: true;
  settings: McpAppsSettings;
  effective: {
    status: 'disabled' | 'starting' | 'listening' | 'error';
    sandboxPort: number | null;
    sandboxOrigin: string | null;
    error: string | null;
  };
};
