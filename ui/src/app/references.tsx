import { createContext, useContext, useState, type ComponentProps } from 'react';
import type { Root, Parents, Text, Link } from 'mdast';
import { taskHref } from '../features/tasks/taskLinks';
import './references.css';

export type Reference =
  | { kind: 'task'; id: string }
  | { kind: 'message'; agentId: string; sessionId: string; id: string }
  | { kind: 'group'; channelId: string; generation: string; id: string }
  | { kind: 'proof'; agentId: string; sessionId: string; runId: string }
  | { kind: 'forge'; jobId: string; id: string }
  | { kind: 'mod'; modId: string; type: string; id: string };

export function referenceText(ref: Reference) {
  function parts() {
    switch (ref.kind) {
      case 'task':
        return [ref.id];
      case 'message':
        return [ref.agentId, ref.sessionId, ref.id];
      case 'group':
        return [ref.channelId, ref.generation, ref.id];
      case 'proof':
        return [ref.agentId, ref.sessionId, ref.runId];
      case 'forge':
        return [ref.jobId, ref.id];
      case 'mod':
        return [ref.modId, ref.type, ref.id];
    }
  }
  return `[${ref.kind}:${parts().map(encodeURIComponent).join(':')}]`;
}

function valid(value: string, kind: string) {
  return (
    !!value &&
    value === value.trim() &&
    (kind === 'task' || (value !== '.' && value !== '..')) &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
export function parseReference(text: string): Reference | undefined {
  if (!/^\[[^\s\[\]]+\]$/.test(text)) return;
  const [kind, ...parts] = text.slice(1, -1).split(':');
  try {
    if (!parts.every((x) => /^(?:[a-zA-Z0-9_.!~*'()-]|%[a-fA-F0-9]{2})+$/.test(x))) return;
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    const decoded = parts.map(decodeURIComponent);
    if (!decoded.every((value) => valid(value, kind))) return;
    const [a, b, c] = decoded;
    if (kind === 'task' && parts.length === 1) return { kind, id: a };
    if (kind === 'forge' && parts.length === 2 && decoded.every((x) => uuid.test(x)))
      return { kind, jobId: a, id: b };
    if (parts.length !== 3) return;
    if (kind === 'message') return { kind, agentId: a, sessionId: b, id: c };
    if (kind === 'proof') return { kind, agentId: a, sessionId: b, runId: c };
    if (kind === 'group') return { kind, channelId: a, generation: b, id: c };
    if (kind === 'mod' && [a, b].every((x) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x)))
      return { kind, modId: a, type: b, id: c };
  } catch {
    /* Malformed URI components are ordinary text. */
  }
}

const labels = {
  task: 'Task',
  message: 'Message',
  group: 'Group message',
  forge: 'Forge',
  proof: 'Proof',
  mod: 'Mod',
};
const marker = '#burrow-reference=';
export const ReferenceNavigation = createContext<((ref: Reference) => void) | null>(null);
function taskTarget(href: string): Reference | undefined {
  if (!href.startsWith('/?task=') || href.includes('#') || href.includes('&')) return;
  const id = new URLSearchParams(href.slice(2)).get('task');
  if (id && valid(id, 'task')) return { kind: 'task', id };
}

// Work on Markdown text nodes only: no replacement inside code, images or links.
export function referenceLinks() {
  function visit(node: Parents) {
    if (node.type === 'link' || node.type === 'linkReference') return;
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if ('children' in child) visit(child);
      if (child.type !== 'text') continue;
      const value = child.value;
      const result: (Text | Link)[] = [];
      let start = 0;
      for (const match of value.matchAll(
        /\[(?:task|message|group|proof|forge|mod):[^\s\[\]]+\]|(?<![\w/.:])\/\?task=(?:[\w%-]+|\.{1,2}(?![\w%.-]))/g,
      )) {
        const ref = parseReference(match[0]) ?? taskTarget(match[0]);
        if (!ref) continue;
        if (match.index > start)
          result.push({ type: 'text', value: value.slice(start, match.index) });
        const label =
          ref.kind === 'mod'
            ? `${ref.modId.replace(/^burrow-/, '')} · ${ref.type}`
            : labels[ref.kind];
        const id = ref.kind === 'proof' ? ref.runId : ref.id;
        result.push({
          type: 'link',
          url:
            ref.kind === 'task'
              ? taskHref(ref.id)
              : marker + encodeURIComponent(referenceText(ref)),
          children: [
            {
              type: 'text',
              value: `${label} · ${id.length > 16 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id}`,
            },
          ],
        });
        start = match.index + match[0].length;
      }
      if (start) {
        if (start < value.length) result.push({ type: 'text', value: value.slice(start) });
        children.splice(i, 1, ...result);
      }
    }
  }
  return (root: Root) => visit(root);
}
export function ReferenceLink({
  node: _node,
  href = '',
  ...props
}: ComponentProps<'a'> & { node?: unknown }) {
  const open = useContext(ReferenceNavigation);
  let ref = taskTarget(href);
  if (href.startsWith(marker))
    try {
      ref = parseReference(decodeURIComponent(href.slice(marker.length)));
    } catch {
      /* ordinary anchor */
    }
  if (ref && open) {
    const target = ref;
    return (
      <a
        {...props}
        href={href}
        title={referenceText(target)}
        onClick={(e) => {
          e.preventDefault();
          open(target);
        }}
      />
    );
  }
  return <a {...props} href={href} target="_blank" rel="noopener noreferrer" />;
}

export async function copyReference(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Local HTTP and denied clipboard access use the existing browser fallback.
  }
  const previous = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  (previous?.closest('[role="dialog"]') ?? document.body).append(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previous instanceof HTMLElement) previous.focus();
  }
}

export function CopyReference({
  target,
  compact = false,
}: {
  target: Reference;
  compact?: boolean;
}) {
  const [feedback, setFeedback] = useState('');
  const label = feedback || 'Copy reference';
  return (
    <button
      type="button"
      className={compact ? 'copy-message reference-icon' : 'archive-copy-button'}
      aria-label={label}
      title={label}
      onClick={async () => {
        const copied = await copyReference(referenceText(target));
        setFeedback(copied ? 'Reference copied' : 'Copy failed');
        window.setTimeout(() => setFeedback(''), 1600);
      }}
    >
      {compact ? (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            d={
              feedback
                ? feedback === 'Copy failed'
                  ? 'M6 6l12 12M6 18L18 6'
                  : 'M4 12l5 5L20 6'
                : 'M10 14l4-4M8 11l-3 3a4 4 0 0 0 6 6l3-3M16 13l3-3a4 4 0 0 0-6-6l-3 3'
            }
          />
        </svg>
      ) : (
        label
      )}
    </button>
  );
}
