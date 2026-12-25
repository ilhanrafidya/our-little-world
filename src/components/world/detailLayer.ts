import * as THREE from 'three';
import type { GlobeMethods } from 'react-globe.gl';

/**
 * Citra satelit di permukaan globe, dengan cara kerja seperti Google Earth:
 * bumi dibagi jadi pohon potongan (quadtree). Setiap saat dipilih potongan yang resolusinya
 * pas dengan piksel layar; yang kasar tampil dulu, lalu ditimpa yang lebih tajam satu per satu.
 * Jadi gambar langsung menajam bertahap, tidak menunggu seluruh area selesai diunduh.
 *
 * Warnanya melewati rumus siang/malam yang sama dengan globe (uniform dipakai bersama).
 */

const TILE = (z: number, x: number, y: number) =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

const SHOW_BELOW = 1.95; // mulai terlihat begitu pengguna mulai zoom (posisi awal globe = 2.2)
const FULL_BELOW = 1.35;
const PRELOAD_BELOW = 2.7; // potongan paling kasar disiapkan sebelum zoom dimulai
const TILE_ALT = 0.00025;
const ROOT_Z = 3;
const MAX_Z = 13;
const TEXEL = 256 * 1.15; // potongan dipecah kalau di layar lebih besar dari ini (piksel perangkat)
const PARALLEL = 14;
const UPLOADS_PER_FRAME = 4;
const MAX_CACHE = 240;
const FADE_S = 0.28;

const D2R = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const latOf = (y: number, z: number) => Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) / D2R;
const lngOf = (x: number, z: number) => (x / 2 ** z) * 360 - 180;

const vertexShader = /* glsl */ `
  attribute vec2 worldUv;
  varying vec3 vNormal;
  varying vec2 vUv;
  varying vec2 vWorldUv;
  void main() {
    vNormal = normalize(normalMatrix * normal);
    vUv = uv;
    vWorldUv = worldUv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  #define PI 3.141592653589793
  uniform sampler2D satTexture;
  uniform sampler2D nightTexture;
  uniform vec2 sunPosition;
  uniform vec2 globeRotation;
  uniform float lookMode;
  uniform float opacity;
  uniform float closeUp; // 0 = jauh, 1 = dekat
  varying vec3 vNormal;
  varying vec2 vUv;
  varying vec2 vWorldUv;

  float toRad(in float a) { return a * PI / 180.0; }
  vec3 Polar2Cartesian(in vec2 c) {
    float theta = toRad(90.0 - c.x);
    float phi = toRad(90.0 - c.y);
    return vec3(sin(phi) * cos(theta), cos(phi), sin(phi) * sin(theta));
  }

  void main() {
    float invLon = toRad(globeRotation.x);
    float invLat = -toRad(globeRotation.y);
    mat3 rotX = mat3(1, 0, 0, 0, cos(invLat), -sin(invLat), 0, sin(invLat), cos(invLat));
    mat3 rotY = mat3(cos(invLon), 0, sin(invLon), 0, 1, 0, -sin(invLon), 0, cos(invLon));
    vec3 sunDir = rotX * rotY * Polar2Cartesian(sunPosition);
    float intensity = dot(normalize(vNormal), normalize(sunDir));

    // citra satelit sedikit diredam agar senada dengan tekstur globe
    vec3 sat = texture2D(satTexture, vUv).rgb;
    float g = dot(sat, vec3(0.299, 0.587, 0.114));
    vec3 dayColor = mix(vec3(g), sat, 0.88) * 0.96;
    vec4 lights = texture2D(nightTexture, vWorldUv);

    // Tampilan jauh: rumus yang sama dengan globe
    vec3 moonlit = dayColor * mix(vec3(0.5, 0.6, 0.92), vec3(0.6, 0.7, 1.0), closeUp) + vec3(0.02, 0.03, 0.07);
    float lum = max(max(lights.r, lights.g), lights.b);
    float glow = smoothstep(0.04, 0.45, lum);
    vec3 farCity = lights.rgb * 1.6 + vec3(1.0, 0.8, 0.45) * glow * 1.1;

    // Tampilan dekat: tekstur lampu kota resolusinya rendah, kalau diperbesar jadi gumpalan kabur yang menutupi
    // citra. Jadi lampunya hanya menentukan DI MANA kota menyala; bentuknya mengikuti detail satelit, dan laut gelap.
    float land = 1.0 - smoothstep(0.05, 0.13, sat.b - sat.r);
    float urban = smoothstep(0.12, 0.85, lum) * (0.12 + 1.5 * smoothstep(0.2, 0.52, g)) * land;
    vec3 nearCity = vec3(1.0, 0.75, 0.4) * urban;

    vec3 nightColor = min(moonlit * (1.0 - glow * 0.45 * (1.0 - closeUp)) + mix(farCity, nearCity, closeUp), vec3(1.0));

    float blend;
    if (lookMode < 0.5) blend = 1.0;
    else if (lookMode < 1.5) blend = 0.0;
    else blend = smoothstep(-0.2, 0.2, intensity);

    gl_FragColor = vec4(mix(nightColor, dayColor, blend), opacity);
  }
`;

