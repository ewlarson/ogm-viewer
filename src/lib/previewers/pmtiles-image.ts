import { ImageViewerPreviewer } from './image';
import type ImagePreviewer from './image';
import type PMTilesResource from '../resources/pmtiles';
import type { PMTilesImageInfo } from '../resources/pmtiles';

/**
 * A scanned image stored as a PMTiles archive in pixel space rather than on the earth: zoom z
 * holds IIIF scale factor 2^(maxZoom - z), and the image's IIIF fields sit in the archive's
 * metadata under `iiif`. Drawn by OpenSeadragon straight from the archive with HTTP Range
 * requests - no image server - so it opens in the image tab like a IIIF image, not on the map,
 * where MapLibre would read the same tiles as Web Mercator and smear one of them over the world.
 */
export default class PMTilesImagePreviewer extends ImageViewerPreviewer {
  declare protected resource: PMTilesResource;

  // The IIIF image this archive is a copy of, when the record also points at it. Opened instead
  // if the archive can't be, so that preferring the archive never leaves a reader with less than
  // the record offered. See preferArchivedImages.
  private fallback?: ImagePreviewer;

  constructor(
    resource: PMTilesResource,
    // Read when the factory decided this archive is an image, so it's known before any tab is drawn
    readonly info: PMTilesImageInfo,
  ) {
    super(resource);
  }

  // Not 'PMTiles': to a reader this tab is the scan itself, the same picture a IIIF tab would show
  label(): string {
    return 'Image';
  }

  // The IIIF image service this archive says it was copied from
  get sourceService(): string | undefined {
    return this.info.sourceService;
  }

  // Take over from a IIIF image preview of the same picture, keeping it to fall back on
  replaces(previewer: ImagePreviewer): this {
    this.fallback = previewer;
    return this;
  }

  async preview(): Promise<void> {
    try {
      // Read again rather than trusting this.info: the archive may have moved or broken since the
      // tabs were worked out, and this is the moment that has to find out
      const info = await this.resource.getImageInfo();
      if (!info) throw new Error('This PMTiles archive does not describe an image');
      // Loaded here rather than at the top: OpenSeadragon reaches for `document` as it loads, and
      // this module is imported wherever previews are worked out, including places with no page.
      // By now <ogm-image> has built a viewer, so the module is already loaded and costs nothing.
      const { default: OpenSeadragon } = await import('openseadragon');
      this.viewer.open(tileSourceFor(OpenSeadragon, this.resource, info));
    } catch (error) {
      if (!this.fallback) throw error;
      console.warn(`Could not open ${this.url}; showing ${this.fallback.url} instead:`, error);
      await this.fallback.attach(this.viewer).preview();
    }
  }
}

// OpenSeadragon's level L is drawn at scale 2^(L - maxLevel), and the archive's z = maxZoom is full
// size, so the two only need an offset between them. Exported for tests.
export function levelsFor(info: Pick<PMTilesImageInfo, 'width' | 'height' | 'maxZoom'>) {
  const maxLevel = Math.ceil(Math.log2(Math.max(info.width, info.height)));
  const minLevel = maxLevel - info.maxZoom;
  return { minLevel, maxLevel, zoomOf: (level: number) => level - minLevel };
}

// The parts of OpenSeadragon and of an archive the tile source below uses. Narrowed so tests can
// stand in for both: OpenSeadragon itself can't be loaded without a page.
type TileSourceConstructor = { TileSource: new (options: object) => object };
type TileArchive = Pick<PMTilesResource, 'url' | 'getImageTile'>;

/**
 * An OpenSeadragon tile source that reads each tile out of the archive. Exported for tests.
 */
export function tileSourceFor(OpenSeadragon: TileSourceConstructor, archive: TileArchive, info: PMTilesImageInfo) {
  const { minLevel, maxLevel, zoomOf } = levelsFor(info);

  const source = new OpenSeadragon.TileSource({
    width: info.width,
    height: info.height,
    tileSize: info.tileSize,
    tileOverlap: 0,
    minLevel,
    maxLevel,
  }) as TileLoader;

  // Only ever a cache key: tiles never load from it, since downloadTileStart below reads them
  source.getTileUrl = (level: number, x: number, y: number) => `pmtiles:${archive.url}#${zoomOf(level)}/${x}/${y}`;

  source.downloadTileStart = (job: TileJob) => {
    const controller = new AbortController();
    job.userData.controller = controller;
    const [z, x, y] = job.src.split('#')[1].split('/').map(Number);

    archive
      .getImageTile(z, x, y, controller.signal)
      .then(data => {
        if (!data) return failTile(job, `No tile ${z}/${x}/${y} in ${archive.url}`);
        // Handed back as an <img>, the same thing OpenSeadragon's own URL loader produces.
        // OpenSeadragon 6 also accepts a Blob, but sends every one through a worker and a canvas
        // to get there, which measured much slower over a zoom-and-pan session than this.
        const url = URL.createObjectURL(new Blob([data], { type: info.mimeType }));
        const image = new Image();
        image.onload = () => {
          URL.revokeObjectURL(url);
          finishTile(job, image);
        };
        image.onerror = () => {
          URL.revokeObjectURL(url);
          failTile(job, `Could not decode tile ${z}/${x}/${y} from ${archive.url}`);
        };
        image.src = url;
      })
      .catch(error => {
        if (!controller.signal.aborted) failTile(job, String(error));
      });
  };
  source.downloadTileAbort = (job: TileJob) => job.userData.controller?.abort();

  return source;
}

// OpenSeadragon 5 and 6 disagree on finish()'s third argument: 5 reads it as an error message, so
// anything there fails the tile; 6 reads it as the type of the data, and adds fail() for errors.
// fail() existing is how to tell which one this is.
export function finishTile(job: TileJob, image: unknown) {
  if (job.fail) job.finish(image, null, 'image');
  else job.finish(image, null);
}

export function failTile(job: TileJob, message: string) {
  if (job.fail) job.fail(message, null);
  else job.finish(null, null, message);
}

// The parts of an OpenSeadragon image job this reads. Typed here because @types/openseadragon
// doesn't describe custom tile loading.
export interface TileJob {
  src: string;
  userData: { controller?: AbortController };
  finish(data: unknown, request: null, third?: string): void;
  fail?(message: string, request: null): void;
}

interface TileLoader {
  getTileUrl(level: number, x: number, y: number): string;
  downloadTileStart(job: TileJob): void;
  downloadTileAbort(job: TileJob): void;
}
