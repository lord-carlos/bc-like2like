import type {
  DetailsRequest,
  DetailsResponse,
  DiscoveredRelease,
  ExploreRequest,
  ExploreResponse,
  ReleaseDetails,
  SearchResultItem,
  SupporterBadge,
  TrackItem,
} from "./types";

interface MockCatalogEntry {
  key: string;
  tralbumId: number;
  tralbumType: "a" | "t";
  title: string;
  artist: string;
  label: string | null;
  subdomain: string;
  slug: string;
  sharedSupportersCount: number;
  alsoCollectedCount: number;
  daysAgo: number;
  hue: number;
  accentHue: number;
  tags: string[];
  tracks: Array<{
    title: string;
    duration: number;
    freq: number;
    tempo: number;
  }>;
}

const MOCK_SUPPORTERS: SupporterBadge[] = [
  { fanId: 1001, username: "crate_digger_99", name: "Maya L.", url: "https://bandcamp.com/crate_digger_99" },
  { fanId: 1002, username: "subbass_berlin", name: "Lukas K.", url: "https://bandcamp.com/subbass_berlin" },
  { fanId: 1003, username: "ambient_morning", name: "Sora T.", url: "https://bandcamp.com/ambient_morning" },
  { fanId: 1004, username: "wax_alchemy", name: "Devon R.", url: "https://bandcamp.com/wax_alchemy" },
  { fanId: 1005, username: "breakbeat_science", name: "Kieran", url: "https://bandcamp.com/breakbeat_science" },
  { fanId: 1006, username: "modular_drift", name: "Elena V.", url: "https://bandcamp.com/modular_drift" },
  { fanId: 1007, username: "nightbus_fm", name: "Joao M.", url: "https://bandcamp.com/nightbus_fm" },
  { fanId: 1008, username: "dub_plates_uk", name: "Marcus", url: "https://bandcamp.com/dub_plates_uk" },
  { fanId: 1009, username: "tape_hiss_club", name: "Chloe S.", url: "https://bandcamp.com/tape_hiss_club" },
  { fanId: 1010, username: "poly_rhythm", name: "Niko", url: "https://bandcamp.com/poly_rhythm" },
];

