import * as THREE from 'three';

/**
 * BrainOS intelligence core for the public landing page — the only WebGL scene on the site.
 * A visual metaphor of one connected system: a translucent core, the FAST (pink) and DEEP (sky) accents,
 * deterministic nodes that assemble once, and four engine anchors (market data, strategy, risk, execution)
 * that line up with the HTML buttons around the canvas. It shows no live telemetry and makes no API calls.
 *
 * Contract: renders only while visible and the tab is active; a reduced-motion request renders single frames;
 * every GPU resource is disposed on unmount; any WebGL failure calls `onFail` so the static fallback stays.
 */
export interface CorePalette { fast: string; deep: string; accent: string; line: string; surface: string; dark: boolean }
export interface CoreOptions {
  canvas: HTMLCanvasElement;
  palette: CorePalette;
  reduced: boolean;
  compact: boolean;
  getActive: () => number;
  onReady: () => void;
  onFail: () => void;
}
export interface CoreHandle { dispose(): void; refresh(): void }

const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);

/** Deterministic pseudo-random sequence so every visitor sees the same topology. */
function lcg(seed: number) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }

function fibonacciSphere(n: number, radius: number): Float32Array {
  const out = new Float32Array(n * 3); const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2; const r = Math.sqrt(1 - y * y); const th = golden * i;
    out.set([Math.cos(th) * r * radius, y * radius, Math.sin(th) * r * radius], i * 3);
  }
  return out;
}

function nearestPairs(points: Float32Array, n: number, k: number): Array<[number, number]> {
  const seen = new Set<string>(); const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const d: Array<[number, number]> = [];
    for (let j = 0; j < n; j++) if (j !== i) {
      const dx = points[i * 3] - points[j * 3], dy = points[i * 3 + 1] - points[j * 3 + 1], dz = points[i * 3 + 2] - points[j * 3 + 2];
      d.push([dx * dx + dy * dy + dz * dz, j]);
    }
    d.sort((a, b) => a[0] - b[0]);
    for (const [, j] of d.slice(0, k)) { const key = i < j ? `${i}-${j}` : `${j}-${i}`; if (!seen.has(key)) { seen.add(key); out.push(i < j ? [i, j] : [j, i]); } }
  }
  return out;
}

const shellVertex = /* glsl */`
  uniform float uTime; uniform float uAmp;
  varying vec3 vNormal; varying vec3 vView; varying vec3 vPos;
  void main() {
    vec3 p = position;
    float n = sin(p.x * 3.1 + uTime * 0.7) * sin(p.y * 2.7 + uTime * 0.9) * sin(p.z * 3.3 + uTime * 0.6);
    p += normal * n * uAmp;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-mv.xyz);
    vPos = position;
    gl_Position = projectionMatrix * mv;
  }`;
const shellFragment = /* glsl */`
  uniform vec3 uFast; uniform vec3 uDeep; uniform vec3 uSurface; uniform float uBase; uniform float uRim;
  varying vec3 vNormal; varying vec3 vView; varying vec3 vPos;
  void main() {
    float fres = pow(1.0 - max(dot(normalize(vNormal), normalize(vView)), 0.0), 2.0);
    float g = smoothstep(-1.0, 1.0, vPos.y * 0.8 + vPos.x * 0.4);
    vec3 col = mix(uFast, uDeep, g);
    col = mix(uSurface, col, 0.45 + 0.55 * fres);
    gl_FragColor = vec4(col, uBase + uRim * fres);
    #include <colorspace_fragment>
  }`;
const nodeVertex = /* glsl */`
  attribute vec3 aColor; uniform float uSize; uniform float uPixelRatio; varying vec3 vColor;
  void main() { vColor = aColor; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = uSize * uPixelRatio * (4.0 / -mv.z); gl_Position = projectionMatrix * mv; }`;
const nodeFragment = /* glsl */`
  uniform float uOpacity; varying vec3 vColor;
  void main() { vec2 c = gl_PointCoord - 0.5; float d = length(c); if (d > 0.5) discard;
    gl_FragColor = vec4(vColor, smoothstep(0.5, 0.34, d) * uOpacity);
    #include <colorspace_fragment>
  }`;

/** Engine anchors in screen-plane order: top, right, bottom, left (matches the buttons around the canvas). */
const ANCHORS: Array<[number, number]> = [[0, 1.62], [1.62, 0], [0, -1.62], [-1.62, 0]];

