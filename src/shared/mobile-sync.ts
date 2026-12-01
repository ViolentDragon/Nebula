export interface MobileSyncStatus {
  enabled: boolean;
  addresses: string[];
  url: string | null;
  code: string | null;
  error: string | null;
}