const MOCK_CATALOG: MockCatalogEntry[] = [
  {
    key: "a900101",
    tralbumId: 900101,
    tralbumType: "a",
    title: "Subterranean Flora EP",
    artist: "Kora & Shifting Sand",
    label: "Hessle Dubs",
    subdomain: "korashift",
    slug: "subterranean-flora-ep",
    sharedSupportersCount: 9,
    alsoCollectedCount: 342,
    daysAgo: 1,
    hue: 165,
    accentHue: 210,
    tags: ["dub techno", "ambient", "deep techno", "electronic", "bristol", "leftfield"],
    tracks: [
      { title: "Mycelium Network", duration: 48, freq: 110, tempo: 122 },
      { title: "Damp Stone Echo", duration: 52, freq: 130.81, tempo: 118 },
      { title: "Root System (Dub Mix)", duration: 56, freq: 146.83, tempo: 124 },
      { title: "Spore Cloud", duration: 45, freq: 98.0, tempo: 110 },
    ],
  },
  {
    key: "a900102",
    tralbumId: 900102,
    tralbumType: "a",
    title: "Low Orbit Telemetry",
    artist: "Vespera",
    label: "Astral Industries",
    subdomain: "vesperasound",
    slug: "low-orbit-telemetry",
    sharedSupportersCount: 8,
    alsoCollectedCount: 518,
    daysAgo: 3,
    hue: 225,
    accentHue: 280,
    tags: ["ambient", "drone", "experimental", "modular", "space ambient", "london"],
    tracks: [
      { title: "Apogee Drift", duration: 60, freq: 164.81, tempo: 90 },
      { title: "Solar Panel Hum", duration: 54, freq: 174.61, tempo: 85 },
      { title: "Ionosphere Reflections", duration: 58, freq: 196.0, tempo: 92 },
      { title: "Lagrange Point", duration: 62, freq: 138.59, tempo: 88 },
      { title: "Re-entry Burn", duration: 50, freq: 220.0, tempo: 100 },
      { title: "Pacific Splashdown", duration: 64, freq: 123.47, tempo: 80 },
    ],
  },
  {
    key: "t900103",
    tralbumId: 900103,
    tralbumType: "t",
    title: "Sodium Vapor (VIP)",
    artist: "DJ Fracture Point",
    label: "Ilian Tape",
    subdomain: "fracturepoint",
    slug: "sodium-vapor-vip",
    sharedSupportersCount: 7,
    alsoCollectedCount: 289,
    daysAgo: 0,
    hue: 35,
    accentHue: 15,
    tags: ["breaks", "jungle", "drum and bass", "uk bass", "electro", "munich"],
    tracks: [
      { title: "Sodium Vapor (VIP)", duration: 50, freq: 155.56, tempo: 165 },
    ],
  },
  {
    key: "a900104",
    tralbumId: 900104,
    tralbumType: "a",
    title: "Concrete Mirage",
    artist: "Tectonic Plate",
    label: "Livity Sound",
    subdomain: "tectonicplate",
    slug: "concrete-mirage",
    sharedSupportersCount: 6,
    alsoCollectedCount: 195,
    daysAgo: 5,
    hue: 190,
    accentHue: 140,
    tags: ["uk techno", "broken beat", "bass", "percussion", "bristol", "club"],
    tracks: [
      { title: "Brutalist Facade", duration: 46, freq: 116.54, tempo: 132 },
      { title: "Flyover At 4AM", duration: 51, freq: 130.81, tempo: 134 },
      { title: "Underpass Resonance", duration: 49, freq: 146.83, tempo: 130 },
    ],
  },
  {
    key: "t900105",
    tralbumId: 900105,
    tralbumType: "t",
    title: "Glass Harmonica Dub",
    artist: "Opaline",
    label: null,
    subdomain: "opaline",
    slug: "glass-harmonica-dub",
    sharedSupportersCount: 6,
    alsoCollectedCount: 124,
    daysAgo: 2,
    hue: 295,
    accentHue: 330,
    tags: ["dub", "fourth world", "downtempo", "balearic", "experimental"],
    tracks: [
      { title: "Glass Harmonica Dub", duration: 44, freq: 207.65, tempo: 108 },
    ],
  },
  {
    key: "a900106",
    tralbumId: 900106,
    tralbumType: "a",
    title: "Memory Allocator",
    artist: "Null Pointer & X-303",
    label: "CPU Records",
    subdomain: "cpurecords",
    slug: "memory-allocator",
    sharedSupportersCount: 5,
    alsoCollectedCount: 410,
    daysAgo: 8,
    hue: 120,
    accentHue: 175,
    tags: ["electro", "acid", "idm", "braindance", "sheffield", "analog"],
    tracks: [
      { title: "Stack Overflow", duration: 47, freq: 138.59, tempo: 136 },
      { title: "Hexadecimal Dreams", duration: 53, freq: 164.81, tempo: 138 },
      { title: "Garbage Collector", duration: 45, freq: 123.47, tempo: 133 },
      { title: "Kernel Panic (303 Mix)", duration: 55, freq: 185.0, tempo: 140 },
    ],
  },
  {
    key: "a900107",
    tralbumId: 900107,
    tralbumType: "a",
    title: "Tidal Lock Chronicles",
    artist: "Sunken Cathedral",
    label: "West Mineral Ltd.",
    subdomain: "sunkencathedral",
    slug: "tidal-lock-chronicles",
    sharedSupportersCount: 5,
    alsoCollectedCount: 277,
    daysAgo: 4,
    hue: 250,
    accentHue: 200,
    tags: ["ambient", "dub", "deconstructed", "sound design", "experimental"],
    tracks: [
      { title: "Benthic Zone I", duration: 58, freq: 103.83, tempo: 95 },
      { title: "Hydrothermal Vent", duration: 52, freq: 110.0, tempo: 98 },
      { title: "Abysmal Plain", duration: 60, freq: 92.5, tempo: 84 },
      { title: "Bioluminescence", duration: 56, freq: 146.83, tempo: 102 },
      { title: "Benthic Zone II", duration: 63, freq: 130.81, tempo: 90 },
      { title: "Pressure Hull", duration: 48, freq: 87.31, tempo: 105 },
      { title: "Upwelling", duration: 54, freq: 164.81, tempo: 96 },
    ],
  },
  {
    key: "t900108",
    tralbumId: 900108,
    tralbumType: "t",
    title: "Velvet Stepper",
    artist: "Subtle Stance",
    label: "Hyperdub",
    subdomain: "subtlestance",
    slug: "velvet-stepper",
    sharedSupportersCount: 4,
    alsoCollectedCount: 315,
    daysAgo: 1,
    hue: 345,
    accentHue: 20,
    tags: ["2-step", "uk garage", "dubstep", "bass", "london", "electronic"],
    tracks: [
      { title: "Velvet Stepper", duration: 49, freq: 138.59, tempo: 135 },
    ],
  },
  {
    key: "a900109",
    tralbumId: 900109,
    tralbumType: "a",
    title: "Kyoto Rain Tapes Vol. 2",
    artist: "Hiroshi Tanaka",
    label: "Mule Musiq",
    subdomain: "hiroshitanaka",
    slug: "kyoto-rain-tapes-vol-2",
    sharedSupportersCount: 4,
    alsoCollectedCount: 620,
    daysAgo: 11,
    hue: 150,
    accentHue: 95,
    tags: ["deep house", "ambient house", "organic", "field recordings", "tokyo", "electronic"],
    tracks: [
      { title: "Bamboo Grove Drizzle", duration: 55, freq: 174.61, tempo: 116 },
      { title: "Kamo River Dusk", duration: 50, freq: 196.0, tempo: 118 },
      { title: "Vending Machine Glow", duration: 48, freq: 220.0, tempo: 120 },
      { title: "Sanjo Station Last Train", duration: 52, freq: 164.81, tempo: 119 },
      { title: "Moss Garden Morning", duration: 59, freq: 146.83, tempo: 112 },
    ],
  },
  {
    key: "a900110",
    tralbumId: 900110,
    tralbumType: "a",
    title: "Polycarbonate",
    artist: "Aether & Chrome",
    label: "Timedance",
    subdomain: "aetherchrome",
    slug: "polycarbonate",
    sharedSupportersCount: 3,
    alsoCollectedCount: 164,
    daysAgo: 6,
    hue: 205,
    accentHue: 260,
    tags: ["leftfield techno", "bass", "idm", "breaks", "bristol", "club"],
    tracks: [
      { title: "Refraction Index", duration: 46, freq: 123.47, tempo: 128 },
      { title: "Tensile Strength", duration: 51, freq: 155.56, tempo: 131 },
    ],
  },
  {
    key: "t900111",
    tralbumId: 900111,
    tralbumType: "t",
    title: "Magnetosphere Loop",
    artist: "Tape Decays",
    label: "12k",
    subdomain: "tapedecays",
    slug: "magnetosphere-loop",
    sharedSupportersCount: 3,
    alsoCollectedCount: 89,
    daysAgo: 2,
    hue: 45,
    accentHue: 75,
    tags: ["tape loops", "ambient", "drone", "minimal", "electroacoustic"],
    tracks: [
      { title: "Magnetosphere Loop", duration: 62, freq: 146.83, tempo: 78 },
    ],
  },
  {
    key: "a900112",
    tralbumId: 900112,
    tralbumType: "a",
    title: "Warehouse 14 Archives",
    artist: "Sector 7G",
    label: "Clone Aqualung",
    subdomain: "sector7g",
    slug: "warehouse-14-archives",
    sharedSupportersCount: 2,
    alsoCollectedCount: 445,
    daysAgo: 14,
    hue: 10,
    accentHue: 40,
    tags: ["electro", "detroit techno", "acid", "house", "rotterdam", "vinyl"],
    tracks: [
      { title: "Transmat Express", duration: 50, freq: 130.81, tempo: 129 },
      { title: "Hydraulic Piston", duration: 47, freq: 110.0, tempo: 132 },
      { title: "Nightshift 1994", duration: 53, freq: 146.83, tempo: 127 },
      { title: "Acid Bath", duration: 49, freq: 164.81, tempo: 134 },
      { title: "Docklands Sunrise", duration: 57, freq: 196.0, tempo: 124 },
      { title: "Outro (Tape Stop)", duration: 38, freq: 123.47, tempo: 115 },
      { title: "Bonus Beat", duration: 42, freq: 138.59, tempo: 130 },
      { title: "Dub Tool 4", duration: 45, freq: 116.54, tempo: 128 },
    ],
  },
];

