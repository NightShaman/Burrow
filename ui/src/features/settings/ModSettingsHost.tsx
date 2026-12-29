import { useSharedSettingsActions } from './SettingsDrafts';
import type { InstructionSnapshot } from './instructionLayers';
import { InstructionPicker } from './InstructionPicker';
import { SettingsEntitySelector, type SettingsEntityItem } from './SettingsEntitySelector';
import type { optimizeAvatar } from '../../app/avatar';
import { enabledAgents } from '../../app/agentCatalog';
import { useConfirm } from '../../app/ConfirmDialog';
import {
  useImperativeUnsavedChanges,
  useUnsavedNavigation,
  type UnsavedDraft,
} from '../../app/UnsavedChanges';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState, useLayoutEffect, useCallback } from 'react';
import type { Agent } from '../../app/types';
import type { projectSkillsBridge } from '../tasks/projectSkills';
import { apiLocal } from '../../app/api';
import { modApi, modAccessApi, mountImperativeSettings } from './ModSettingsImperative';
import {
  validateSettingsContribution,
  type SettingsContribution,
  type SettingsContributionFactory,
} from './SettingsContribution';
import { DeclarativeSection } from './DeclarativeSection';
export { DeclarativeSection } from './DeclarativeSection';

export type ModSettingsSection = {
  id: string;
  label: string;
  layout?: SettingsContribution['sections'][number]['layout'] | 'form-wide' | 'document';
};
type MountResult =
  | void
  | (() => void)
  | { update?: (context: ModSettingsContext) => void; unmount?: () => void };
export type SettingsSurface = {
  replace: (content: Node | Node[]) => void;
  replaceChildren: (...content: Node[]) => void;
  clear: () => void;
};
export type ModEntitySelector = {
  label: string;
  items: readonly SettingsEntityItem[];
  selectedId: string;
  onSelect: (id: string) => void;
  addLabel?: string;
  onAdd?: () => void;
};
export type ModSettingsContext = {
  pickInstructions?: () => Promise<InstructionSnapshot | null>;
  setEntitySelector: (selector: ModEntitySelector | null) => void;
  selectedAgentId?: string;
  modId: string;
  projectSkills: ReturnType<typeof projectSkillsBridge>;
  runtimeScope: 'local';
  section: string;
  agents: readonly Agent[];
  primary: SettingsSurface;
  overflow: SettingsSurface | null;
  confirm: ReturnType<typeof useConfirm>;
  navigate: (proceed: () => void) => void;
  navigateSection: (sectionId: string, beforeNavigate?: () => void) => void;
  setDraft: (draft: UnsavedDraft | null) => void;
  /** True only when Settings owns Save/Discard. Keep local controls on older hosts. */
  sharedActions?: true;
  /** Independent mount-owned draft slots, e.g. one per edited entity. */
  createDraft?: () => { setDraft: (draft: UnsavedDraft | null) => void; dispose: () => void };
  api: <T = unknown>(path: string, init?: RequestInit) => Promise<T>;
  fetchContent: (path: string, init?: RequestInit) => Promise<Response>;
  accessApi: <T = unknown>(init?: RequestInit) => Promise<T>;
  refreshAgents: () => Promise<void>;
  optimizeAvatar: typeof optimizeAvatar;
  saveAgentExecutionEnvironment: (
    agentId: string,
    executionEnvironment: Agent['executionEnvironment'],
  ) => Promise<void>;
};
export type SettingsActionContext = {
  readAgents: () => Promise<readonly Agent[]>;
  saveAgentExecutionConfiguration: (
    agentId: string,
    configuration: Pick<
      Agent,
      'executionTargets' | 'defaultExecutionTargetId' | 'executionEnvironment'
    >,
  ) => Promise<void>;
};

