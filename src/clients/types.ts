export interface TransmissionTorrent {
  id: number;
  hashString: string;
  name: string;
  status: number;
  percentDone: number;
  sizeWhenDone: number;
  totalSize: number;
  downloadedEver: number;
  uploadedEver: number;
  rateDownload: number;
  rateUpload: number;
  eta: number;
  uploadRatio: number;
  peersSendingToUs: number;
  peersGettingFromUs: number;
  peersConnected?: number;
  downloadDir: string;
  addedDate: number;
  error: number;
  errorString: string;
  labels?: string[];
  metadataPercentComplete?: number;
  trackers?: { announce: string }[];
}

export interface TransmissionSession {
  version: string;
  'rpc-version': number;
  'download-dir': string;
}
export interface TransmissionAddArgs {
  paused: boolean;
  'download-dir'?: string;
  labels?: string[];
  sequential_download?: boolean;
  filename?: string;
  metainfo?: string;
}
export interface TransmissionResponses {
  'session-get': TransmissionSession;
  'session-stats': { downloadSpeed: number; uploadSpeed: number };
  'torrent-get': { torrents?: TransmissionTorrent[] | unknown[][]; removed?: number[] };
  'free-space': { 'size-bytes': number };
  'torrent-add': { 'torrent-duplicate'?: { name: string }; 'torrent-added'?: { name: string } };
  'torrent-start': unknown;
  'torrent-stop': unknown;
  'torrent-verify': unknown;
  'torrent-reannounce': unknown;
  'torrent-remove': unknown;
}

export interface QbittorrentTorrent {
  name: string;
  state: string;
  progress: number;
  size: number;
  downloaded: number;
  uploaded: number;
  dlspeed: number;
  upspeed: number;
  eta: number;
  ratio: number;
  num_seeds: number;
  num_leechs: number;
  save_path: string;
  added_on: number;
  category?: string;
  tags?: string;
  /** First working tracker; '' while none is working. */
  tracker?: string;
}
export interface QbittorrentServer {
  dl_info_speed?: number;
  up_info_speed?: number;
  free_space_on_disk?: number;
}
export interface QbittorrentSync {
  rid: number;
  full_update?: boolean;
  torrents?: Record<string, Partial<QbittorrentTorrent>>;
  torrents_removed?: string[];
  server_state?: QbittorrentServer;
}
export interface QbittorrentCategory { name: string; savePath: string }

export interface DelugeTorrent {
  name: string;
  state: string;
  progress: number;
  total_wanted: number;
  total_done: number;
  total_uploaded: number;
  download_payload_rate: number;
  upload_payload_rate: number;
  eta: number;
  ratio: number;
  num_seeds: number;
  num_peers: number;
  save_path: string;
  time_added: number;
  label?: string;
  message?: string;
  tracker_host?: string;
}
export interface DelugeUi {
  connected?: boolean;
  torrents?: Record<string, DelugeTorrent>;
  stats?: { download_rate?: number; upload_rate?: number };
}
export interface DelugeAddOptions {
  add_paused: boolean;
  download_location?: string;
  prioritize_first_last_pieces?: boolean;
  sequential_download?: boolean;
  seed_mode?: boolean;
}
export interface DelugeResponses {
  'auth.login': boolean;
  'web.connected': boolean;
  'web.get_hosts': [string, string, number, string][];
  'web.connect': unknown;
  'web.update_ui': DelugeUi;
  'daemon.info': string;
  'core.get_enabled_plugins': string[];
  'core.get_config_value': string;
  'core.get_free_space': number;
  'label.get_labels': string[];
  'label.add': unknown;
  'label.set_torrent': unknown;
  'core.add_torrent_magnet': string | null;
  'core.add_torrent_url': string | null;
  'core.add_torrent_file': string | null;
  'core.resume_torrents': unknown;
  'core.resume_torrent': unknown;
  'core.pause_torrents': unknown;
  'core.pause_torrent': unknown;
  'core.force_recheck': unknown;
  'core.force_reannounce': unknown;
  'core.remove_torrents': unknown;
  'core.remove_torrent': unknown;
}
