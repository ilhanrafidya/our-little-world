'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Globe, { type GlobeMethods } from 'react-globe.gl';
import * as THREE from 'three';
import { haversineKm, type Arc, type City } from '@/lib/geo';
import { mapTarget, prefetchMap } from '@/lib/map-tiles';
import { subsolarPoint } from '@/lib/sun';
import type { ThemeTokens } from '@/lib/theme';
import type { MemoryWho } from '@/types/memory';
import { useWorld } from '@/store/world-store';
import { runJourney } from './journeyEngine';
import { DetailLayer } from './detailLayer';
import { sound } from '@/lib/sound';
import { PEOPLE } from '@/lib/people';

/**
 * Implementasi Globe 3D. HANYA di-load di browser lewat GlobeView (dynamic, ssr:false)
 * karena three.js butuh window/WebGL.
 */

const TEX = 'https://cdn.jsdelivr.net/npm/three-globe/example/img';
const DAY_TEXTURE = `${TEX}/earth-blue-marble.jpg`;
const NIGHT_TEXTURE = `${TEX}/earth-night.jpg`;

const DEFAULT_POV = { lat: -2.5, lng: 117, altitude: 2.2 }; // Indonesia
const ENTER_MAP_ALTITUDE = 0.28;
const CITY_SNAP_PX = 90; // sejauh ini dari jari, zoom dianggap menuju kota itu
const OPEN_MAP_ZOOM = 7; // skala peta yang sama dengan pemandangan globe di ketinggian ENTER_MAP_ALTITUDE
const TAP_RADIUS_PX = 24;

// Shader siang/malam: tekstur siang di sisi yang terkena matahari, lampu kota di sisi malam.
const vertexShader = /* glsl */ `
  varying vec3 vNormal;
  varying vec2 vUv;
  void main() {
    vNormal = normalize(normalMatrix * normal);
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  #define PI 3.141592653589793
  uniform sampler2D dayTexture;
  uniform sampler2D nightTexture;
  uniform vec2 sunPosition;
  uniform vec2 globeRotation;
  uniform float lookMode; // 0 = seluruh bumi siang, 1 = seluruh bumi malam (lampu kota), 2 = realistis (garis matahari)
  varying vec3 vNormal;
  varying vec2 vUv;

  float toRad(in float a) { return a * PI / 180.0; }

  vec3 Polar2Cartesian(in vec2 c) { // [lng, lat]
    float theta = toRad(90.0 - c.x);
    float phi = toRad(90.0 - c.y);
    return vec3(sin(phi) * cos(theta), cos(phi), sin(phi) * sin(theta));
  }

  void main() {
    float invLon = toRad(globeRotation.x);
    float invLat = -toRad(globeRotation.y);
    mat3 rotX = mat3(1, 0, 0, 0, cos(invLat), -sin(invLat), 0, sin(invLat), cos(invLat));
    mat3 rotY = mat3(cos(invLon), 0, sin(invLon), 0, 1, 0, -sin(invLon), 0, cos(invLon));
    vec3 rotatedSunDirection = rotX * rotY * Polar2Cartesian(sunPosition);
    float intensity = dot(normalize(vNormal), normalize(rotatedSunDirection));
    vec4 dayColor = texture2D(dayTexture, vUv);
    vec4 lights = texture2D(nightTexture, vUv);

    // Tampilan malam: benua tetap jelas (cahaya bulan kebiruan) + lampu kota menyala terang di seluruh dunia
    vec3 moonlit = dayColor.rgb * vec3(0.5, 0.6, 0.92) + vec3(0.02, 0.03, 0.07);
    float lum = max(max(lights.r, lights.g), lights.b);
    float glow = smoothstep(0.04, 0.45, lum);
    vec3 city = lights.rgb * 1.6 + vec3(1.0, 0.8, 0.45) * glow * 1.1;
    vec3 nightColor = min(moonlit * (1.0 - glow * 0.45) + city, vec3(1.0));

    float blendFactor;
    if (lookMode < 0.5) blendFactor = 1.0;
    else if (lookMode < 1.5) blendFactor = 0.0;
    else blendFactor = smoothstep(-0.2, 0.2, intensity);

    gl_FragColor = vec4(mix(nightColor, dayColor.rgb, blendFactor), 1.0);
  }
`;

