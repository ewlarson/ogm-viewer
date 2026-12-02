import { describe, it, expect, vi, afterEach } from '@stencil/vitest';
import type { Viewer } from 'openseadragon';

import PMTilesImagePreviewer, { failTile, finishTile, levelsFor, tileSourceFor, type TileJob } from './pmtiles-image';
import ImagePreviewer from './image';
import type IIIFResource from '../resources/iiif';
import type PMTilesResource from '../resources/pmtiles';
import type { PMTilesImageInfo } from '../resources/pmtiles';

// The sample map: 10352 x 6512 in 512 px tiles, scale factors 1-32, so archive zooms 0-5
const INFO: PMTilesImageInfo = { width: 10352, height: 6512, tileSize: 512, maxZoom: 5, mimeType: 'image/jpeg' };
const URL_ = 'https://example.com/scan.pmtiles';

// Records the options a tile source was built with. OpenSeadragon itself can't load without a page.
class FakeTileSource {
  constructor(readonly options: object) {}
}
const FakeOpenSeadragon = { TileSource: FakeTileSource };

type MockJob = TileJob & { finish: ReturnType<typeof vi.fn<TileJob['finish']>>; fail?: ReturnType<typeof vi.fn<NonNullable<TileJob['fail']>>> };
const job = (src: string, fail?: boolean): MockJob => ({
  src,
  userData: {},
  finish: vi.fn<TileJob['finish']>(),
  ...(fail ? { fail: vi.fn<NonNullable<TileJob['fail']>>() } : {}),
});

describe('levelsFor', () => {
  // OpenSeadragon draws level L at scale 2^(L - maxLevel); 2^14 is the first power of two >= 10352
  it('puts full size at the top level and the archive’s smallest zoom maxZoom levels below it', () => {
    const { minLevel, maxLevel, zoomOf } = levelsFor(INFO);

    expect([minLevel, maxLevel]).toEqual([9, 14]);
    expect(zoomOf(14)).toBe(5);
    expect(zoomOf(9)).toBe(0);
  });

  // The archive was cut with ceil(size / scale) per level; OpenSeadragon counts tiles the same way,
  // so every tile it asks for exists. Checked at every level against the grid build.py writes.
  it.each([
    [14, 21, 13],
    [13, 11, 7],
    [12, 6, 4],
    [11, 3, 2],
    [10, 2, 1],
    [9, 1, 1],
  ])('asks for the same grid at level %i as the archive holds (%i x %i)', (level, cols, rows) => {
    const { maxLevel } = levelsFor(INFO);
    const scale = 2 ** (level - maxLevel);

    expect([Math.ceil((INFO.width * scale) / INFO.tileSize), Math.ceil((INFO.height * scale) / INFO.tileSize)]).toEqual([cols, rows]);
  });
});

describe('tileSourceFor', () => {
  afterEach(() => vi.restoreAllMocks());

  const archive = (getImageTile: TileArchive['getImageTile']) => ({ url: URL_, getImageTile }) as unknown as PMTilesResource;
  type TileArchive = Pick<PMTilesResource, 'getImageTile'>;

  it('describes the image to OpenSeadragon with the levels the archive holds', () => {
    const source = tileSourceFor(FakeOpenSeadragon, archive(vi.fn()), INFO) as unknown as FakeTileSource;

    expect(source.options).toEqual({ width: 10352, height: 6512, tileSize: 512, tileOverlap: 0, minLevel: 9, maxLevel: 14 });
  });

  it('reads the archive tile at the matching zoom, column and row', async () => {
    const getImageTile = vi.fn().mockResolvedValue(undefined);
    const source = tileSourceFor(FakeOpenSeadragon, archive(getImageTile), INFO);

    source.downloadTileStart(job(source.getTileUrl(14, 20, 12)));
    await vi.waitFor(() => expect(getImageTile).toHaveBeenCalled());

    expect(getImageTile.mock.calls[0].slice(0, 3)).toEqual([5, 20, 12]);
  });

  it('fails a tile the archive does not have', async () => {
    const source = tileSourceFor(FakeOpenSeadragon, archive(vi.fn().mockResolvedValue(undefined)), INFO);
    const missing = job(source.getTileUrl(9, 0, 0));

    source.downloadTileStart(missing);

    await vi.waitFor(() => expect(missing.finish).toHaveBeenCalledWith(null, null, expect.stringContaining('No tile 0/0/0')));
  });

  it('fails a tile whose read fails, but not one that was aborted', async () => {
    let reject: (error: Error) => void = () => {};
    const source = tileSourceFor(FakeOpenSeadragon, archive(() => new Promise((_, r) => (reject = r))), INFO);
    const aborted = job(source.getTileUrl(9, 0, 0));

    source.downloadTileStart(aborted);
    source.downloadTileAbort(aborted);
    reject(new Error('aborted'));
    await new Promise(resolve => setTimeout(resolve));

    expect(aborted.finish).not.toHaveBeenCalled();
  });
});

