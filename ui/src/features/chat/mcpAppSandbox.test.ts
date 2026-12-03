import { describe, expect, it } from 'vitest';
import { createMcpAppSandbox, mcpAppSandboxUrl } from './mcpAppSandbox';

const path = '/_burrow/mcp-app-sandbox/' + 'a'.repeat(43);
const identity = 'b'.repeat(43);
describe('Core-issued dedicated sandbox capability', () => {
  it.each([
    ['http://localhost:4200/chat', 'http://localhost:4201'],
    ['http://127.0.0.1:4200/chat', 'http://127.0.0.1:4201'],
    ['http://10.10.20.105:4200/chat', 'http://10.10.20.105:4201'],
    ['http://[::1]:4200/chat', 'http://[::1]:4201'],
    ['https://burrow.example/chat', 'https://sandbox.example'],
    ['https://burrow.example:8443/chat', 'https://burrow.example:8444'],
    ['http://burrow.example/chat', 'https://sandbox.example'],
  ])('accepts a distinct absolute web origin: %s → %s', (host, origin) => {
    expect(mcpAppSandboxUrl(origin + path, host).href).toBe(origin + path);
  });
  it.each([
    '/_burrow/mcp-app-sandbox/' + 'a'.repeat(43),
    '//sandbox.example' + path,
    'https://sandbox.example' + path + '?ticket=ignored',
    'https://sandbox.example' + path + '#ignored',
    'https://sandbox.example' + path + '/',
    'https://sandbox.example' + path.slice(0, -1),
    'https://sandbox.example' + path + 'a',
    'https://sandbox.example' + path.replace('sandbox/', 'sandbox/../'),
    'https://sandbox.example' + path.replace('sandbox/', 'sandbox/%2e%2e/'),
    'https://sandbox.example' + path.replace('sandbox/', 'sandbox/%2f'),
    'https://sandbox.example' + path.replace('sandbox/', 'sandbox/\\'),
    'https://sandbox.example/_burrow/mcp-app-document/' + 'a'.repeat(43),
    'https://sandbox.example/api/mcp/apps/a/resource',
    'https://sandbox.example' + path + '?',
    'https://sandbox.example' + path + '#',
    'https://sandbox.example' + path + ' ',
    'https://user:pass@sandbox.example' + path,
    'data:text/html,untrusted',
    'javascript:alert(1)',
    'blob:https://sandbox.example/id',
    'https://sandbox.example/_burrow/mcp-app-sandbox/' + 'a'.repeat(42) + '=',
  ])('rejects arbitrary and noncanonical relay addresses: %s', (value) => {
    expect(() => mcpAppSandboxUrl(value, 'https://burrow.example/chat')).toThrow();
  });
  it('rejects the effective Core origin, including default-port equivalence, and mixed content', () => {
    for (const value of [
      'https://burrow.example' + path,
      'https://burrow.example:443' + path,
      'http://sandbox.example' + path,
    ])
      expect(() => mcpAppSandboxUrl(value, 'https://burrow.example/chat')).toThrow();
  });
  it('rejects unsupported and credential-bearing host URLs', () => {
    for (const host of ['file:///app', 'data:text/html,app', 'https://u:p@burrow.example'])
      expect(() => mcpAppSandboxUrl('https://sandbox.example' + path, host)).toThrow();
  });
  it('uses only the backend-issued relay URL and independent 43-character identity', () => {
    const value = 'http://sandbox.localhost:4201' + path;
    expect(createMcpAppSandbox(value, identity)).toEqual({
      url: value,
      origin: 'http://sandbox.localhost:4201',
      bootstrapId: identity,
    });
    for (const bad of [
      '',
      'a'.repeat(42),
      'a'.repeat(44),
      'a'.repeat(42) + '=',
      'a'.repeat(42) + ' ',
    ])
      expect(() => createMcpAppSandbox(value, bad)).toThrow();
  });
});