type Uniforms = Record<string, THREE.IUniform>;
type Pov = { lat: number; lng: number; altitude: number };

interface Tile {
  key: string;
  z: number;
  x: number;
  y: number;
  /** pusat potongan (posisi di permukaan) + jari-jari pembungkusnya */
  center: THREE.Vector3;
  radius: number;
  angle: number;
  edge: number;
  state: 'idle' | 'loading' | 'decoded' | 'ready' | 'failed';
  img: HTMLImageElement | null;
  mesh: THREE.Mesh | null;
  mat: THREE.ShaderMaterial | null;
  tex: THREE.Texture | null;
  fade: number;
  show: boolean;
  used: number;
  prio: number;
  retryAt: number;
  tries: number;
}

export class DetailLayer {
  private tiles = new Map<string, Tile>();
  private wanted: Tile[] = [];
  private loading = 0;
  private raf = 0;
  private stamp = 0;
  private lastPick = 0;
  private dirty = true;
  private disposed = false;
  private visible = false;
  private alt = 9;
  private closeUp = { value: 0 };
  private R: number;
  private frustum = new THREE.Frustum();
  private m = new THREE.Matrix4();
  private camDir = new THREE.Vector3();
  private view = new THREE.Vector3();
  private horizon = 0;
  private pxPerUnit = 1;
  private maxZ = MAX_Z;

  constructor(
    private g: GlobeMethods,
    private shared: Uniforms,
    private onVisible: (v: boolean) => void,
  ) {
    this.R = g.getGlobeRadius();
    let last = performance.now();
    const loop = (now: number) => {
      if (this.disposed) return;
      const dt = Math.min(now - last, 100) / 1000;
      last = now;
      this.tick(now, dt);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  /** dipanggil setiap kamera berubah */
  update(pov: Pov) {
    this.alt = pov.altitude;
    this.dirty = true;
  }

  /** WebGL sempat hilang (iOS membersihkan memori) → buang semua, nanti dimuat ulang */
  reset() {
    for (const t of [...this.tiles.values()]) this.drop(t);
    this.dirty = true;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.reset();
  }

  private tick(now: number, dt: number) {
    const near = this.alt < PRELOAD_BELOW;
    if (near && this.dirty && now - this.lastPick > 80) {
      this.lastPick = now;
      this.dirty = false;
      this.pick(now);
    }

    // kirim ke GPU sedikit-sedikit per frame → tidak ada sentakan saat dicubit
    let budget = UPLOADS_PER_FRAME;
    for (const t of this.wanted) {
      if (budget === 0) break;
      if (t.state === 'decoded') {
        this.upload(t);
        budget--;
      }
    }

    const layer = 1 - smooth(FULL_BELOW, SHOW_BELOW, this.alt);
    this.closeUp.value = 1 - smooth(0.8, 1.7, this.alt);
    let any = false;
    for (const t of this.tiles.values()) {
      if (!t.mesh) continue;
      if (t.show && t.fade < 1) {
        t.fade = Math.min(1, t.fade + dt / FADE_S);
        if (t.fade === 1) this.dirty = true; // induknya mungkin sudah tertutup penuh
      }
      const o = t.show ? t.fade * layer : 0;
      t.mat!.uniforms.opacity!.value = o;
      t.mesh.visible = o > 0.002;
      any ||= t.mesh.visible;
    }

    const vis = any && layer > 0.3;
    if (vis !== this.visible) {
      this.visible = vis;
      this.onVisible(vis);
    }
  }

  /** Pilih potongan yang dibutuhkan kamera saat ini. */
  private pick(now: number) {
    const cam = this.g.camera() as THREE.PerspectiveCamera;
    const renderer = this.g.renderer() as THREE.WebGLRenderer;
    cam.updateMatrixWorld();
    this.m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.m);
    this.camDir.copy(cam.position).normalize();
    this.horizon = Math.acos(clamp(this.R / cam.position.length(), 0, 1));
    this.pxPerUnit = renderer.domElement.height / (2 * Math.tan((cam.fov * D2R) / 2));
    this.maxZ = this.alt < SHOW_BELOW ? MAX_Z : ROOT_Z;

    this.stamp++;
    this.wanted = [];
    for (const t of this.tiles.values()) t.show = false;
    const n = 2 ** ROOT_Z;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) this.visit(ROOT_Z, x, y, cam);

    // kasar dulu, lalu dari tengah layar ke tepi
    this.wanted.sort((a, b) => a.z - b.z || a.prio - b.prio);
    for (const t of this.tiles.values()) {
      if (t.state === 'loading' && t.used !== this.stamp) this.cancel(t);
    }
    this.pump(now);

    if (this.tiles.size > MAX_CACHE) {
      const old = [...this.tiles.values()].filter((t) => t.used !== this.stamp).sort((a, b) => a.used - b.used);
      for (const t of old.slice(0, this.tiles.size - MAX_CACHE)) this.drop(t);
    }
  }

