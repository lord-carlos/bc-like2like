export type SupporterSampleMode = "recent" | "random";
export type SortOrder = "most_shared" | "newest" | "random";

export interface ExploreRequest {
  url: string;
  supporterMode?: SupporterSampleMode;
  fanCount?: number; // e.g., 15, 30, 60
  freshnessCount?: number; // how many items per fan (e.g., 20, 60, 150)
  maxResults?: number; // cap total returned releases (default 80)
  sortOrder?: SortOrder;
  mock?: boolean;
}

export interface TrackItem {
  id: number;
  title: string;
  artist?: string | null;
  trackNumber: number;
  duration: number; // in seconds
  streamUrl: string;
}

export interface SupporterBadge {
  fanId: number;
  username: string;
  name: string;
  url: string;
}

export interface DiscoveredRelease {
  key: string; // e.g. "a2958900793" or "t356651177"
  tralbumId: number;
  tralbumType: "a" | "t"; // 'a' = album, 't' = track
  itemType: "album" | "track";
  title: string;
  artist: string;
  bandUrl: string;
  label?: string | null;
  itemUrl: string;
  artUrl: string;
  thumbUrl: string;
  numStreamableTracks: number;
  alsoCollectedCount: number;
  sharedSupportersCount: number;
  sharedSupporters: SupporterBadge[];
  latestPurchaseTimestamp: number;
   latestPurchaseDate: string;
  featuredTrack: TrackItem | null;
  tracks: TrackItem[];
  tags: string[];
  detailsLoaded: boolean;
}

export interface SeedInfo {
  title: string;
  artist: string;
  url: string;
  artUrl?: string;
  tralbumType: "a" | "t";
  tralbumId: number;
  totalSupportersFound: number;
  sampledSupportersCount: number;
  usedAlbumFallback: boolean;
  tags: string[];
}

export interface ExploreResponse {
  seed: SeedInfo;
  releases: DiscoveredRelease[];
  mockMode: boolean;
  /** Non-fatal upstream failures, such as a subset of fan collections being unavailable. */
  warnings?: string[];
}

export interface DetailsRequest {
  items: Array<{
    key: string;
    itemUrl: string;
  }>;
  mock?: boolean;
}

export interface ReleaseDetails {
  key: string;
  tags: string[];
  tracks: TrackItem[];
  numStreamableTracks?: number;
}

export interface DetailsResponse {
  details: Record<string, ReleaseDetails>;
  mockMode: boolean;
}

export interface SearchResultItem {
  type: "a" | "t";
  title: string;
  artist: string;
  url: string;
  artUrl: string;
  info: string;
}
