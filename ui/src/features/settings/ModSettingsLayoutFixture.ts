import type { ModSettingsContext, ModSettingsModule } from './ModSettingsHost';
import type { SettingsContributionContext } from './SettingsContribution';

// Real dynamic-import entry; delegate to test-owned spies without mocking the module loader.
function testFixture() {
  return (
    globalThis as typeof globalThis & {
      __modSettingsLayoutFixture: Required<
        Pick<ModSettingsModule, 'createSettingsContribution' | 'mountSettings'>
      >;
    }
  ).__modSettingsLayoutFixture;
}

export const settingsSections = [
  { id: 'main', label: 'Main', layout: 'form-inventory' },
  { id: 'overview', label: 'Overview', layout: 'form' },
  { id: 'documents', label: 'Documents', layout: 'document' },
  { id: 'advanced', label: 'Advanced', layout: 'form-inventory' },
  { id: 'legacy', label: 'Legacy', layout: 'unsupported' },
];

export function createSettingsContribution(context: SettingsContributionContext) {
  return testFixture().createSettingsContribution(context);
}

export function mountSettings(context: ModSettingsContext) {
  return testFixture().mountSettings(context);
}
