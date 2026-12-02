// Adapted from https://github.com/protomaps/PMTiles/blob/main/app/src/tileset.ts

import { EtagMismatch, FetchSource, PMTiles, Protocol, TileType, type Header, type RangeResponse, type Source } from 'pmtiles';
import maplibregl, { type LngLatBoundsLike } from 'maplibre-gl';

import Resource, { type ResourceKind } from './resource';
import type { RequestTransform } from '../request';

// A single vector layer in a PMTiles tileset
interface VectorLayer {
  id: string;
}

// The IIIF Image API fields of a scan stored in pixel space, as written into an archive's metadata
// under `iiif`. Zoom z of such an archive holds scale factor 2^(maxZoom - z).
interface IIIFMetadata {
  width: number;
  height: number;
  maxZoom: number;
  tiles: { width: number; height?: number; scaleFactors?: number[] }[];
}

// Where an archived scan came from, as written by whatever built the archive
interface SourceMetadata {
  // The IIIF image service the scan was copied from, if it came from one
  iiifService?: string;
}

// Vector layer metadata stored in PMTiles header
interface Metadata {
  type?: string;
  vector_layers: VectorLayer[];
  iiif?: IIIFMetadata;
  source?: SourceMetadata;
}

// What an image viewer needs to draw a pixel-space archive
export interface PMTilesImageInfo {
  width: number;
  height: number;
  tileSize: number;
  maxZoom: number;
  mimeType: string;
  // The IIIF image service this is a copy of, when the archive says so. Lets a record that points
  // at both drop the service in favour of the archive, knowing they are the same picture.
  sourceService?: string;
}

const IMAGE_TYPES: Partial<Record<TileType, string>> = {
  [TileType.Png]: 'image/png',
  [TileType.Jpeg]: 'image/jpeg',
  [TileType.Webp]: 'image/webp',
  [TileType.Avif]: 'image/avif',
};

// Shared by every PMTiles archive on the page - a MapLibre protocol handler is registered once,
// globally, for the 'pmtiles://' scheme, however many resources or maps use it.
const protocol = new Protocol();
maplibregl.addProtocol('pmtiles', protocol.tile);

// Vector or raster tileset stored in a PMTiles archive at a URL
export default class PMTilesResource extends Resource {
  readonly kind: ResourceKind = 'pmtiles';

  // PMTiles object for reading metadata and tiles from the archive
  private archive: PMTiles;

  // A second reader of the same archive for an image viewer's tile reads, opened on first use.
  // See NoStoreSource for why it differs from the one above.
  private imageArchive?: PMTiles;

  // What the request transform asked for, kept so imageArchive can make the same requests
  private readonly headers?: Headers;
  private readonly credentials?: 'same-origin' | 'include';

  // Memoized PMTiles metadata and header
  private metadata: Metadata;
  private header: Header;

  // Store a reference so we can open the archive for metadata inspection
  constructor(id: string, url: string, bounds?: LngLatBoundsLike, requestTransform?: RequestTransform) {
    super(id, url, bounds, requestTransform);

    const transformed = requestTransform?.(url, 'tile');
    const headers = transformed?.headers ? new Headers(transformed.headers) : undefined;
    // A transform that rewrote the URL is ignored here: the protocol handler above looks archives
    // up by the exact URL getMapLibreSourceUrl() embeds in the pmtiles:// source, so this instance
    // has to be keyed by this.url to ever be found once a map asks for tiles from it.
    this.headers = headers;
    this.credentials = credentialsFor(transformed?.credentials);
    const source = headers || this.credentials ? new FetchSource(url, headers, this.credentials) : url;
    this.archive = new PMTiles(source);

    // Registering unconditionally, not just for authenticated archives, means the protocol
    // handler reuses this instance for tile reads instead of lazily opening its own second,
    // unauthenticated PMTiles - sharing one header/tile cache either way.
    protocol.add(this.archive);
  }

  label() {
    return 'PMTiles';
  }

  // Fetch and memoize PMTiles metadata
  protected async getMetadata() {
    if (!this.metadata) {
      this.metadata = (await this.archive.getMetadata()) as Metadata;
    }
    return this.metadata;
  }

  // Fetch and memoize PMTiles header
  protected async getHeader() {
    if (!this.header) {
      this.header = (await this.archive.getHeader()) as Header;
    }
    return this.header;
  }

  // Determined by encoding
  async isVector() {
    const header = await this.getHeader();
    return header.tileType === TileType.Mvt || header.tileType === TileType.Mlt;
  }

