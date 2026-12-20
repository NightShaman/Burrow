import { createContext, useContext } from 'react';
import type { SessionTurn } from './api';

type ModDirectory = readonly { modId: string; name: string }[];
export const ModDirectoryContext = createContext<ModDirectory>([]);
export const useModDirectory = () => useContext(ModDirectoryContext);

// Session ownership doesn't establish authorship: the operator can reply in the same session.
export function modSpeaker(metadata: SessionTurn['metadata'], mods: ModDirectory = []) {
  if (
    !metadata?.externalTurn &&
    metadata?.source !== 'mod/external' &&
    metadata?.source !== 'mod/follow-through'
  )
    return;
  const owner = metadata.externalTurn?.ownerModId;
  const id = typeof owner === 'string' ? owner.trim() : '';
  const name = mods.find((mod) => mod.modId === id)?.name || id || 'Mod';
  // The catalog publishes names, not artwork. Use a local monogram, never an avatar URL.
  const initials = name
    .match(/[\p{L}\p{N}]+/gu)
    ?.slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join('')
    .toUpperCase();
  return { name, avatar: (id && initials) || '◆' };
}

// Older compact projections keep the source but omit the owner. Core admits only
// the owning Mod for external turns in an owned session. Never apply this to
// ordinary input, follow-through receipts, or turns with their own provenance.
export function displayModMetadata(metadata: SessionTurn['metadata'], ownerModId?: string) {
  return metadata?.source === 'mod/external' && !metadata.externalTurn && ownerModId
    ? { ...metadata, externalTurn: { ownerModId } }
    : metadata;
}