function makeSvgArtworkDataUri(title: string, artist: string, hue: number, accentHue: number): string {
  const initials = title
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || "")
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="160" height="160">
    <defs>
      <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="hsl(${hue}, 65%, 28%)" />
        <stop offset="100%" stop-color="hsl(${accentHue}, 75%, 14%)" />
      </linearGradient>
    </defs>
    <rect width="160" height="160" fill="url(#g)" />
    <circle cx="125" cy="35" r="45" fill="hsl(${accentHue}, 80%, 55%)" opacity="0.22" />
    <circle cx="35" cy="130" r="55" fill="hsl(${hue}, 80%, 60%)" opacity="0.18" />
    <circle cx="80" cy="80" r="24" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="2" />
    <text x="80" y="88" text-anchor="middle" fill="rgba(255,255,255,0.9)" font-family="system-ui, sans-serif" font-weight="700" font-size="24">${initials}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function buildMockExploreResponse(req: ExploreRequest): ExploreResponse {
  const now = Date.now();

  const releases: DiscoveredRelease[] = MOCK_CATALOG.map((entry, idx) => {
    const artUri = makeSvgArtworkDataUri(entry.title, entry.artist, entry.hue, entry.accentHue);
    const tracks: TrackItem[] = entry.tracks.map((t, tIdx) => {
      const trackId = entry.tralbumId * 100 + (tIdx + 1);
      return {
        id: trackId,
        title: t.title,
        artist: entry.artist,
        trackNumber: tIdx + 1,
        duration: t.duration,
        streamUrl: `/api/mock-audio?id=${trackId}&dur=${t.duration}&freq=${t.freq}&tempo=${t.tempo}`,
      };
    });

    const supporters = MOCK_SUPPORTERS.slice(0, entry.sharedSupportersCount);
    const purchaseTs = now - entry.daysAgo * 86400 * 1000 - idx * 3600 * 1000;

    return {
      key: entry.key,
      tralbumId: entry.tralbumId,
      tralbumType: entry.tralbumType,
      itemType: entry.tralbumType === "a" ? "album" : "track",
      title: entry.title,
      artist: entry.artist,
      bandUrl: `https://${entry.subdomain}.bandcamp.com`,
      label: entry.label,
      itemUrl: `https://${entry.subdomain}.bandcamp.com/${entry.tralbumType === "a" ? "album" : "track"}/${entry.slug}`,
      artUrl: artUri,
      thumbUrl: artUri,
      numStreamableTracks: tracks.length,
      alsoCollectedCount: entry.alsoCollectedCount,
      sharedSupportersCount: entry.sharedSupportersCount,
      sharedSupporters: supporters,
      latestPurchaseTimestamp: purchaseTs,
      latestPurchaseDate: new Date(purchaseTs).toISOString().slice(0, 10),
      featuredTrack: tracks[0] || null,
      // Return featured track immediately; full tracks & tags load either now or via /api/details
      tracks: [tracks[0]],
      tags: [],
      detailsLoaded: false,
    };
  });

  // Sort according to user request
  const sortOrder = req.sortOrder || "most_shared";
  if (sortOrder === "most_shared") {
    releases.sort(
      (a, b) =>
        b.sharedSupportersCount - a.sharedSupportersCount ||
        b.latestPurchaseTimestamp - a.latestPurchaseTimestamp
    );
  } else if (sortOrder === "newest") {
    releases.sort((a, b) => b.latestPurchaseTimestamp - a.latestPurchaseTimestamp);
  } else if (sortOrder === "random") {
    for (let i = releases.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [releases[i], releases[j]] = [releases[j], releases[i]];
    }
  }

  const maxResults = Math.max(1, Math.min(300, req.maxResults || 80));
  return {
    seed: {
      title: "Fantasias For Lock In (Mock Seed)",
      artist: "Tobago Tracks",
      url: req.url || "https://tobagotracks.bandcamp.com/album/fantasias-for-lock-in",
      artUrl: makeSvgArtworkDataUri("Fantasias", "Tobago Tracks", 195, 320),
      tralbumType: "a",
      tralbumId: 2958900793,
      totalSupportersFound: 84,
      sampledSupportersCount: req.fanCount || 30,
      usedAlbumFallback: false,
      tags: ["ambient", "experimental", "electronic", "club", "uk"],
    },
    releases: releases.slice(0, maxResults),
    mockMode: true,
  };
}