  // The image an archive holds, or undefined if it holds map tiles. Read from the `iiif` block in
  // its metadata; an archive with one that doesn't add up is treated as map tiles, as before.
  async getImageInfo(): Promise<PMTilesImageInfo | undefined> {
    const header = await this.getHeader();
    const mimeType = IMAGE_TYPES[header.tileType];
    if (!mimeType) return undefined;

    const iiif = (await this.getMetadata())?.iiif;
    const tileSize = iiif?.tiles?.[0]?.width ?? 0;
    if (!iiif || !(iiif.width > 0) || !(iiif.height > 0) || !(tileSize > 0) || !Number.isInteger(iiif.maxZoom)) return undefined;
    if (iiif.tiles[0].height && iiif.tiles[0].height !== tileSize) return undefined;

    const sourceService = (await this.getMetadata())?.source?.iiifService;
    return { width: iiif.width, height: iiif.height, tileSize, maxZoom: iiif.maxZoom, mimeType, ...(sourceService ? { sourceService } : {}) };
  }

  // One tile's bytes, or undefined if the archive has no such tile. Read through imageArchive,
  // which shares the header and directories already cached for this archive.
  async getImageTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer | undefined> {
    this.imageArchive ??= new PMTiles(new NoStoreSource(this.url, this.headers, this.credentials), this.archive.cache);
    return (await this.imageArchive.getZxy(z, x, y, signal))?.data;
  }

  // Used to zoom the map to the data once loaded
  async getBounds() {
    if (this.bounds) return this.bounds;
    const header = await this.getHeader();
    return [
      [header.minLon, header.minLat],
      [header.maxLon, header.maxLat],
    ] as [[number, number], [number, number]];
  }

  // PMTiles can be used as a basemap, but the default is overlay
  async isOverlay() {
    const m = await this.getMetadata();
    return m.type === 'overlay';
  }

  async getVectorLayers() {
    const m = await this.getMetadata();
    return m.vector_layers.map(l => l.id);
  }

  async getVectorEncoding() {
    const header = await this.getHeader();
    if (header.tileType === TileType.Mvt) return 'mvt';
    if (header.tileType === TileType.Mlt) return 'mlt';
    return undefined;
  }

  // Appends the pmtiles:// protocol; must be registered first to work
  getMapLibreSourceUrl() {
    return `pmtiles://${this.url}`;
  }

  // Raster PMTiles have no specific scheme identifier for MapLibre
  getScheme() {
    return undefined;
  }

  // We don't need to set an explicit tile size for raster PMTiles
  getTileSize() {
    return undefined;
  }

  async getMapLibreSourceType() {
    if (await this.isVector()) return 'vector' as const;
    return 'raster' as const;
  }
}

/**
 * Reads byte ranges of an archive past the browser's HTTP cache. Every range request into an
 * archive shares one URL, and Chrome's HTTP cache lets only one request per URL through at a time
 * - which, for the dozens of tiles an image viewer asks for at once, measured about a fifth slower
 * over a zoom-and-pan session. OpenSeadragon keeps its own tile cache, so the browser's isn't
 * missed. Only image tiles are read this way: MapLibre's reads keep the pmtiles library's own
 * FetchSource, untouched.
 *
 * Keyed by the archive's URL, like FetchSource, so the two share one header and directory cache.
 */
export class NoStoreSource implements Source {
  constructor(
    private readonly url: string,
    private readonly headers?: Headers,
    private readonly credentials?: 'same-origin' | 'include',
  ) {}

  getKey() {
    return this.url;
  }

  async getBytes(offset: number, length: number, signal?: AbortSignal, etag?: string): Promise<RangeResponse> {
    const headers = new Headers(this.headers);
    headers.set('range', `bytes=${offset}-${offset + length - 1}`);
    const response = await fetch(this.url, { headers, signal, cache: 'no-store', credentials: this.credentials });
    if (response.status !== 206 && !(response.status === 200 && offset === 0)) throw new Error(`Range request to ${this.url} failed: ${response.status}`);

    // The archive changed under us: the cached directories no longer describe it. PMTiles drops
    // its cache and retries once when it sees this.
    const responseEtag = response.headers.get('ETag');
    const strongEtag = responseEtag && !responseEtag.startsWith('W/') ? responseEtag : undefined;
    if (etag && strongEtag && strongEtag !== etag) throw new EtagMismatch(`ETag changed from ${etag} to ${strongEtag}`);

    const data = await response.arrayBuffer();
    return {
      // A server that ignores Range sends the whole file; keep only what was asked for
      data: response.status === 200 ? data.slice(0, length) : data,
      etag: strongEtag,
      cacheControl: response.headers.get('Cache-Control') ?? undefined,
      expires: response.headers.get('Expires') ?? undefined,
    };
  }
}

// Narrow a RequestTransform's credentials to what FetchSource accepts. 'omit' is the default -
// don't send cookies - so there's nothing for FetchSource to do differently for it.
function credentialsFor(credentials?: RequestCredentials): 'same-origin' | 'include' | undefined {
  return credentials === 'omit' ? undefined : credentials;
}
