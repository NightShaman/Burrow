import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { callMcpApp, loadMcpApp, type McpAppDescriptor } from './mcpApps';
import {
  connectMcpApp,
  MCP_APP_MAX_HEIGHT,
  type McpAppHostContext,
  type McpAppResource,
} from './mcpAppBridge';
import { mcpAppsSettingsChanged, type McpAppsSettingsResponse } from '../../app/mcpAppsSettings';
import './mcpApps.css';

type LinkRequest = { url: string; resolve: () => void; reject: (error: Error) => void };

function hostContext(element: HTMLElement): McpAppHostContext {
  const style = getComputedStyle(element);
  const token = (name: string) => style.getPropertyValue(name).trim();
  return {
    theme: style.colorScheme === 'light' ? 'light' : 'dark',
    containerDimensions: {
      width: Math.round(element.getBoundingClientRect().width),
      maxHeight: MCP_APP_MAX_HEIGHT,
    },
    styles: {
      variables: {
        '--color-background-primary': token('--surface'),
        '--color-background-secondary': token('--surface-raised'),
        '--color-background-tertiary': token('--surface-hover'),
        '--color-text-primary': token('--text-strong'),
        '--color-text-secondary': token('--text'),
        '--color-text-tertiary': token('--muted'),
        '--color-border-primary': token('--line'),
        '--color-border-secondary': token('--line'),
        '--font-sans': style.fontFamily,
        '--font-mono': 'ui-monospace, SFMono-Regular, Consolas, monospace',
      },
    },
  };
}