export function buildMockDetailsResponse(req: DetailsRequest): DetailsResponse {
  const details: Record<string, ReleaseDetails> = Object.create(null);
  const items = Array.isArray(req.items) ? req.items.slice(0, 20) : [];
  for (const item of items) {
    if (!item || typeof item.key !== "string" || !/^[at]\d+$/.test(item.key)) continue;
    const entry = MOCK_CATALOG.find((c) => c.key === item.key);
    if (entry) {
      const tracks: TrackItem[] = entry.tracks.map((t, tIdx) => {
        const trackId = entry.tralbumId * 100 + (tIdx + 1);
        return {
          id: trackId,
          title: t.title,
          artist: entry.artist,
          trackNumber: tIdx + 1,
          duration: t.duration,
          streamUrl: `/api/mock-audio?id=${trackId}&dur=${t.duration}&freq=${t.freq}&tempo=${t.tempo}`,
        };
      });
      details[item.key] = {
        key: item.key,
        tags: entry.tags,
        tracks,
        numStreamableTracks: tracks.length,
      };
    } else {
      details[item.key] = {
        key: item.key,
        tags: ["electronic", "experimental"],
        tracks: [],
      };
    }
  }
  return {
    details,
    mockMode: true,
  };
}

export function buildMockSearchResults(query: string): SearchResultItem[] {
  const q = query.toLowerCase().trim();
  return MOCK_CATALOG.filter(
    (item) =>
      !q ||
      item.title.toLowerCase().includes(q) ||
      item.artist.toLowerCase().includes(q) ||
      item.tags.some((t) => t.toLowerCase().includes(q))
  )
    .slice(0, 6)
    .map((item) => ({
      type: item.tralbumType,
      title: item.title,
      artist: item.artist,
      url: `https://${item.subdomain}.bandcamp.com/${item.tralbumType === "a" ? "album" : "track"}/${item.slug}`,
      artUrl: makeSvgArtworkDataUri(item.title, item.artist, item.hue, item.accentHue),
      info: item.tralbumType === "a" ? `Album • ${item.tracks.length} tracks` : "Single Track",
    }));
}

