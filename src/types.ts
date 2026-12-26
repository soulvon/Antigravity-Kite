export type OAuthClientKey = 'antigravity_unified' | 'antigravity_gcp' | 'antigravity_personal';
export type OAuthChannelChoice = 'unified' | 'gcp' | 'personal';

export interface StoredChannelToken {
  accessToken: string;
  refreshToken: string;
  expiresAt?: string;
  idToken?: string;
  isGcpTos?: boolean;
  verifiedAtHash?: string;
  verifiedAt?: number;
}

export interface StoredAccount {
  email: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  idToken?: string;
  oauthClientKey?: OAuthClientKey;
  isGcpTos?: boolean;
  channelTokens?: Partial<Record<OAuthClientKey, StoredChannelToken>>;
  apiServerUrl?: string;
  name?: string;
  disabled?: boolean;
  tag?: string;
  tags?: string[];
  importMeta?: { source: 'oauth' | 'local' | 'manual'; importedAt: string };
  usage?: UsageSnapshot;
  projectId?: string;
  health?: AccountHealth;
  verifiedAtHash?: string;
  verifiedAt?: number;
}

export interface AccountHealth {
  status: 'ok' | 'banned' | 'auth_invalid' | 'unknown' | 'unreachable';
  checkedAt: string;
  detail?: string;
}

export interface WebviewMessage { type: string; email?: string; [key: string]: unknown; }
export interface ModelQuota { label: string; modelId: string; remainingPercent: number; resetTime?: string; }
export interface UsageSnapshot {
  minRemainingPercent: number;
  models: ModelQuota[];
  tierId?: string;
  tierCheckedAt?: number;
  availableAICredits?: number;
  loadError?: string;
  updatedAt?: number;
}
