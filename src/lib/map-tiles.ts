import type { Bounds, LatLngTuple } from './geo';
import { TILE_URL } from './theme';

/** Perhitungan kecil untuk peta 2D tanpa memuat Leaflet (dipakai globe untuk menyiapkan gambar peta lebih awal). */

const project = (lat: number, lng: number, z: number) => {
  const n = 256 * 2 ** z;
  const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return { x: ((lng + 180) / 360) * n, y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n };
};

/** Posisi akhir peta untuk sebuah permintaan: pas-kan semua kenangan di kota itu, atau zoom yang diminta. */
export function mapTarget(req: { center: LatLngTuple; zoom?: number; bounds?: Bounds }): { center: LatLngTuple; zoom: number } {
  if (!req.bounds) return { center: req.center, zoom: req.zoom ?? 13 };
  const [[s, w], [n, e]] = req.bounds;
  const a = project(n, w, 0);
  const b = project(s, e, 0);
  const pad = 140;
  const fit = Math.min(
    (window.innerWidth - pad) / Math.max(b.x - a.x, 1e-9),
    (window.innerHeight - pad) / Math.max(b.y - a.y, 1e-9),
  );
  return { center: [(s + n) / 2, (w + e) / 2], zoom: Math.max(3, Math.min(16, Math.floor(Math.log2(fit)))) };
}

/** Peta mulai sedikit lebih jauh lalu "mendarat" ke posisi akhir. */
export const startZoom = (zoom: number) => Math.max(zoom - 2, 4);

const done = new Set<string>();

/** Unduh gambar peta seluas layar ke cache browser, supaya sudah ada saat petanya muncul. */
export function prefetchMap(center: LatLngTuple, zoom: number) {
  for (const z of [startZoom(zoom), zoom]) {
    const c = project(center[0], center[1], z);
    const max = 2 ** z;
    for (let y = Math.floor((c.y - window.innerHeight / 2) / 256); y <= Math.floor((c.y + window.innerHeight / 2) / 256); y++) {
      for (let x = Math.floor((c.x - window.innerWidth / 2) / 256); x <= Math.floor((c.x + window.innerWidth / 2) / 256); x++) {
        if (y < 0 || y >= max) continue;
        const url = TILE_URL.replace('{z}', String(z)).replace('{x}', String(((x % max) + max) % max)).replace('{y}', String(y));
        if (done.has(url)) continue;
        done.add(url);
        const img = new Image();
        img.referrerPolicy = 'strict-origin-when-cross-origin'; // diwajibkan OSM
        img.src = url;
      }
    }
  }
}
