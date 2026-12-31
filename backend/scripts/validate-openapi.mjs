#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createConfig, lintFromString, parseYaml } from '@redocly/openapi-core';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const file = path.join(root, 'docs', 'openapi.json');
const config = await createConfig({
  extends: ['recommended'],
  rules: {
    // Authentication is runtime-configurable (none, trusted-proxy, basic, OIDC),
    // so a single OpenAPI security scheme would misrepresent the deployed contract.
    'security-defined': 'off',
    'operation-4xx-response': 'off',
    'info-license': 'off',
    'tag-description': 'off',
    'no-unused-components': 'off',
  },
}, { configPath: file });

// Redocly closes each conditional branch independently for examples and
// checks required names locally. Make implicit JSON Schema defaults explicit
// only on the lint copy: generators must see the original closed parent.
function lintView(view) {
  const { ScheduledJobCreate: create, ScheduledJobTriggerResponse: trigger, GlobalMinionSettingsUpdate: global } = view.components.schemas;
  if (create.additionalProperties === false) {
    for (const branch of create.allOf) {
      for (const part of [branch.then, branch.else, branch.then?.then, branch.then?.else]) {
        if (part?.properties && !Object.hasOwn(part, 'additionalProperties') && !Object.hasOwn(part, 'unevaluatedProperties')) {
          part.additionalProperties = true;
        }
      }
    }
  }
  for (const [parent, key] of [[create, 'targetMode'], [trigger, 'reason']]) {
    for (const { then } of parent.allOf) {
      if (then?.required?.includes(key) && Object.hasOwn(parent.properties, key) &&
          (then.additionalProperties === true || !Object.hasOwn(then, 'additionalProperties')) &&
          !Object.hasOwn(then, 'unevaluatedProperties') && !Object.hasOwn(then.properties, key)) {
        then.properties[key] = {};
      }
    }
  }
  // These names are tested for presence *inside not*, never accepted inputs.
  const oauth = view.paths['/api/settings/model-connections/antigravity-oauth/start'].post.requestBody.content['application/json'].schema;
  for (const [schema, keys] of [[global, ['overrideEnabled', 'profileOverrides']], [oauth.oneOf[2], ['provider', 'connectionId']]]) {
    for (const test of schema.not.anyOf) {
      const [key] = test.required;
      if (keys.includes(key) && Object.keys(test).length === 1) test.properties = { [key]: {} };
    }
  }
  return view;
}

// Redocly reports only the first earlier ambiguous template per path, ignoring
// methods. Check the entire reviewed cross-product, including hidden overlaps.
const modActions = ['auto-update', 'install', 'enable', 'disable', 'uninstall'];
const overlaps = [
  ...modActions.flatMap(action => ['sources/{sourceId}', 'operations/{operationId}'].map(resource =>
    [`/api/mod-management/{modId}/${action}`, `/api/mod-management/${resource}`])),
  ['/api/agents/{agentId}/change-history/{revisionId}/restore', '/api/agents/{agentId}/change-history/runs/{runId}'],
];

export async function validateOpenApi(input, raw = false) {
  // Use Redocly’s parser before normalization: JSON.parse silently drops duplicate keys.
  const doc = parseYaml(input);
  const source = raw ? input : JSON.stringify(lintView(doc));
  const problems = await lintFromString({ source, absoluteRef: file, config });
  if (raw) return problems;
  const reviewed = new Set();
  for (const [a, b] of overlaps) {
    const left = doc.paths[a];
    const right = doc.paths[b];
    if (!left || !right || left.$ref || right.$ref) continue;
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace'];
    const shared = methods.filter(method => left[method] && right[method]);
    if (shared.length) {
      problems.push({ severity: 'error', ruleId: 'method-collision', message: `${shared.join(', ').toUpperCase()} overlaps: ${a} and ${b}` });
    } else {
      reviewed.add(`\`${a}\` and \`${b}\`.`);
      reviewed.add(`\`${b}\` and \`${a}\`.`);
    }
  }
  return problems.filter(p => !(p.severity === 'warn' && p.ruleId === 'no-ambiguous-paths' &&
    [...reviewed].some(pair => p.message.endsWith(pair))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = await validateOpenApi(await readFile(file, 'utf8'), process.argv.includes('--raw'));
  const errors = problems.filter(p => p.severity === 'error').length;
  const warnings = problems.filter(p => ['warn', 'warning'].includes(p.severity)).length;
  for (const p of problems) console.error(`${p.severity}: ${p.ruleId} ${p.location?.[0]?.pointer ?? ''} ${p.message}`);
  console.log(`OpenAPI validation ${errors ? 'failed' : 'passed'} (${errors} errors, ${warnings} warnings).`);
  if (errors) process.exitCode = 1;
}