function McpAppFrame({
  app,
  resource,
  onError,
  shutdownRef,
}: {
  app: McpAppDescriptor;
  resource: McpAppResource;
  onError: (error: string) => void;
  shutdownRef: { current: (() => Promise<void>) | null };
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(240);
  const [link, setLink] = useState<LinkRequest | null>(null);
  const linkRef = useRef<LinkRequest | null>(null);
  const errorRef = useRef(onError);
  errorRef.current = onError;
  useLayoutEffect(() => {
    const iframe = frameRef.current;
    const container = containerRef.current;
    if (!iframe || !container) return;
    iframe.setAttribute('credentialless', '');
    const bridge = connectMcpApp({
      iframe,
      resource,
      hostContext: hostContext(container),
      rpc: (method, params, signal) => callMcpApp(app.appId, method, params, signal),
      openLink: (url) =>
        new Promise<void>((resolve, reject) => {
          if (linkRef.current) {
            reject(new Error('Another link request is pending.'));
            return;
          }
          linkRef.current = { url, resolve, reject };
          setLink(linkRef.current);
        }),
      onReady: () => setReady(true),
      onError: (message) => errorRef.current(message),
      onSize: setHeight,
    });
    shutdownRef.current = bridge.close;
    const update = () => bridge.updateContext(hostContext(container));
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    resize?.observe(container);
    const themeRoot = container.closest('[data-theme]');
    const theme = new MutationObserver(update);
    if (themeRoot)
      theme.observe(themeRoot, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => {
      // Layout-effect cleanup sends teardown before React detaches the frame.
      bridge.dispose();
      shutdownRef.current = null;
      resize?.disconnect();
      theme.disconnect();
      linkRef.current?.reject(new Error('The App was closed.'));
      linkRef.current = null;
    };
  }, [app.appId, resource, shutdownRef]);
  const finishLink = (accepted: boolean) => {
    const request = linkRef.current;
    linkRef.current = null;
    setLink(null);
    if (accepted) request?.resolve();
    else request?.reject(new Error('Link opening was cancelled.'));
  };
  return (
    <div className="mcp-app-content" ref={containerRef} aria-busy={!ready}>
      {!ready && (
        <p className="mcp-app-state" role="status">
          Starting App…
        </p>
      )}
      <iframe
        ref={frameRef}
        title={`${app.title || app.provider || 'MCP'} App`}
        className="mcp-app-frame"
        sandbox="allow-scripts allow-same-origin"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'"
        referrerPolicy="no-referrer"
        style={{ height }}
      />
      {link && (
        <div className="mcp-app-link" role="group" aria-label="App link request">
          <a
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => finishLink(true)}
          >
            Open {new URL(link.url).hostname}
          </a>
          <button type="button" className="secondary" onClick={() => finishLink(false)}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

/** Apps stay outside collapsed receipts; ordinary tool activity remains untouched. */
export function McpAppCard({ app }: { app: McpAppDescriptor }) {
  const root = useRef<HTMLElement>(null);
  const contentId = useId();
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const [open, setOpen] = useState(true);
  const [closing, setClosing] = useState(false);
  const shutdownRef = useRef<(() => Promise<void>) | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [retry, setRetry] = useState(0);
  const [resource, setResource] = useState<McpAppResource | null>(null);
  const resourceRequest = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [unavailable, setUnavailable] = useState('');
  useEffect(() => {
    const changed = (event: Event) => {
      const response = (event as CustomEvent<McpAppsSettingsResponse>).detail;
      if (typeof response?.settings?.enabled !== 'boolean' || !response.effective) return;
      // close() synchronously rejects new RPC; unmount also disposes the port.
      // This is presentation invalidation only. Core independently authorizes every RPC.
      void shutdownRef.current?.();
      resourceRequest.current?.abort();
      setResource(null);
      setError('');
      setUnavailable(
        !response.settings.enabled
          ? 'MCP Apps are disabled.'
          : response.effective.status === 'listening'
            ? ''
            : response.effective.error || 'The App sandbox is not ready.',
      );
      setSettingsRevision((value) => value + 1);
    };
    window.addEventListener(mcpAppsSettingsChanged, changed);
    return () => window.removeEventListener(mcpAppsSettingsChanged, changed);
  }, []);
  useEffect(() => {
    if (visible || !root.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '160px' },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!open || !visible || unavailable) return;
    const controller = new AbortController();
    resourceRequest.current = controller;
    setResource(null);
    setError('');
    void loadMcpApp(app.appId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setResource(result);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : 'The App is unavailable.');
      });
    return () => {
      controller.abort();
      if (resourceRequest.current === controller) resourceRequest.current = null;
    };
  }, [app.appId, open, visible, retry, settingsRevision, unavailable]);
  const retryLoad = () => {
    resourceRequest.current?.abort();
    setResource(null);
    setError('');
    setUnavailable('');
    setRetry((value) => value + 1);
  };
  return (
    <section
      ref={root}
      className={`mcp-app${resource?.ui?.prefersBorder === false ? ' mcp-app-borderless' : ''}`}
      aria-label={`${app.title || app.provider || 'MCP'} interactive App`}
    >
      <header className="mcp-app-header">
        <div>
          <strong>{app.title || 'Interactive App'}</strong>
          <span className="mcp-app-provider">
            {app.provider ? `MCP · ${app.provider}` : 'MCP App'}
          </span>
        </div>
        <button
          type="button"
          className="secondary"
          aria-expanded={open}
          aria-controls={contentId}
          disabled={closing}
          onClick={async () => {
            if (open && shutdownRef.current) {
              setClosing(true);
              await shutdownRef.current();
              if (!mounted.current) return;
            }
            setResource(null);
            setError('');
            if (!open) setUnavailable('');
            setOpen((value) => !value);
            setClosing(false);
          }}
        >
          {closing ? 'Closing…' : open ? 'Hide app' : 'Open app'}
        </button>
      </header>
      {open && (
        <div id={contentId}>
          {unavailable ? (
            <div className="mcp-app-state" role="status">
              <span>{unavailable}</span>
              <button type="button" className="secondary" onClick={retryLoad}>
                Retry
              </button>
            </div>
          ) : error ? (
            <div className="mcp-app-state" role="status">
              <span>App unavailable. {error}</span>
              <button type="button" className="secondary" onClick={retryLoad}>
                Retry
              </button>
            </div>
          ) : resource ? (
            <McpAppFrame
              app={app}
              resource={resource}
              onError={setError}
              shutdownRef={shutdownRef}
            />
          ) : (
            <p className="mcp-app-state" role="status">
              Loading App…
            </p>
          )}
        </div>
      )}
    </section>
  );
}