export function mountBrainCore(o: CoreOptions): CoreHandle {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas: o.canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  } catch {
    o.onFail();
    return { dispose() { /* nothing was created */ }, refresh() { /* inert */ } };
  }
  const pixelRatio = Math.min(window.devicePixelRatio || 1, o.compact ? 1.5 : 2);
  renderer.setPixelRatio(pixelRatio);
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const color = (hex: string) => new THREE.Color(hex);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 50);
  camera.position.set(0, 0, 8.2);
  const spin = new THREE.Group();
  spin.rotation.x = 0.2;
  scene.add(spin);
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(x: T) => { disposables.push(x); return x; };

  const uniforms = {
    uTime: { value: 0 }, uAmp: { value: 0.04 },
    uFast: { value: color(o.palette.fast) }, uDeep: { value: color(o.palette.deep) }, uSurface: { value: color(o.palette.surface) },
    uBase: { value: o.palette.dark ? 0.2 : 0.1 }, uRim: { value: o.palette.dark ? 0.72 : 0.6 },
  };
  spin.add(new THREE.Mesh(track(new THREE.IcosahedronGeometry(1, o.compact ? 20 : 36)),
    track(new THREE.ShaderMaterial({ uniforms, vertexShader: shellVertex, fragmentShader: shellFragment, transparent: true, depthWrite: false }))));
  const nucleusUniforms = { ...uniforms, uAmp: { value: 0.015 }, uBase: { value: 0.55 }, uRim: { value: 0.4 } };
  spin.add(new THREE.Mesh(track(new THREE.IcosahedronGeometry(0.4, 10)),
    track(new THREE.ShaderMaterial({ uniforms: nucleusUniforms, vertexShader: shellVertex, fragmentShader: shellFragment, transparent: true, depthWrite: false }))));

  const arc = (radius: number, tube: number, sweep: number, hex: string, opacity: number) => {
    const m = new THREE.Mesh(track(new THREE.TorusGeometry(radius, tube, 8, 200, sweep)), track(new THREE.MeshBasicMaterial({ color: color(hex), transparent: true, opacity })));
    spin.add(m); return m;
  };
  arc(1.34, 0.008, Math.PI * 1.3, o.palette.line, 0.9).rotation.set(0.1, 0.25, -0.9);
  const ringDeep = arc(1.5, 0.005, Math.PI * 2, o.palette.deep, 0.85); ringDeep.rotation.set(1.2, 0.2, 0.3);
  const arcFast = arc(1.42, 0.007, Math.PI * 0.8, o.palette.fast, 0.95); arcFast.rotation.set(-0.6, 0.9, 1.4);

  // Deterministic nodes that assemble once from a scattered start into the core topology.
  const count = o.compact ? 24 : 40;
  const target = fibonacciSphere(count, 1.12);
  const start = new Float32Array(count * 3);
  const rand = lcg(20261216);
  for (let i = 0; i < count; i++) {
    const th = rand() * Math.PI * 2; const ph = Math.acos(2 * rand() - 1); const r = 2.3 + rand() * 1.2;
    start.set([Math.sin(ph) * Math.cos(th) * r, Math.cos(ph) * r, Math.sin(ph) * Math.sin(th) * r], i * 3);
  }
  const nodeColors = new Float32Array(count * 3);
  const fast = color(o.palette.fast); const deep = color(o.palette.deep);
  for (let i = 0; i < count; i++) { const c = i % 2 ? deep : fast; nodeColors.set([c.r, c.g, c.b], i * 3); }
  const nodeGeo = track(new THREE.BufferGeometry());
  const nodePos = new THREE.BufferAttribute(new Float32Array(start), 3);
  nodeGeo.setAttribute('position', nodePos);
  nodeGeo.setAttribute('aColor', new THREE.BufferAttribute(nodeColors, 3));
  spin.add(new THREE.Points(nodeGeo, track(new THREE.ShaderMaterial({
    uniforms: { uSize: { value: o.compact ? 7 : 8.5 }, uPixelRatio: { value: pixelRatio }, uOpacity: { value: 1 } },
    vertexShader: nodeVertex, fragmentShader: nodeFragment, transparent: true, depthWrite: false,
  }))));
  const pairs = nearestPairs(target, count, 2);
  const edgeGeo = track(new THREE.BufferGeometry());
  const edgePos = new THREE.BufferAttribute(new Float32Array(pairs.length * 6), 3);
  edgeGeo.setAttribute('position', edgePos);
  const edgeMat = track(new THREE.LineBasicMaterial({ color: color(o.palette.line), transparent: true, opacity: 0 }));
  spin.add(new THREE.LineSegments(edgeGeo, edgeMat));

  // Engine anchors stay still (outside the spinning group) so they line up with the HTML buttons.
  const anchorGeo = track(new THREE.SphereGeometry(0.075, 16, 12));
  const anchorIdle = track(new THREE.MeshBasicMaterial({ color: color(o.palette.line) }));
  const anchorActive = track(new THREE.MeshBasicMaterial({ color: color(o.palette.accent) }));
  const anchors = ANCHORS.map(([x, y]) => { const m = new THREE.Mesh(anchorGeo, anchorIdle); m.position.set(x, y, 0); scene.add(m); return m; });
  const pathGeo = track(new THREE.BufferGeometry());
  const pathPos = new THREE.BufferAttribute(new Float32Array(6), 3);
  pathGeo.setAttribute('position', pathPos);
  const pathMat = track(new THREE.LineBasicMaterial({ color: color(o.palette.accent), transparent: true, opacity: 0.9 }));
  scene.add(new THREE.Line(pathGeo, pathMat));

  let assembly = o.reduced ? 1 : 0; let lastAssembly = -1;
  const applyAssembly = () => {
    if (Math.abs(assembly - lastAssembly) < 1e-4) return;
    lastAssembly = assembly;
    const a = easeOut(assembly);
    const arr = nodePos.array as Float32Array;
    for (let i = 0; i < arr.length; i++) arr[i] = start[i] + (target[i] - start[i]) * a;
    nodePos.needsUpdate = true;
    const e = edgePos.array as Float32Array;
    pairs.forEach(([i, j], k) => { e.set(arr.subarray(i * 3, i * 3 + 3), k * 6); e.set(arr.subarray(j * 3, j * 3 + 3), k * 6 + 3); });
    edgePos.needsUpdate = true;
    edgeMat.opacity = 0.5 * smoothstep(0.4, 1, a);
  };
  const applyActive = () => {
    const active = Math.max(0, Math.min(ANCHORS.length - 1, o.getActive()));
    anchors.forEach((m, i) => { m.material = i === active ? anchorActive : anchorIdle; m.scale.setScalar(i === active ? 1.7 : 1); });
    const [x, y] = ANCHORS[active];
    (pathPos.array as Float32Array).set([0, 0, 0, x * 0.94, y * 0.94, 0]);
    pathPos.needsUpdate = true;
  };

  let elapsed = 0; let last = 0; let raf = 0; let visible = false; let failed = false; let readySent = false;
  const draw = () => {
    if (failed) return;
    applyAssembly(); applyActive();
    uniforms.uTime.value = elapsed;
    uniforms.uAmp.value = o.reduced ? 0 : 0.04;
    spin.rotation.y = elapsed * 0.07;
    ringDeep.rotation.z = 0.3 + elapsed * 0.05;
    arcFast.rotation.y = 0.9 - elapsed * 0.04;
    renderer.render(scene, camera);
    if (!readySent) { readySent = true; o.onReady(); }
  };
  const loop = (now: number) => {
    raf = 0;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
    last = now; elapsed += dt;
    if (assembly < 1) assembly = Math.min(1, assembly + dt / 1.8);
    draw();
    if (visible && !document.hidden && !o.reduced) raf = requestAnimationFrame(loop);
  };
  const wake = () => {
    if (o.reduced) { draw(); return; }
    if (!raf && visible && !document.hidden) { last = 0; raf = requestAnimationFrame(loop); }
  };
  const resize = () => {
    const parent = o.canvas.parentElement; if (!parent) return;
    const w = Math.max(1, parent.clientWidth); const h = Math.max(1, parent.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // Keep the whole core and its anchors in frame on narrow containers.
    camera.position.z = w / h < 1 ? 8.2 / Math.max(0.62, w / h) : 8.2;
    camera.updateProjectionMatrix();
    draw();
  };
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  if (o.canvas.parentElement) ro?.observe(o.canvas.parentElement);
  const io = new IntersectionObserver((entries) => { visible = entries.some((e) => e.isIntersecting); if (visible) wake(); }, { rootMargin: '80px 0px' });
  io.observe(o.canvas);
  const onVisibility = () => { if (!document.hidden) wake(); };
  document.addEventListener('visibilitychange', onVisibility);
  const onLost = (e: Event) => { e.preventDefault(); failed = true; if (raf) cancelAnimationFrame(raf); raf = 0; o.onFail(); };
  o.canvas.addEventListener('webglcontextlost', onLost);
  try { resize(); } catch { failed = true; o.onFail(); }

  return {
    refresh() { if (o.reduced || !raf) draw(); },
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0; failed = true;
      io.disconnect(); ro?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      o.canvas.removeEventListener('webglcontextlost', onLost);
      for (const d of disposables) d.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