export type ModSettingsModule = {
  settingsSections?: ModSettingsSection[];
  mountSettings?: (context: ModSettingsContext) => MountResult | Promise<MountResult>;
  settingsContribution?: unknown;
  createSettingsContribution?: SettingsContributionFactory;
  handleSettingsAction?: (
    actionId: string,
    values: Record<string, string | boolean>,
    context?: SettingsActionContext,
  ) => void | Promise<void>;
};

function validSections(value: unknown): ModSettingsSection[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.id !== 'string' ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id) ||
      typeof item.label !== 'string' ||
      !item.label.trim() ||
      seen.has(item.id)
    )
      return [];
    seen.add(item.id);
    return [
      {
        id: item.id,
        label: item.label.trim(),
        ...(item.layout === 'form' ||
        item.layout === 'form-wide' ||
        item.layout === 'document' ||
        item.layout === 'form-inventory'
          ? {
              layout: item.layout as 'form' | 'form-wide' | 'form-inventory' | 'document',
            }
          : {}),
      },
    ];
  });
}

function settingsFactoryContext(modId: string, agents: readonly Agent[]) {
  return { api: modApi(modId), accessApi: modAccessApi(modId), agents };
}

export function ModSettingsHost(props: Parameters<typeof SettingsOwner>[0]) {
  return <SettingsOwner key={JSON.stringify([props.modId, props.settingsUrl])} {...props} />;
}
function SettingsOwner({
  selectedAgentId,
  modId,
  settingsUrl,
  agents,
  onAgentsChanged,
  navigationTarget,
  overflowTarget,
  selectorTarget,
  onSelectorVisibilityChange,
  selectedSectionId,
  onResolveDefault,
  onSectionChange,
}: {
  selectedAgentId?: string;
  modId: string;
  settingsUrl: string;
  agents: Agent[];
  onAgentsChanged: () => Promise<void>;
  navigationTarget: HTMLElement | null;
  overflowTarget: HTMLElement | null;
  selectorTarget?: HTMLElement | null;
  onSelectorVisibilityChange?: (visible: boolean) => void;
  selectedSectionId?: string;
  onResolveDefault?: (first: string) => void;
  onSectionChange?: (sectionId: string) => void;
}) {
  type Request = { signal: AbortSignal; finish: (result: InstructionSnapshot | null) => void };
  const pending = useRef<Request | null>(null);
  const [picker, setPicker] = useState<Request | null>(null);
  const requestInstructions = useCallback(
    (signal: AbortSignal) =>
      new Promise<InstructionSnapshot | null>((resolve) => {
        if (signal.aborted || pending.current) {
          resolve(null);
          return;
        }
        const cancel = () => request.finish(null);
        const request: Request = {
          signal,
          finish(result) {
            if (pending.current !== request) return;
            signal.removeEventListener('abort', cancel);
            pending.current = null;
            setPicker(null);
            resolve(signal.aborted ? null : result);
          },
        };
        signal.addEventListener('abort', cancel, { once: true });
        pending.current = request;
        setPicker(request);
      }),
    [],
  );

  const primaryRef = useRef<HTMLDivElement>(null);
  const confirm = useConfirm();
  const sharedActions = useSharedSettingsActions();
  const navigate = useUnsavedNavigation();
  const createDraft = useImperativeUnsavedChanges();
  const [module, setModule] = useState<ModSettingsModule | null>(null);
  const [contribution, setContribution] = useState<SettingsContribution | null>(null);
  const [sections, setSections] = useState<ModSettingsSection[]>([]);
  const [section, setSection] = useState('');
  useLayoutEffect(
    () => () => pending.current?.finish(null),
    [selectedSectionId, selectedAgentId, section],
  );
  const [error, setError] = useState('');
  const [entitySelector, setEntitySelector] = useState<ModEntitySelector | null>(null);
  // The header belongs to the loaded settings owner, not an individual section.
  // Keep its DOM/scroll position while the next section publishes fresh callbacks.
  useEffect(() => {
    setEntitySelector(null);
  }, [settingsUrl, modId, selectedAgentId]);
  useEffect(() => {
    onSelectorVisibilityChange?.(Boolean(entitySelector));
    return () => onSelectorVisibilityChange?.(false);
  }, [Boolean(entitySelector), onSelectorVisibilityChange]);
  const agentsRef = useRef(agents);
  const onAgentsChangedRef = useRef(onAgentsChanged);
  const onSectionChangeRef = useRef(onSectionChange);
  onSectionChangeRef.current = onSectionChange;
  agentsRef.current = agents;
  onAgentsChangedRef.current = onAgentsChanged;

  useEffect(() => {
    let active = true;
    setModule(null);
    setContribution(null);
    setSections([]);
    setSection('');
    setError('');
    void import(/* @vite-ignore */ settingsUrl)
      .then(async (loaded: ModSettingsModule) => {
        if (!active) return;
        const staticContribution = validateSettingsContribution(loaded.settingsContribution);
        const contribution = loaded.createSettingsContribution
          ? validateSettingsContribution(
              await loaded.createSettingsContribution(
                settingsFactoryContext(modId, agentsRef.current),
              ),
            )
          : staticContribution;
        if (!active) return;
        const next = contribution?.sections ?? validSections(loaded.settingsSections);
        if ((!contribution && typeof loaded.mountSettings !== 'function') || !next.length)
          throw new Error(
            'The mod settings entry does not implement the Burrow settings contract.',
          );
        const match = next.find((item) => item.id === selectedSectionId);
        if (!match) onResolveDefault?.(next[0].id);
        const initialSection = match?.id ?? next[0].id;
        // A module namespace can be reused across remounts. Wrap it so every
        // load has a distinct React state identity, even when its URL is unchanged.
        setModule({ ...loaded });
        setContribution(contribution);
        setSections(next);
        setSection(initialSection);
      })
      .catch((cause) => {
        if (active)
          setError(cause instanceof Error ? cause.message : 'Could not load mod settings.');
      });
    return () => {
      active = false;
    };
  }, [settingsUrl, modId]);

  useEffect(() => {
    if (!selectedSectionId || !sections.some((item) => item.id === selectedSectionId)) return;
    setSection(selectedSectionId);
  }, [selectedSectionId, sections]);

  const selectSection = (sectionId: string) => {
    if (sectionId === section) return;
    if (sharedActions && onSectionChange) return onSectionChange(sectionId);
    navigate(() => {
      setSection(sectionId);
      onSectionChange?.(sectionId);
    });
  };

  useEffect(() => {
    const primary = primaryRef.current;
    const definition = contribution?.sections.find((item) => item.id === section);
    const hasDeclarativeContent = Boolean(
      definition &&
        (definition.layout === 'form'
          ? definition.fields?.length || definition.actions?.length
          : definition.items?.length),
    );
    if (hasDeclarativeContent || !module?.mountSettings) {
      setEntitySelector(null);
      return;
    }
    if (!primary || !section) return;
    return mountImperativeSettings({
      requestInstructions,
      primary,
      overflowTarget,
      module,
      section,
      selectedAgentId,
      modId,
      sections,
      agentsRef,
      onAgentsChangedRef,
      onSectionChangeRef,
      confirm,
      navigate,
      createDraft,
      sharedActions,
      setEntitySelector,
      setSection,
      setError,
    });
  }, [
    module,
    contribution,
    section,
    selectedAgentId,
    modId,
    overflowTarget,
    confirm,
    navigate,
    createDraft,
    sharedActions,
  ]);

  // Semantic layout metadata, not a new surface: imperative portal targets must
  // keep their identity when sections change or a contribution refreshes.
  const activeDefinition = contribution?.sections.find((item) => item.id === section);
  const hasDeclarativeContent = Boolean(
    activeDefinition &&
      (activeDefinition.layout === 'form'
        ? activeDefinition.fields?.length || activeDefinition.actions?.length
        : activeDefinition.items?.length),
  );
  const surfaceLayout =
    activeDefinition && (hasDeclarativeContent || !module?.mountSettings)
      ? activeDefinition.layout
      : 'imperative';
  const imperativeLayout = !hasDeclarativeContent
    ? validSections(module?.settingsSections).find((item) => item.id === section)?.layout
    : undefined;
  return (
    <>
      {picker && <InstructionPicker {...picker} modId={modId} settingsUrl={settingsUrl} />}
      {entitySelector &&
        (selectorTarget ? (
          createPortal(
            <SettingsEntitySelector
              label={entitySelector.label}
              noun={entitySelector.label.toLowerCase()}
              items={entitySelector.items}
              selectedId={entitySelector.selectedId}
              onSelect={entitySelector.onSelect}
              action={
                entitySelector.onAdd && entitySelector.addLabel ? (
                  <button type="button" className="primary" onClick={entitySelector.onAdd}>
                    {entitySelector.addLabel}
                  </button>
                ) : undefined
              }
            />,
            selectorTarget,
          )
        ) : (
          <SettingsEntitySelector
            label={entitySelector.label}
            noun={entitySelector.label.toLowerCase()}
            items={entitySelector.items}
            selectedId={entitySelector.selectedId}
            onSelect={entitySelector.onSelect}
            action={
              entitySelector.onAdd && entitySelector.addLabel ? (
                <button type="button" className="primary" onClick={entitySelector.onAdd}>
                  {entitySelector.addLabel}
                </button>
              ) : undefined
            }
          />
        ))}
      {navigationTarget &&
        createPortal(
          <nav
            className="settings-prototype-section-items"
            aria-label={`${modId} settings sections`}
          >
            {sections.map((item) => (
              <button
                type="button"
                className={section === item.id ? 'active' : ''}
                aria-current={section === item.id ? 'page' : undefined}
                onClick={() => selectSection(item.id)}
                key={item.id}
              >
                {item.label}
              </button>
            ))}
          </nav>,
          navigationTarget,
        )}
      {error && (
        <section className="setting-section">
          <h2>Mod settings unavailable</h2>
          <p className="settings-request-error" role="alert">
            {error}
          </p>
        </section>
      )}
      <div
        ref={primaryRef}
        className="mod-settings-mount"
        data-mod-id={modId}
        data-settings-layout={imperativeLayout ?? surfaceLayout}
      >
        {contribution && surfaceLayout !== 'imperative' && (
          <DeclarativeSection
            key={section}
            contribution={contribution}
            module={{
              ...module,
              handleSettingsAction: async (actionId, values) => {
                if (typeof module?.handleSettingsAction !== 'function')
                  throw new Error('The mod does not provide an action handler.');
                await module.handleSettingsAction(actionId, values, {
                  readAgents: async () =>
                    (await apiLocal<{ agents: Agent[] }>('/api/agents')).agents,
                  saveAgentExecutionConfiguration: async (agentId, configuration) => {
                    await apiLocal(`/api/agents/${encodeURIComponent(agentId)}`, {
                      method: 'PATCH',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify(configuration),
                    });
                  },
                });
                if (module?.createSettingsContribution) {
                  try {
                    const { agents: currentAgents } = await apiLocal<{
                      agents: Agent[];
                    }>('/api/agents');
                    const refreshed = validateSettingsContribution(
                      await module.createSettingsContribution(
                        settingsFactoryContext(modId, enabledAgents(currentAgents)),
                      ),
                    );
                    void onAgentsChangedRef.current();
                    if (!refreshed) throw new Error('Invalid settings response.');
                    setContribution(refreshed);
                    setError('');
                  } catch {
                    setError(
                      'Saved, but could not refresh settings. Reopen Settings to reload the inventory.',
                    );
                  }
                }
              },
            }}
            section={sections.find((item) => item.id === section) ?? sections[0]}
            overflowTarget={overflowTarget}
          />
        )}
      </div>
    </>
  );
}
