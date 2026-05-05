export interface SyncFile {
  path: string;
  content: string;
  checksum: string;
  clientUpdatedAt?: string;
  isBinary?: boolean;
  mimeType?: string;
}

export interface RenameRecord {
  from: string;
  to: string;
}

export interface SyncRequest {
  siteId: string;
  files: SyncFile[];
  deletedPaths?: string[];
  renames?: RenameRecord[];
  deviceId?: string;
  deviceLabel?: string;
  cursor?: string | null;
}

export interface PullFile {
  path: string;
  content: string;
  checksum: string;
  clientUpdatedAt: string;
  isBinary: boolean;
  mimeType?: string;
}

export interface ConflictRecord {
  path: string;
  serverClientUpdatedAt: string;
}

export interface SyncResponse {
  success: boolean;
  processed: number;
  errors: Array<{ path: string; message: string }>;
  newCursor?: string;
  pull?: PullFile[];
  conflicts?: ConflictRecord[];
  deletions?: string[];
}

export interface ManifestEntry {
  path: string;
  checksum: string;
  clientUpdatedAt: string;
  fileSize: number;
  isBinary: boolean;
}

export interface ManifestResponse {
  files: ManifestEntry[];
  cursor: string;
}
