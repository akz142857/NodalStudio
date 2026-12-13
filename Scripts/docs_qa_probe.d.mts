export const files: Record<string, string>;
export const cases: { question: string; paths: string[] }[];
export function measure(folderKey: string): Promise<{ question: string; ms: number; ok: boolean; listed: string[] }[]>;