type Controls = {
  autoRotate: boolean;
  autoRotateSpeed: number;
  enableDamping: boolean;
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
};


export interface GlobeCanvasProps {
  cities: City[];
  arcs: Arc[];
  journeys: Record<MemoryWho, City[]>;
  theme: ThemeTokens;
  /** tampilkan garis rute saat globe diam (opsi pengguna, default mati) */
  showRoutes: boolean;
  /** bumi berputar pelan otomatis (opsi pengguna, default nyala) */
  autoRotate: boolean;
}

export default function GlobeCanvas({ cities, arcs, journeys, theme, showRoutes, autoRotate }: GlobeCanvasProps) {
  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;
  const globeRef = useRef<GlobeMethods | undefined>(undefined);
  const busyRef = useRef(false); // sedang animasi kamera → abaikan ambang zoom
  // true hanya saat jari benar-benar menggeser/mencubit globe (bukan animasi atau sisa gerakan)
  const gestureRef = useRef(false);
  const gestureTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const citiesRef = useRef(cities);
  citiesRef.current = cities;

  const mode = useWorld((s) => s.mode);
  const journeyState = useWorld((s) => s.journey);
  const enterMap = useWorld((s) => s.enterMap);
  const stopJourney = useWorld((s) => s.stopJourney);

  const modeRef = useRef(mode);
  modeRef.current = mode;

  // citra satelit saat kamera dekat (lihat detailLayer.ts)
  const detailRef = useRef<DetailLayer | null>(null);
  const [detailOn, setDetailOn] = useState(false);
  useEffect(() => () => detailRef.current?.dispose(), []);

  // ── ukuran layar (iOS: toolbar Safari mengubah tinggi) ──
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const update = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  // ── material siang/malam ──
  const material = useMemo(() => {
    const loader = new THREE.TextureLoader();
    const day = loader.load(DAY_TEXTURE);
    const night = loader.load(NIGHT_TEXTURE);
    // JANGAN set colorSpace = SRGB: ShaderMaterial custom tidak mengonversi balik ke sRGB,
    // sehingga warna jadi jauh lebih gelap. Biarkan nilai piksel lewat apa adanya.
    return new THREE.ShaderMaterial({
      uniforms: {
        dayTexture: { value: day },
        nightTexture: { value: night },
        sunPosition: { value: new THREE.Vector2() },
        globeRotation: { value: new THREE.Vector2() },
        lookMode: { value: 1 },
      },
      vertexShader,
      fragmentShader,
    });
  }, []);

  // Posisi matahari diperbarui tiap menit
  useEffect(() => {
    const updateSun = () => {
      const s = subsolarPoint();
      (material.uniforms.sunPosition!.value as THREE.Vector2).set(s.lng, s.lat);
    };
    updateSun();
    const id = setInterval(updateSun, 60_000);
    return () => clearInterval(id);
  }, [material]);

  // Tampilan bumi mengikuti tema: malam → semua lampu kota menyala, siang → terang, pagi/senja → garis matahari asli
  useEffect(() => {
    const look = theme.phase === 'night' ? 1 : theme.phase === 'day' ? 0 : 2;
    material.uniforms.lookMode!.value = look;
  }, [theme.phase, material]);

  const controls = useCallback(() => globeRef.current?.controls() as unknown as Controls | undefined, []);

  // Penanda kota berupa elemen HTML: selalu tajam di layar retina
  const markerEls = useRef(new Map<string, HTMLDivElement>());
  const flyRef = useRef<(c: City) => void>(() => {});

  // Label kota yang bertabrakan disembunyikan (titiknya tetap ada), lalu muncul lagi begitu ada ruang saat di-zoom
  const hiddenLabels = useRef(new Set<string>());
  const labelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const journeysRef = useRef(journeys);
  journeysRef.current = journeys;
  const layoutLabels = useCallback(() => {
    const g = globeRef.current;
    if (!g) return;
    const hidden = hiddenLabels.current;
    const j = useWorld.getState().journey;
    const goal = j.playing ? journeysRef.current[j.who][j.index]?.key : undefined; // kota tujuan journey selalu terbaca
    const rank = (c: City) => (c.key === goal ? 1e6 : 0) + (c.status === 'visited' ? 1e3 : 0) + Math.min(c.count, 999);
    const placed: { l: number; r: number; t: number; b: number }[] = [];
    const order = [...citiesRef.current].sort((a, b) => rank(b) - rank(a) || a.key.localeCompare(b.key));
    for (const c of order) {
      const label = markerEls.current.get(c.key)?.querySelector<HTMLElement>('.olw-marker__label');
      if (!label || label.parentElement!.style.opacity === '0') continue;
      const p = g.getScreenCoords(c.lat, c.lng, 0.0008);
      // label yang sedang tersembunyi butuh sedikit ruang lebih untuk muncul → tidak kedip bolak-balik
      const pad = hidden.has(c.key) ? 6 : 1;
      const half = label.offsetWidth / 2 + pad;
      const box = { l: p.x - half, r: p.x + half, t: p.y + 13 - pad, b: p.y + 13 + label.offsetHeight + pad };
      const clash = placed.some((o) => box.l < o.r && box.r > o.l && box.t < o.b && box.b > o.t);
      if (clash) hidden.add(c.key);
      else {
        hidden.delete(c.key);
        placed.push(box);
      }
      label.classList.toggle('is-off', clash);
    }
  }, []);
  useEffect(() => () => clearTimeout(labelTimer.current), []);

  const updateMarkers = useCallback((pov: { lat: number; lng: number; altitude: number }) => {
    // Sudut cakrawala yang terlihat dari ketinggian kamera
    const horizon = (Math.acos(1 / (1 + pov.altitude)) * 180) / Math.PI - 3;
    for (const c of citiesRef.current) {
      const el = markerEls.current.get(c.key);
      if (!el) continue;
      const dist = haversineKm(pov, c) / 111.195; // km → derajat
      const visible = dist < horizon;
      el.style.opacity = visible ? '1' : '0';
    }
    // cukup ±8x per detik, dan selalu sekali lagi setelah kamera berhenti
    labelTimer.current ??= setTimeout(() => {
      labelTimer.current = undefined;
      layoutLabels();
    }, 120);
  }, [layoutLabels]);

  const makeMarker = useCallback((d: object) => {
    const c = d as City;
    let el = markerEls.current.get(c.key);
    if (!el) {
      el = document.createElement('div');
      markerEls.current.set(c.key, el);
    }
    // warna titik: berdua = pink, sendiri = warna orangnya, campuran = pink + cincin warna orangnya
    const { together, ilhan, nadya } = c.people;
    let variant: string = c.status;
    let ring: string | null = null;
    if (c.status === 'visited') {
      if (!together && ilhan && !nadya) variant = 'ilhan';
      else if (!together && nadya && !ilhan) variant = 'nadya';
      else if (ilhan || nadya) {
        variant = 'visited olw-marker--mixed';
        ring = ilhan && nadya ? '#fffaf2' : ilhan ? PEOPLE.ilhan.color : PEOPLE.nadya.color;
      }
    }
    el.className = `olw-marker olw-marker--${variant}`;
    if (variant === 'ilhan') el.style.setProperty('--who', PEOPLE.ilhan.color!);
    else if (variant === 'nadya') el.style.setProperty('--who', PEOPLE.nadya.color!);
    else if (ring) el.style.setProperty('--who', ring);
    el.innerHTML = `<span class="olw-marker__dot"></span><span class="olw-marker__label${hiddenLabels.current.has(c.key) ? ' is-off' : ''}"></span>`;
    (el.querySelector('.olw-marker__label') as HTMLSpanElement).textContent = c.name;
    return el;
  }, []);

  // Penanda tidak menerima sentuhan (pointer-events: none) supaya semua jari sampai ke kanvas dan
  // cubit tetap terbaca dua jari. Tap pada kota dicari dari jarak ke titik terdekat.
  const downRef = useRef<{ x: number; y: number; multi: boolean } | null>(null);
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const onPointerMoveCapture = useCallback((e: React.PointerEvent) => {
    if (fingers.current.has(e.pointerId)) fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }, []);
  const onPointerEndCapture = useCallback((e: React.PointerEvent) => {
    fingers.current.delete(e.pointerId);
  }, []);
  /** Tujuan zoom: kota terdekat dari titik tengah kedua jari, atau titik itu sendiri kalau tidak ada kota. */
  const zoomGoal = useCallback((lat: number, lng: number) => {
    const g = globeRef.current!;
    const pts = [...fingers.current.values()];
    const at =
      pts.length >= 2
        ? { x: (pts[0]!.x + pts[1]!.x) / 2, y: (pts[0]!.y + pts[1]!.y) / 2 }
        : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    let city: City | null = null;
    let bestPx = CITY_SNAP_PX;
    for (const c of citiesRef.current) {
      if (markerEls.current.get(c.key)?.style.opacity === '0') continue;
      const p = g.getScreenCoords(c.lat, c.lng, 0.0008);
      const px = Math.hypot(p.x - at.x, p.y - at.y);
      if (px < bestPx) {
        city = c;
        bestPx = px;
      }
    }
    if (city) return { cityKey: city.key, center: [city.lat, city.lng] as [number, number], bounds: city.bounds };
    const spot = g.toGlobeCoords(at.x, at.y) ?? { lat, lng };
    return { center: [spot.lat, spot.lng] as [number, number], zoom: OPEN_MAP_ZOOM };
  }, []);

  const onPointerDownCapture = useCallback((e: React.PointerEvent) => {
    if (e.isPrimary) fingers.current.clear();
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.isPrimary) downRef.current = { x: e.clientX, y: e.clientY, multi: false };
    else if (downRef.current) downRef.current.multi = true;
  }, []);
  const onTap = useCallback((e: React.MouseEvent) => {
    const d = downRef.current;
    if (!d || d.multi || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 8) return;
    let best: City | null = null;
    let bestPx = TAP_RADIUS_PX;
    for (const c of citiesRef.current) {
      const el = markerEls.current.get(c.key);
      if (!el || !el.isConnected || el.style.opacity === '0') continue;
      const r = el.getBoundingClientRect();
      const px = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
      if (px < bestPx) {
        best = c;
        bestPx = px;
      }
    }
    if (best) flyRef.current(best);
  }, []);

  // ── masuk ke peta 2D ──
  const flyIntoCity = useCallback(
    (city: City) => {
      const g = globeRef.current;
      if (!g || modeRef.current !== 'globe') return;
      stopJourney();
      busyRef.current = true;
      const c = controls();
      if (c) c.autoRotate = false;
      g.pointOfView({ lat: city.lat, lng: city.lng, altitude: 0.25 }, 1000);
      // gambar peta diunduh selagi globe terbang ke kota
      const to = mapTarget({ center: [city.lat, city.lng], bounds: city.bounds });
      prefetchMap(to.center, to.zoom);
      setTimeout(() => {
        enterMap({ cityKey: city.key, center: [city.lat, city.lng], bounds: city.bounds });
        busyRef.current = false;
      }, 950);
    },
    [controls, enterMap, stopJourney],
  );
  flyRef.current = flyIntoCity;

  const prefetchAt = useRef(0);
  const onZoom = useCallback(
    ({ lat, lng, altitude }: { lat: number; lng: number; altitude: number }) => {
      (material.uniforms.globeRotation!.value as THREE.Vector2).set(lng, lat);
      updateMarkers({ lat, lng, altitude });
      detailRef.current?.update({ lat, lng, altitude });
      if (busyRef.current || !gestureRef.current || modeRef.current !== 'globe') return;
      const now = performance.now();
      if (altitude > ENTER_MAP_ALTITUDE) {
        // hampir masuk peta → mulai unduh gambar tujuan
        if (altitude < 0.55 && now - prefetchAt.current > 300) {
          prefetchAt.current = now;
          const to = mapTarget(zoomGoal(lat, lng));
          prefetchMap(to.center, to.zoom);
        }
        return;
      }
      gestureRef.current = false;

      busyRef.current = true;
      enterMap(zoomGoal(lat, lng));
      setTimeout(() => (busyRef.current = false), 800);
    },
    [enterMap, material, updateMarkers, zoomGoal],
  );

  const onGlobeReady = useCallback(() => {
    const g = globeRef.current;
    if (!g) return;
    // iPhone layarnya 3x: 2.5 sudah tampak tajam, tanpa membebani GPU seperti 3x penuh
    g.renderer().setPixelRatio(Math.min(window.devicePixelRatio || 1, 2.5));
    if (!detailRef.current) {
      detailRef.current = new DetailLayer(g, material.uniforms, setDetailOn);
      g.renderer().domElement.addEventListener('webglcontextrestored', () => detailRef.current?.reset());
    }

    const c = controls();
    if (c) {
      c.autoRotate = autoRotateRef.current;
      c.autoRotateSpeed = 0.35;
      c.enableDamping = true;
      // Pengguna mulai menggeser globe → hentikan Play Journey
      c.addEventListener('start', () => {
        clearTimeout(gestureTimer.current);
        gestureRef.current = true;
        if (useWorld.getState().journey.playing) useWorld.getState().stopJourney();
      });
      c.addEventListener('end', () => {
        // beri waktu untuk efek "meluncur" (damping) setelah jari diangkat
        clearTimeout(gestureTimer.current);
        gestureTimer.current = setTimeout(() => (gestureRef.current = false), 450);
      });
    }

    const ours = journeys.together;
    const last = ours[ours.length - 1];
    const pov = last ? { lat: last.lat, lng: last.lng, altitude: 2.2 } : DEFAULT_POV;
    g.pointOfView(pov, 0);
    (material.uniforms.globeRotation!.value as THREE.Vector2).set(pov.lng, pov.lat);
    updateMarkers(pov);
  }, [controls, journeys, material, updateMarkers]);

  // Kota baru ditambah → hitung ulang visibilitas penanda
  useEffect(() => {
    const g = globeRef.current;
    if (g) requestAnimationFrame(() => updateMarkers(g.pointOfView()));
  }, [cities, updateMarkers]);

  // Opsi bumi berputar diubah dari menu settings
  useEffect(() => {
    const c = controls();
    if (c && !busyRef.current) c.autoRotate = autoRotate;
  }, [autoRotate, controls]);

  // ── Back to Globe: animasi "terbang keluar" dari posisi peta terakhir ──
  const prevMode = useRef(mode);
  useEffect(() => {
    const g = globeRef.current;
    const prev = prevMode.current;
    prevMode.current = mode;
    if (!g) return;

    if (mode === 'map') {
      gestureRef.current = false;
      const t = setTimeout(() => g.pauseAnimation(), 2800); // setelah globe pasti sudah tertutup peta
      return () => clearTimeout(t);
    }

    if (prev === 'map' && mode === 'globe') {
      gestureRef.current = false;
      g.resumeAnimation();
      busyRef.current = true;
      const v = useWorld.getState().mapView;
      const lat = v?.lat ?? DEFAULT_POV.lat;
      const lng = v?.lng ?? DEFAULT_POV.lng;
      g.pointOfView({ lat, lng, altitude: 0.45 }, 0);
      g.pointOfView({ lat, lng, altitude: 2.2 }, 1600);
      const t = setTimeout(() => {
        busyRef.current = false;
        const c = controls();
        if (c) c.autoRotate = autoRotateRef.current;
      }, 1700);
      return () => clearTimeout(t);
    }
  }, [mode, controls]);

  // ── Play Journey (lihat journeyEngine.ts) ──
  const [burst, setBurst] = useState<City | null>(null);
  useEffect(() => {
    if (!journeyState.playing) return;
    const journey = journeys[journeyState.who];
    const color = PEOPLE[journeyState.who].color ?? theme.accent;
    const g = globeRef.current;
    if (!g || journey.length === 0) {
      stopJourney();
      return;
    }
    const c = controls();
    if (c) c.autoRotate = false;
    busyRef.current = true;

    let burstTimer: ReturnType<typeof setTimeout> | undefined;
    const run = runJourney(g, journey, color, {
      onPov: (pov) => {
        (material.uniforms.globeRotation!.value as THREE.Vector2).set(pov.lng, pov.lat);
        updateMarkers(pov);
        detailRef.current?.update(pov);
      },
      onArrive: (city) => {
        sound.arrive();
        setBurst(city);
        clearTimeout(burstTimer);
        burstTimer = setTimeout(() => setBurst(null), 2200);
      },
    });

    return () => {
      run.cancel();
      clearTimeout(burstTimer);
      setBurst(null);
      busyRef.current = false;
      const cc = controls();
      if (cc) cc.autoRotate = autoRotateRef.current;
    };
    // theme.accent sengaja tidak jadi dependency: ganti tema tidak boleh mengulang journey
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [journeyState.playing, journeyState.who, journeys, controls, stopJourney, material, updateMarkers]);

  // Kota yang punya kenangan baru dari pasangan → penanda bercahaya
  const newIds = useWorld((s) => s.newIds);
  const allMemories = useWorld((s) => s.memories);
  useEffect(() => {
    const keys = new Set((allMemories ?? []).filter((m) => newIds.includes(m.id)).map((m) => m.cityKey));
    for (const [key, el] of markerEls.current) el.classList.toggle('olw-marker--new', keys.has(key));
  }, [newIds, allMemories, cities]);

  // Saat mobil melaju, penanda kota diredupkan agar kendaraan tidak tertutup
  const carTravel = journeyState.playing && journeyState.phase === 'travel' && journeyState.vehicle === 'car';
  useEffect(() => {
    document.documentElement.classList.toggle('olw-car-travel', carTravel);
    return () => document.documentElement.classList.remove('olw-car-travel');
  }, [carTravel]);

  // ── data visual ──
  const visibleArcs = useMemo(() => (showRoutes && !journeyState.playing ? arcs : []), [showRoutes, journeyState.playing, arcs]);

  // Gelombang cahaya hanya saat tiba di kota (Play Journey)
  const rings = useMemo(() => (burst ? [{ lat: burst.lat, lng: burst.lng }] : []), [burst]);

  if (size.w === 0) return null;

  return (
    <>
    <div
      onPointerDownCapture={onPointerDownCapture}
      onPointerMoveCapture={onPointerMoveCapture}
      onPointerUpCapture={onPointerEndCapture}
      onPointerCancelCapture={onPointerEndCapture}
      onClick={onTap}
    >
    <Globe
      ref={globeRef}
      width={size.w}
      height={size.h}
      backgroundColor="rgba(0,0,0,0)"
      rendererConfig={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
      globeMaterial={material}
      showAtmosphere
      atmosphereColor={theme.atmosphere}
      atmosphereAltitude={0.2}
      onGlobeReady={onGlobeReady}
      onZoom={onZoom}
      // Penanda kota (HTML, tajam di retina)
      htmlElementsData={cities}
      htmlLat="lat"
      htmlLng="lng"
      htmlAltitude={0.0008}
      htmlElement={makeMarker}
      htmlTransitionDuration={0}
      // Gelombang cahaya saat tiba di kota
      ringsData={rings}
      ringLat="lat"
      ringLng="lng"
      ringColor={() => (t: number) => `rgba(255,250,242,${Math.max(0, 1 - t)})`}
      ringMaxRadius={4}
      ringPropagationSpeed={3}
      ringRepeatPeriod={450}
      ringAltitude={0.003}
      // Garis rute (opsional)
      arcsData={visibleArcs}
      arcStartLat="startLat"
      arcStartLng="startLng"
      arcEndLat="endLat"
      arcEndLng="endLng"
      arcColor={(d: object) =>
        (d as Arc).kind === 'wish' ? [`rgba(${theme.wishRgb},0.7)`, `rgba(${theme.wishRgb},0.2)`] : theme.arc
      }
      arcStroke={(d: object) => ((d as Arc).kind === 'wish' ? 0.22 : 0.45)}
      arcDashLength={(d: object) => ((d as Arc).kind === 'wish' ? 0.04 : 0.55)}
      arcDashGap={(d: object) => ((d as Arc).kind === 'wish' ? 0.04 : 0.2)}
      arcDashAnimateTime={(d: object) => ((d as Arc).kind === 'wish' ? 0 : 2600)}
      arcAltitudeAutoScale={0.45}
      arcsTransitionDuration={600}
    />
    </div>
    <p
      className={`pointer-events-none fixed right-3 top-[calc(env(safe-area-inset-top)+4.25rem)] z-10 text-[9px] font-medium tracking-tight text-cream-50/45 transition-opacity duration-500 ${
        detailOn && mode === 'globe' ? 'opacity-100' : 'opacity-0'
      }`}
    >
      Imagery © Esri, Maxar
    </p>
    </>
  );
}
