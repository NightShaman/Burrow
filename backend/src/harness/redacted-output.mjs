import { StringDecoder } from 'node:string_decoder';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

// Both stages retain only a delimiter/protected-value lookahead. A redacted
// interval stays open across chunks, including chains of overlapping matches.
async function* decode(source, state) {
  const decoder = new StringDecoder('utf8');
  for await (const chunk of source) { state.originalBytes += chunk.length; yield decoder.write(chunk); }
  yield decoder.end();
}
async function* secretBlocks(source) {
  let pending = '', mode = 'text';
  for await (const chunk of source) {
    pending += chunk;
    let output = '';
    while (pending.length) {
      if (mode === 'attributes') {
        const end = pending.indexOf('>');
        if (end < 0) { pending = ''; break; }
        pending = pending.slice(end + 1); mode = 'block';
      } else if (mode === 'block') {
        const end = pending.toLowerCase().indexOf('</secret>');
        if (end < 0) { pending = pending.slice(-8); break; }
        pending = pending.slice(end + 9); mode = 'text'; output += '</secret>';
      } else {
        const start = pending.toLowerCase().indexOf('<secret');
        if (start < 0) {
          const keep = Math.min(7, pending.length);
          output += pending.slice(0, -keep); pending = pending.slice(-keep); break;
        }
        output += pending.slice(0, start); pending = pending.slice(start);
        if (pending.length < 8) break;
        if (pending[7] === '>' || /\s/u.test(pending[7])) {
          pending = pending.slice(7); mode = 'attributes'; output += '<secret>[redacted]';
        }
        else { output += pending[0]; pending = pending.slice(1); }
      }
    }
    // Avoid encoding a split surrogate when an ordinary tail is retained.
    if (output && /[\uD800-\uDBFF]$/u.test(output)) { pending = output.at(-1) + pending; output = output.slice(0, -1); }
    if (output) yield output;
  }
  if (mode === 'text') {
    // At EOF an opening delimiter may itself be incomplete. Withhold its
    // possible secret suffix, including a bare '<', and disclose redaction.
    const start = pending.lastIndexOf('<');
    if (start >= 0 && '<secret'.startsWith(pending.slice(start).toLowerCase())) {
      yield pending.slice(0, start) + '<secret>[redacted]</secret>';
    } else yield pending;
  } else yield '</secret>'; // Also close an unfinished attribute list.
}
async function* protectedText(source, protectedValues) {
  const secrets = [...new Set(protectedValues.map(value => String(value ?? '')).filter(Boolean))];
  const lookahead = secrets.reduce((max, value) => Math.max(max, value.length), 2);
  let pending = '', covered = 0;
  const consume = final => {
    let output = '', index = 0;
    const stop = final ? pending.length : Math.max(0, pending.length - lookahead);
    while (index < stop) {
      let length = 0;
      for (const secret of secrets) if (pending.startsWith(secret, index)) length = Math.max(length, secret.length);
      if (length) {
        if (covered <= 0) output += '[redacted]';
        covered = Math.max(covered, length);
      }
      const width = pending.codePointAt(index) > 0xffff ? 2 : 1;
      if (covered <= 0) output += pending.slice(index, index + width);
      covered = Math.max(0, covered - width); index += width;
    }
    pending = pending.slice(index);
    return output;
  };
  for await (const chunk of source) { pending += chunk; const output = consume(false); if (output) yield output; }
  const output = consume(true); if (output) yield output;
}

export async function captureRedactedOutput(source, filePath, { protectedValues, maxOutputChars, state, destination }) {
  async function* capture(input) {
    for await (const text of input) {
      state.redactedBytes += Buffer.byteLength(text);
      state.redactedChars += text.length;
      if (state.inline.length < maxOutputChars) {
        const kept = Math.min(text.length, maxOutputChars - state.inline.length);
        state.inline += text.slice(0, kept);
        state.inlineLookahead = text.slice(kept, kept + 10);
      } else if ((state.inlineLookahead || '').length < 10) {
        state.inlineLookahead = (state.inlineLookahead || '') + text.slice(0, 10 - (state.inlineLookahead || '').length);
      }
      yield text;
    }
  }
  destination ??= createWriteStream(filePath, { mode: 0o600 });
  try {
    await pipeline(capture(protectedText(secretBlocks(decode(source, state)), protectedValues)), destination);
    state.complete = true;
  } finally { state.artifactBytes = destination.bytesWritten; }
}
