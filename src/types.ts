export type ClientType = 'transmission' | 'qbittorrent' | 'deluge';

export interface Connection {
  id: string;
  name: string;
  type: ClientType;
  url: string;
  username?: string;
  password?: string | null;
  color?: string;
  /** Tab group: connections with the same group share one tab, named after the group. */
  group?: string;
  paths?: string[];
  rpcPath?: string;
  daemonHost?: string;
  timeoutMs?: number;
  fullSyncMs?: number;
}

export type RuntimeConnection = Omit<Connection, 'password'> & { password?: string };
export type PublicConnection = Omit<Connection, 'password'> & { hasPassword: boolean };
export type ConnectionInput = Partial<Record<keyof Connection, unknown>>;

export interface Settings {
  cacheMs?: number;
  timeoutMs?: number;
  tombstoneMs?: number;
}

export interface StoreData {
  version: number;
  settings: Settings;
  instances: Connection[];
}

export type TorrentState = 'paused' | 'checking' | 'queued' | 'downloading' | 'seeding' |
  'error' | 'metadata' | 'unknown' | 'completed' | 'moving';

export interface Torrent {
  hash: string;
  name: string;
  state: TorrentState;
  progress: number;
  size: number;
  downloaded: number;
  uploaded: number;
  dlSpeed: number;
  ulSpeed: number;
  eta: number;
  ratio: number;
  seeds: number;
  peers: number;
  savePath: string;
  addedAt: number;
  error: string | null;
  /** qBittorrent category + tags, Transmission labels, Deluge label. */
  labels: string[];
  /** Host of the torrent's (first) tracker, shortened like Deluge does (e.g. "opentrackr.org"); '' if none. */
  tracker: string;
}

export interface HubTorrent extends Torrent {
  id: string;
  instance: string;
}

export interface ClientState {
  version: string | null;
  dlSpeed: number;
  ulSpeed: number;
  fetched: number;
  torrents: Torrent[];
}

export interface InstanceState {
  id: string;
  name: string;
  type: ClientType;
  color: string | null;
  group: string | null;
  online: boolean;
  error: string | null;
  latencyMs: number;
  version: string | null;
  dlSpeed: number;
  ulSpeed: number;
  count: number;
  fetched: number;
}

export interface HubState {
  cursor: string;
  full: boolean;
  instances: InstanceState[];
  torrents: HubTorrent[];
  removed: string[];
  total: number;
  fetched: number;
  at: number;
}

export interface ClientMeta {
  defaultPath: string;
  freeSpace: number | null;
  categories: string[];
  categoryPaths?: Record<string, string>;
  tags: string[];
  supports: {
    category: string | null;
    tags: boolean;
    sequential: boolean;
    skipCheck: boolean;
    firstLast: boolean;
  };
}

export interface HubMeta extends ClientMeta {
  paths: string[];
}

export type Action = 'start' | 'stop' | 'recheck' | 'reannounce' | 'remove';
export interface ActionOptions { deleteData?: boolean }
export interface AddOptions {
  savePath?: string;
  category?: string;
  tags?: string[];
  paused?: boolean;
  sequential?: boolean;
  skipCheck?: boolean;
  firstLast?: boolean;
}
export type AddItem = { magnet: string; file?: never } |
  { magnet?: never; file: { name: string; data: string } };
export interface AddTarget { id: string; savePath?: string; category?: string }

export interface OperationResult {
  ok: boolean;
  error?: string;
  duplicate?: boolean;
  name?: string;
  note?: string;
}
export interface AddResult extends OperationResult { instance: string; item: string }
export interface ActionResult extends OperationResult { instance: string; count: number }
export interface ConnectionTest extends OperationResult {
  version?: string | null;
  torrents?: number;
  latencyMs?: number;
}

export interface TorrentClient {
  resync(): void;
  fetchState(): Promise<ClientState>;
  action(action: Action, hashes: string[], opts?: ActionOptions): Promise<unknown>;
  meta(): Promise<ClientMeta>;
  unsupported(opts: AddOptions): Promise<string[]>;
  prepareAdd(opts: AddOptions): Promise<void>;
  add(item: AddItem, opts?: AddOptions): Promise<OperationResult>;
}

export interface User { name: string; admin: boolean }
export interface SessionInfo {
  mode: string;
  authenticated: boolean;
  user: string | null;
  admin: boolean;
  loginUrl: string | null;
  canLogout: boolean;
}

export interface ApiError { error: string; loginUrl?: string | null }
export interface ConnectionsResponse { connections: PublicConnection[] }
export interface OkResponse { ok: boolean; redirect?: string | null }
export type ApiResponseFor<P extends string> =
  P extends `/api/state${string}` ? HubState :
  P extends `/api/meta${string}` ? HubMeta :
  P extends '/api/session' ? SessionInfo :
  P extends '/api/action' ? { results: ActionResult[] } :
  P extends '/api/add' ? { results: AddResult[] } :
  P extends '/api/connections/test' ? ConnectionTest :
  P extends '/api/connections' | '/api/connections/order' ? ConnectionsResponse :
  P extends `/api/connections/${string}` ? PublicConnection :
  OkResponse;
