// A subscription is an optional, nonempty any-of set of registry participant
// tags. An absent declaration preserves the original unfiltered contract.
export function isParticipantTag(tag) {
  return typeof tag === 'string' && /^[a-z0-9][a-z0-9._:-]{0,63}$/.test(tag);
}

export function validSharedParticipantTags(tags) {
  return Array.isArray(tags) && tags.length > 0 && tags.length <= 32
    && [...tags].every(isParticipantTag) && new Set(tags).size === tags.length;
}
