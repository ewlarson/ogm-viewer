import { describe, it, expect, vi, afterEach } from '@stencil/vitest';
import { EtagMismatch, Protocol } from 'pmtiles';

import PMTilesResource, { NoStoreSource } from './pmtiles';
import type { RequestTransform } from '../request';

const URL = 'https://example.com/tiles.pmtiles';

// The archive is private; reach in the way wms.test.ts already does for a protected method,
// rather than widening the field just for this.
const archiveOf = (resource: PMTilesResource) => (resource as any).archive;

describe('PMTilesResource', () => {
  afterEach(() => vi.restoreAllMocks());

  it('has no custom headers or credentials without a transform', () => {
    const source = archiveOf(new PMTilesResource('id', URL)).source;

    expect(source.getKey()).toEqual(URL);
    expect([...source.customHeaders.entries()]).toEqual([]);
    expect(source.credentials).toBeUndefined();
  });

  it('carries headers from a transform into the archive source', () => {
    const transform: RequestTransform = () => ({ headers: { Authorization: 'Bearer token' } });
    const source = archiveOf(new PMTilesResource('id', URL, undefined, transform)).source;

    expect(source.customHeaders.get('Authorization')).toEqual('Bearer token');
  });

  it('carries credentials from a transform into the archive source', () => {
    const transform: RequestTransform = () => ({ credentials: 'include' });
    const source = archiveOf(new PMTilesResource('id', URL, undefined, transform)).source;

    expect(source.credentials).toEqual('include');
  });

  it("drops 'omit' credentials rather than passing them to FetchSource, which doesn't accept them", () => {
    const transform: RequestTransform = () => ({ credentials: 'omit' });
    const source = archiveOf(new PMTilesResource('id', URL, undefined, transform)).source;

    expect(source.credentials).toBeUndefined();
  });

  it('asks the transform for a tile request, not a metadata one - the archive serves both from the same source', () => {
    const seen: string[] = [];
    const transform: RequestTransform = (_url, resourceType) => {
      seen.push(resourceType);
      return undefined;
    };

    new PMTilesResource('id', URL, undefined, transform);
    expect(seen).toEqual(['tile']);
  });

  // The protocol handler looks archives up by the exact URL getMapLibreSourceUrl() embeds in the
  // pmtiles:// source, so a rewritten URL would make this instance unreachable from a tile request.
  it('keeps the plain resource url in the pmtiles:// source even when the transform rewrote it', () => {
    const transform: RequestTransform = () => ({ url: 'https://proxy.example.com/tiles.pmtiles', headers: { Authorization: 'Bearer token' } });
    const resource = new PMTilesResource('id', URL, undefined, transform);

    expect(resource.getMapLibreSourceUrl()).toEqual(`pmtiles://${URL}`);
    expect(archiveOf(resource).source.getKey()).toEqual(URL);
  });

  it('registers the archive with the shared protocol, so a tile request reuses it rather than opening a second, unauthenticated one', () => {
    const addSpy = vi.spyOn(Protocol.prototype, 'add');
    const resource = new PMTilesResource('id', URL);

    expect(addSpy).toHaveBeenCalledWith(archiveOf(resource));
  });

  describe('an archive that holds a scan in pixel space', () => {
    const IIIF = { width: 10352, height: 6512, maxZoom: 5, tiles: [{ width: 512, scaleFactors: [1, 2, 4, 8, 16, 32] }] };

    const archiveWith = (tileType: number, metadata: object) => {
      const resource = new PMTilesResource('id', URL);
      vi.spyOn(archiveOf(resource), 'getHeader').mockResolvedValue({ tileType });
      vi.spyOn(archiveOf(resource), 'getMetadata').mockResolvedValue(metadata);
      return resource;
    };

    it('reads the image from the iiif block in its metadata', async () => {
      const resource = archiveWith(3, { iiif: IIIF });

      expect(await resource.getImageInfo()).toEqual({ width: 10352, height: 6512, tileSize: 512, maxZoom: 5, mimeType: 'image/jpeg' });
    });

    it('reports the IIIF service the archive says it copied', async () => {
      const resource = archiveWith(4, { iiif: IIIF, source: { iiifService: 'https://example.org/iiif/scan' } });

      expect(await resource.getImageInfo()).toMatchObject({ mimeType: 'image/webp', sourceService: 'https://example.org/iiif/scan' });
    });

    it("leaves the map reader's requests alone: telling an image apart changes nothing", async () => {
      const resource = archiveWith(3, { iiif: IIIF });
      await resource.getImageInfo();

      expect(archiveOf(resource).source.chromeWindowsNoCache).toBe(false);
    });

    it.each([
      ['no iiif block', 3, { vector_layers: [] }],
      ['vector tiles', 1, { iiif: IIIF }],
      ['no tile size', 3, { iiif: { ...IIIF, tiles: [] } }],
      ['non-square tiles', 3, { iiif: { ...IIIF, tiles: [{ width: 512, height: 256 }] } }],
      ['no max zoom', 3, { iiif: { ...IIIF, maxZoom: undefined } }],
    ])('is map tiles, as before, with %s', async (_why, tileType, metadata) => {
      expect(await archiveWith(tileType, metadata).getImageInfo()).toBeUndefined();
    });
  });

  describe('NoStoreSource', () => {
    const respond = (status: number, body = new Uint8Array([1, 2, 3, 4]), headers: Record<string, string> = {}) =>
      vi.spyOn(global, 'fetch').mockResolvedValue(new Response(body, { status, headers }));

    it("asks for the range past the browser's HTTP cache, with the transform's headers and credentials", async () => {
      const fetch = respond(206);
      const source = new NoStoreSource(URL, new Headers({ Authorization: 'Bearer token' }), 'include');

      const { data } = await source.getBytes(100, 4);

      const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(URL);
      expect(init.cache).toBe('no-store');
      expect(init.credentials).toBe('include');
      expect(new Headers(init.headers).get('range')).toBe('bytes=100-103');
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer token');
      expect([...new Uint8Array(data)]).toEqual([1, 2, 3, 4]);
    });

    it('keeps only the requested bytes from a server that ignored the range', async () => {
      respond(200, new Uint8Array([1, 2, 3, 4, 5, 6]));

      const { data } = await new NoStoreSource(URL).getBytes(0, 4);

      expect(data.byteLength).toBe(4);
    });

    it('fails on anything but a range response', async () => {
      respond(404);

      await expect(new NoStoreSource(URL).getBytes(100, 4)).rejects.toThrow('404');
    });

    it('reports a changed archive the way PMTiles expects, so it drops its cache and retries', async () => {
      respond(206, undefined, { ETag: '"new"' });

      await expect(new NoStoreSource(URL).getBytes(100, 4, undefined, '"old"')).rejects.toBeInstanceOf(EtagMismatch);
    });

    it('shares the archive cache with the map reader, being keyed the same way', () => {
      expect(new NoStoreSource(URL).getKey()).toBe(archiveOf(new PMTilesResource('id', URL)).source.getKey());
    });
  });
});
