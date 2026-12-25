'use client';

import 'leaflet/dist/leaflet.css';
import { useEffect } from 'react';
import L from 'leaflet';
import { AttributionControl, MapContainer, Marker, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import type { Memory, MemoryStatus, MemoryWho } from '@/types/memory';
import { PEOPLE } from '@/lib/people';
import { TILE_ATTRIBUTION, TILE_URL, type ThemeTokens } from '@/lib/theme';
import { mapTarget, prefetchMap, startZoom } from '@/lib/map-tiles';
import { useWorld } from '@/store/world-store';

/**
 * Implementasi Peta 2D. HANYA di-load di browser lewat MapView (dynamic, ssr:false)
 * karena Leaflet mengakses window saat di-import.
 */

const HEART =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-9.6-9.1C.9 8 2.9 4.5 6.4 4.5c2.1 0 3.6 1.2 4.4 2.5h2.4c.8-1.3 2.3-2.5 4.4-2.5 3.5 0 5.5 3.5 4 6.9-2.1 4.5-9.6 9.1-9.6 9.1z"/></svg>';
const STAR =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 16.8l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>';

const iconCache = new Map<string, L.DivIcon>();
function pinIcon(status: MemoryStatus, who: MemoryWho, selected: boolean): L.DivIcon {
  const key = `${status}-${who}-${selected}`;
  let icon = iconCache.get(key);
  if (!icon) {
    icon = L.divIcon({
      className: 'olw-pin-wrap',
      html:
        status === 'visited' && who !== 'together'
          ? `<div class="olw-pin olw-pin--${who}${selected ? ' is-selected' : ''}"><span class="olw-pin__initial">${PEOPLE[who].initial}</span></div>`
          : `<div class="olw-pin olw-pin--${status}${selected ? ' is-selected' : ''}">${status === 'visited' ? HEART : STAR}</div>`,
      iconSize: [38, 46],
      iconAnchor: [19, 44],
    });
    iconCache.set(key, icon);
  }
  return icon;
}

function Controller({ visible }: { visible: boolean }) {
  const map = useMap();
  const request = useWorld((s) => s.mapRequest);
  const setMapView = useWorld((s) => s.setMapView);
  const backToGlobe = useWorld((s) => s.backToGlobe);
  const select = useWorld((s) => s.select);

  // Permintaan baru dari globe → "mendarat" di kota tujuan
  useEffect(() => {
    if (!request) return;
    map.invalidateSize();
    const to = mapTarget(request);
    prefetchMap(to.center, to.zoom);
    map.setView(to.center, startZoom(to.zoom), { animate: false });

    // Globe baru dilepas setelah gambar peta ada, supaya tidak pernah ada layar kosong di antaranya
    let tiles: L.GridLayer | undefined;
    map.eachLayer((l) => {
      if (l instanceof L.GridLayer) tiles = l;
    });
    let land: ReturnType<typeof setTimeout> | undefined;
    const reveal = () => {
      clearTimeout(limit);
      tiles?.off('load', reveal);
      useWorld.getState().setMapReady(request.nonce);
      land = setTimeout(() => map.flyTo(to.center, to.zoom, { duration: 1.1 }), 60);
    };
    const limit = setTimeout(reveal, 1800); // sinyal jelek → jangan menunggu selamanya
    if (tiles?.isLoading()) tiles.on('load', reveal);
    else reveal();
    return () => {
      clearTimeout(limit);
      clearTimeout(land);
      tiles?.off('load', reveal);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.nonce]);

  // Ukuran peta harus dihitung ulang setiap kali layer peta tampil lagi
  useEffect(() => {
    if (!visible) return;
    const t = setTimeout(() => map.invalidateSize(), 80);
    return () => clearTimeout(t);
  }, [visible, map]);

  useMapEvents({
    moveend() {
      const c = map.getCenter();
      setMapView({ lat: c.lat, lng: c.lng, zoom: map.getZoom() });
    },
    zoomend() {
      // Zoom out jauh → kembali ke globe (kecuali sedang memilih titik)
      if (visible && map.getZoom() <= 3 && !useWorld.getState().editor.picking) backToGlobe();
    },
    click() {
      select(null);
    },
  });

  return null;
}

export interface LeafletCanvasProps {
  memories: Memory[];
  theme: ThemeTokens;
  visible: boolean;
}

export default function LeafletCanvas({ memories, theme, visible }: LeafletCanvasProps) {
  const selectedId = useWorld((s) => s.selectedMemoryId);
  const select = useWorld((s) => s.select);
  const initial = useWorld.getState().mapRequest;

  return (
    <MapContainer
      center={initial?.center ?? [-6.2, 106.8]}
      zoom={initial?.zoom ?? 5}
      minZoom={2}
      maxZoom={19}
      zoomControl={false}
      attributionControl={false}
      worldCopyJump
      className={`olw-map olw-map--${theme.tiles}`}
      style={{ width: '100%', height: '100%' }}
    >
      <TileLayer
        url={TILE_URL}
        attribution={TILE_ATTRIBUTION}
        maxZoom={19}
        // bawaan di HP: gambar baru dimuat setelah jari berhenti → tepi peta kosong saat digeser
        updateWhenIdle={false}
        keepBuffer={3}
        // OSM mensyaratkan header Referer pada request tile
        referrerPolicy="strict-origin-when-cross-origin"
      />
      <AttributionControl position="bottomleft" prefix={false} />
      <Controller visible={visible} />
      {memories.map((m) => (
        <Marker
          key={m.id}
          position={[m.lat, m.lng]}
          icon={pinIcon(m.status, m.who, m.id === selectedId)}
          zIndexOffset={m.id === selectedId ? 1000 : 0}
          eventHandlers={{ click: () => select(m.id) }}
          title={m.title}
        />
      ))}
    </MapContainer>
  );
}
