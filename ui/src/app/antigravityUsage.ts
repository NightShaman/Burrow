export const antigravityGroups = ['Gemini Models', 'Claude and GPT models'] as const;
export type AntigravityGroup = (typeof antigravityGroups)[number];

export const antigravityWindowLabels = [
  'Five Hour Limit Remaining',
  'Weekly Limit Remaining',
] as const;

export type AntigravityUsageWindow = {
  key: string;
  group: AntigravityGroup;
  label: (typeof antigravityWindowLabels)[number];
  remainingPercent: number;
  resetAt: string | null;
};