/**
 * Generates a valid, seekable PCM WAV buffer in-memory with a pleasant ambient chord + rhythmic pulse
 * so that playing, pausing, and skipping +30s/-15s work natively in the browser without external internet calls.
 */
export function generateMockWavAudio(
  durationSec = 45,
  baseFreq = 130.81,
  tempoBpm = 120
): Uint8Array<ArrayBuffer> {
  const sampleRate = 8000; // 8kHz mono 16-bit PCM = only ~720KB for 45 seconds!
  const clampedDur = Math.max(10, Math.min(120, durationSec));
  const numSamples = Math.floor(sampleRate * clampedDur);
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  // RIFF header
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true); // NumChannels = 1 (Mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  const beatDur = 60 / tempoBpm;
  const fifthFreq = baseFreq * 1.4983; // Perfect fifth
  const minorThirdFreq = baseFreq * 1.1892; // Minor third
  const octaveFreq = baseFreq * 2;

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;

    // Smooth fade in and fade out
    let masterEnv = 1;
    if (t < 0.8) masterEnv = t / 0.8;
    else if (t > clampedDur - 1.2) masterEnv = Math.max(0, (clampedDur - t) / 1.2);

    // Beat position for rhythmic pulse & bass kick
    const beatPos = (t % beatDur) / beatDur;
    const barBeat = Math.floor(t / beatDur) % 4;

    // Soft synth pad (root + minor third + fifth) with slow LFO filter feel
    const lfo = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.18 * t);
    const pad =
      0.35 * Math.sin(2 * Math.PI * baseFreq * t) +
      0.22 * Math.sin(2 * Math.PI * minorThirdFreq * t) +
      0.25 * Math.sin(2 * Math.PI * fifthFreq * t);

    // Arpeggio / melodic plucks changes pitch across the track so you can hear +30s skips clearly!
    const section = Math.floor(t / 15) % 3; // Changes harmonic pattern every 15 seconds
    const arpMult = section === 0 ? 1 : section === 1 ? 1.3348 : 1.4983;
    const pluckEnv = Math.exp(-beatPos * 7);
    const arpFreq = (barBeat === 0 ? octaveFreq : barBeat === 1 ? fifthFreq * 2 : minorThirdFreq * 2) * arpMult;
    const pluck = 0.28 * pluckEnv * Math.sin(2 * Math.PI * arpFreq * t);

    // Soft sub kick on each beat
    const kickEnv = Math.exp(-beatPos * 14);
    const kickPitch = 55 + 90 * Math.exp(-beatPos * 35);
    const kick = 0.45 * kickEnv * Math.sin(2 * Math.PI * kickPitch * t);

    const sample = Math.max(-1, Math.min(1, (pad * lfo + pluck + kick) * 0.45 * masterEnv));
    view.setInt16(44 + i * 2, sample * 32767, true);
  }

  return new Uint8Array(buffer);
}
