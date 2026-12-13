type HeaderOption = { id: string; label: string };
export type ArchiveHeader = {
  searchPlaceholder?: string;
  searchMaxLength?: number;
  participantLabel?: string;
  participants: HeaderOption[];
  participantsStatus?: string;
  participantsDisabled?: boolean;
  categories: HeaderOption[];
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid archive header configuration.');
  }
  return value as Record<string, unknown>;
}

function options(value: unknown): HeaderOption[] {
  if (!Array.isArray(value)) throw new Error('Invalid archive header options.');
  const ids = new Set<string>();
  // Use Array.from so holes are checked as invalid options, not skipped.
  return Array.from(value, (item: unknown) => {
    const { id, label } = record(item);
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      ids.has(id) ||
      typeof label !== 'string' ||
      !label.trim()
    ) {
      throw new Error('Invalid archive header option.');
    }
    ids.add(id);
    return { id, label };
  });
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || typeof value === 'string') return value;
  throw new Error('Invalid archive header text.');
}

/** Only pass validated, host-owned primitives to the native React controls. */
export function normalizeArchiveHeader(input: unknown): ArchiveHeader {
  const value = record(input);
  const { participantsDisabled, searchMaxLength } = value;
  if (participantsDisabled !== undefined && typeof participantsDisabled !== 'boolean') {
    throw new Error('Invalid archive participant setting.');
  }
  if (
    searchMaxLength !== undefined &&
    (typeof searchMaxLength !== 'number' ||
      !Number.isInteger(searchMaxLength) ||
      searchMaxLength < 0 ||
      searchMaxLength > 2147483647)
  ) {
    throw new Error('Invalid archive search length.');
  }
  return {
    categories: options(value.categories),
    participants: options(value.participants),
    searchPlaceholder: optionalString(value.searchPlaceholder),
    searchMaxLength,
    participantLabel: optionalString(value.participantLabel),
    participantsStatus: optionalString(value.participantsStatus),
    participantsDisabled,
  };
}
