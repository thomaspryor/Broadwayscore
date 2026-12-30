export const NY: string[];
export const LONDON: string[];
export function titleKey(title: string | null | undefined): string;
export function chooseAnchors(shows: readonly { id: string; title: string; category?: string }[], buzzById: Record<string, unknown>, count?: number): { key: string; title: string; volume: number }[];
