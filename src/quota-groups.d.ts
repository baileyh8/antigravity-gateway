type GroupIdentity = { id?: string; displayName?: string };
export function quotaGroupKind(group: GroupIdentity): 'gemini' | 'gemini-robin' | 'claude-gpt' | 'retired-argon' | 'other';
export function currentQuotaGroups<T extends GroupIdentity>(groups?: T[]): T[];