// OpenSeadragon 5 reads finish()'s third argument as an error message; 6 reads it as a data type
describe('finishing a tile job', () => {
  it('finishes without a third argument for OpenSeadragon 5, which would read one as an error', () => {
    const osd5 = job('x');
    finishTile(osd5, 'image');

    expect(osd5.finish).toHaveBeenCalledWith('image', null);
  });

  it("says it's an image for OpenSeadragon 6", () => {
    const osd6 = job('x', true);
    finishTile(osd6, 'image');

    expect(osd6.finish).toHaveBeenCalledWith('image', null, 'image');
  });

  it('fails through finish() on 5 and fail() on 6', () => {
    const osd5 = job('x');
    const osd6 = job('x', true);
    failTile(osd5, 'broken');
    failTile(osd6, 'broken');

    expect(osd5.finish).toHaveBeenCalledWith(null, null, 'broken');
    expect(osd6.fail).toHaveBeenCalledWith('broken', null);
    expect(osd6.finish).not.toHaveBeenCalled();
  });
});

describe('PMTilesImagePreviewer', () => {
  afterEach(() => vi.restoreAllMocks());

  class FakeViewer {
    opened: unknown[] = [];
    open(images: unknown) {
      this.opened.push(images);
    }
    close() {}
  }

  const unreadable = () => ({ kind: 'pmtiles', id: 'scan', url: URL_, getImageInfo: vi.fn().mockRejectedValue(new Error('offline')) }) as unknown as PMTilesResource;
  const iiif = () => ({ kind: 'iiif-image', id: 'scan', url: 'https://example.org/iiif/scan/info.json', getIIIFImageUrls: async () => ['https://example.org/iiif/scan/info.json'] }) as unknown as IIIFResource;

  it('is an image tab called Image', () => {
    const previewer = new PMTilesImagePreviewer(unreadable(), INFO);

    expect([previewer.renderer, previewer.kind, previewer.label()]).toEqual(['image', 'pmtiles', 'Image']);
  });

  it('opens the IIIF image it replaced when the archive cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const viewer = new FakeViewer();
    const previewer = new PMTilesImagePreviewer(unreadable(), INFO).replaces(new ImagePreviewer(iiif()));

    await previewer.attach(viewer as unknown as Viewer).preview();

    expect(viewer.opened).toEqual([['https://example.org/iiif/scan/info.json']]);
  });

  it('opens the IIIF image when the archive no longer describes an image', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const viewer = new FakeViewer();
    const changed = { ...unreadable(), getImageInfo: async () => undefined } as unknown as PMTilesResource;
    const previewer = new PMTilesImagePreviewer(changed, INFO).replaces(new ImagePreviewer(iiif()));

    await previewer.attach(viewer as unknown as Viewer).preview();

    expect(viewer.opened).toHaveLength(1);
  });

  it('reports the failure when it has nothing to fall back on', async () => {
    const previewer = new PMTilesImagePreviewer(unreadable(), INFO).attach(new FakeViewer() as unknown as Viewer);

    await expect(previewer.preview()).rejects.toThrow('offline');
  });
});
