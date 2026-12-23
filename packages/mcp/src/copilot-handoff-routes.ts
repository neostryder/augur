export const COPILOT_PROVIDER = 'm365-copilot';
export const COPILOT_LANDING_PAGE = 'https://copilot.cloud.microsoft/home';

export const COPILOT_ROUTES = {
  'm365-gpt': { label: 'm365-copilot/latest-gpt', id: 'latest-gpt', name: 'Latest GPT' },
  'm365-opus': { label: 'm365-copilot/latest-opus', id: 'latest-opus', name: 'Latest Opus' },
  'm365-auto': { label: 'm365-copilot/auto', id: 'auto', name: 'Auto' },
} as const;

export type CopilotRoute = keyof typeof COPILOT_ROUTES;