  /** @returns true kalau area potongan ini sudah tertutup gambar sepenuhnya */
  private visit(z: number, x: number, y: number, cam: THREE.PerspectiveCamera): boolean {
    const t = this.tile(z, x, y);
    const a = Math.acos(clamp((t.center.dot(this.camDir) / this.R), -1, 1));
    if (a - t.angle > this.horizon) return true;
    if (!this.frustum.intersectsSphere(new THREE.Sphere(t.center, t.radius))) return true;

    t.used = this.stamp;
    t.prio = a;
    this.wanted.push(t);

    this.view.copy(cam.position).sub(t.center);
    const dist = Math.max(this.view.length() - t.radius * 0.5, cam.position.length() - this.R);
    // dilihat miring (dekat tepi bumi) → tidak perlu setajam yang di tengah
    const tilt = Math.sqrt(clamp(this.view.normalize().dot(t.center) / this.R, 0.12, 1));
    const size = (t.edge / dist) * this.pxPerUnit * tilt;

    if (size > TEXEL && z < this.maxZ) {
      let covered = true;
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) covered = this.visit(z + 1, x * 2 + i, y * 2 + j, cam) && covered;
      if (covered) return true;
    }
    t.show = t.state === 'ready';
    return t.show && t.fade >= 1;
  }

  private tile(z: number, x: number, y: number): Tile {
    const key = `${z}/${x}/${y}`;
    let t = this.tiles.get(key);
    if (t) return t;
    const at = (la: number, lo: number) => {
      const c = this.g.getCoords(la, lo, 0);
      return new THREE.Vector3(c.x, c.y, c.z);
    };
    const center = at(latOf(y + 0.5, z), lngOf(x + 0.5, z));
    let radius = 0;
    for (const [i, j] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0], [0.5, 1]] as const)
      radius = Math.max(radius, center.distanceTo(at(latOf(y + j, z), lngOf(x + i, z))));
    t = {
      key, z, x, y, center, radius,
      angle: 2 * Math.asin(clamp(radius / (2 * this.R), 0, 1)),
      edge: (2 * Math.PI * this.R * Math.cos(latOf(y + 0.5, z) * D2R)) / 2 ** z,
      state: 'idle', img: null, mesh: null, mat: null, tex: null,
      fade: 0, show: false, used: 0, prio: 0, retryAt: 0, tries: 0,
    };
    this.tiles.set(key, t);
    return t;
  }

  private pump(now = performance.now()) {
    for (const t of this.wanted) {
      if (this.loading >= PARALLEL) return;
      if (t.state === 'idle' || (t.state === 'failed' && t.tries < 4 && now > t.retryAt)) this.load(t);
    }
  }

  private load(t: Tile) {
    t.state = 'loading';
    this.loading++;
    const img = new Image();
    t.img = img;
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    const done = (ok: boolean) => {
      if (t.img !== img || t.state !== 'loading') return;
      this.loading--;
      if (ok) t.state = 'decoded';
      else {
        t.state = 'failed';
        t.img = null;
        t.tries++;
        t.retryAt = performance.now() + 1500 * t.tries;
        setTimeout(() => (this.dirty = true), 1500 * t.tries + 50);
      }
      this.pump();
    };
    img.onload = () => {
      // gambar dibuka dulu di luar thread utama kalau bisa
      if (img.decode) img.decode().then(() => done(true), () => done(img.naturalWidth > 0));
      else done(true);
    };
    img.onerror = () => done(false);
    img.src = TILE(t.z, t.x, t.y);
  }

  private cancel(t: Tile) {
    const img = t.img;
    t.img = null;
    t.state = 'idle';
    this.loading--;
    if (img) {
      img.onload = img.onerror = null;
      img.src = '';
    }
  }

  private upload(t: Tile) {
    const tex = new THREE.Texture(t.img!);
    tex.anisotropy = Math.min(4, (this.g.renderer() as THREE.WebGLRenderer).capabilities.getMaxAnisotropy());
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.needsUpdate = true;

    // Lengkung bumi: potongan besar butuh lebih banyak ruas supaya tidak tenggelam di bawah globe
    const seg = clamp(Math.ceil(360 / 2 ** t.z / 2.2), 4, 24);
    const pos: number[] = [];
    const nor: number[] = [];
    const uv: number[] = [];
    const wuv: number[] = [];
    const idx: number[] = [];
    for (let j = 0; j <= seg; j++) {
      const la = latOf(t.y + j / seg, t.z);
      for (let i = 0; i <= seg; i++) {
        const lo = lngOf(t.x + i / seg, t.z);
        const c = this.g.getCoords(la, lo, TILE_ALT);
        const len = Math.hypot(c.x, c.y, c.z) || 1;
        pos.push(c.x, c.y, c.z);
        nor.push(c.x / len, c.y / len, c.z / len);
        uv.push(i / seg, 1 - j / seg);
        wuv.push((lo + 180) / 360, (la + 90) / 180);
        if (i < seg && j < seg) {
          const a = j * (seg + 1) + i;
          const d = a + seg + 1;
          idx.push(a, d, a + 1, a + 1, d, d + 1);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('worldUv', new THREE.Float32BufferAttribute(wuv, 2));
    geo.setIndex(idx);

    t.mat = new THREE.ShaderMaterial({
      uniforms: {
        satTexture: { value: tex },
        nightTexture: this.shared.nightTexture!,
        sunPosition: this.shared.sunPosition!,
        globeRotation: this.shared.globeRotation!,
        lookMode: this.shared.lookMode!,
        closeUp: this.closeUp,
        opacity: { value: 0 },
      },
      vertexShader,
      fragmentShader,
      transparent: true,
      depthWrite: false,
      depthTest: false, // sisi belakang bumi sudah dibuang (FrontSide), jadi tidak perlu bertarung kedalaman dengan globe
    });
    t.tex = tex;
    t.mesh = new THREE.Mesh(geo, t.mat);
    t.mesh.renderOrder = -10 + t.z * 0.1; // tajam di atas kasar, semuanya di bawah rute & efek lain
    t.mesh.visible = false;
    t.mesh.raycast = () => {};
    this.g.scene().add(t.mesh);
    t.state = 'ready';
    this.dirty = true;
  }

  private drop(t: Tile) {
    if (t.state === 'loading') this.cancel(t);
    if (t.mesh) {
      this.g.scene().remove(t.mesh);
      t.mesh.geometry.dispose();
      t.mat!.dispose();
      t.tex!.dispose();
    }
    this.tiles.delete(t.key);
  }
}
