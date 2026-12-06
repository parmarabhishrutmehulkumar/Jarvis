import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { AssistantState, OrbGeometryMode } from '../types/assistant';
import {
  resolveEffectiveShape,
  STATE_PROFILES,
} from '../state/assistantMachine';

export interface OrbLiveRefs {
  state: AssistantState;
  geometryMode: OrbGeometryMode;
  lightweightMode: boolean;
  audioInputLevel: number;
  audioOutputLevel: number;
  reducedMotion: boolean;
}

const _targetColor = new THREE.Color();
const _targetMorph = new THREE.Vector4();

function detectSoftwareWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
}

function buildParticleGeometry(count: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();

  const spherePos = new Float32Array(count * 3);
  const latticePos = new Float32Array(count * 3);
  const torusPos = new Float32Array(count * 3);
  const geodesicPos = new Float32Array(count * 3);
  const seeds = new Float32Array(count);
  const sizes = new Float32Array(count);
  const shades = new Float32Array(count);

  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  // Icosahedron vertices for geodesic projection
  const phi = (1 + Math.sqrt(5)) / 2;
  const icoVerts = [
    [-1, phi, 0],
    [1, phi, 0],
    [-1, -phi, 0],
    [1, -phi, 0],
    [0, -1, phi],
    [0, 1, phi],
    [0, -1, -phi],
    [0, 1, -phi],
    [phi, 0, -1],
    [phi, 0, 1],
    [-phi, 0, -1],
    [-phi, 0, 1],
  ].map(([x, y, z]) => {
    const len = Math.hypot(x, y, z);
    return [x / len, y / len, z / len] as const;
  });

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const t = (i + 0.5) / count;
    const seed = ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
    const seed2 = ((Math.sin(i * 78.233 + 1.7) * 29431.123) % 1 + 1) % 1;

    seeds[i] = seed;
    sizes[i] = 0.65 + seed2 * 1.15;
    shades[i] = 0.62 + seed * 0.38;

    // 1. Harmonic Sphere (multi-shell Fibonacci distribution)
    const y = 1 - 2 * t;
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;
    const shell = seed > 0.84 ? 1.18 + seed2 * 0.14 : 0.94 + seed * 0.14;
    spherePos[i3] = Math.cos(theta) * radiusAtY * shell;
    spherePos[i3 + 1] = y * shell;
    spherePos[i3 + 2] = Math.sin(theta) * radiusAtY * shell;

    // 2. Orbital Lattice (quantized latitude bands + vertical filaments)
    const bandCount = 16;
    const bandIndex = i % bandCount;
    const bandLat = ((bandIndex + 0.5) / bandCount - 0.5) * Math.PI * 0.92;
    const bandLon = (Math.floor(i / bandCount) / (count / bandCount)) * Math.PI * 2;
    const bandR = 1.08 + (seed - 0.5) * 0.08;
    latticePos[i3] = Math.cos(bandLat) * Math.cos(bandLon) * bandR;
    latticePos[i3 + 1] = Math.sin(bandLat) * bandR;
    latticePos[i3 + 2] = Math.cos(bandLat) * Math.sin(bandLon) * bandR;

    // 3. Toroidal Vortex (twisted double-loop harmonic torus)
    const u = t * Math.PI * 2 * 13;
    const v = t * Math.PI * 2;
    const majorR = 1.04;
    const minorR = 0.36 + 0.1 * Math.sin(v * 3);
    const tubeAngle = u + v * 2;
    torusPos[i3] = (majorR + minorR * Math.cos(tubeAngle)) * Math.cos(v);
    torusPos[i3 + 1] = minorR * Math.sin(tubeAngle) * 1.18;
    torusPos[i3 + 2] = (majorR + minorR * Math.cos(tubeAngle)) * Math.sin(v);

    // 4. Geodesic Polyhedral Shell (snapped angular planes around icosahedral axes)
    const sx = spherePos[i3] / shell;
    const sy = spherePos[i3 + 1] / shell;
    const sz = spherePos[i3 + 2] / shell;
    let bestDot = -1;
    let bestV = icoVerts[0];
    for (let k = 0; k < icoVerts.length; k++) {
      const d = sx * icoVerts[k][0] + sy * icoVerts[k][1] + sz * icoVerts[k][2];
      if (d > bestDot) {
        bestDot = d;
        bestV = icoVerts[k];
      }
    }
    const facetScale = 1.12 / Math.max(0.55, bestDot);
    const edgePull = seed2 > 0.72 ? 1.05 : 0.96;
    geodesicPos[i3] = THREE.MathUtils.lerp(sx * facetScale, bestV[0] * 1.15, 0.14) * edgePull;
    geodesicPos[i3 + 1] = THREE.MathUtils.lerp(sy * facetScale, bestV[1] * 1.15, 0.14) * edgePull;
    geodesicPos[i3 + 2] = THREE.MathUtils.lerp(sz * facetScale, bestV[2] * 1.15, 0.14) * edgePull;
  }

  geometry.setAttribute('position', new THREE.BufferAttribute(spherePos, 3));
  geometry.setAttribute('aLatticePos', new THREE.BufferAttribute(latticePos, 3));
  geometry.setAttribute('aTorusPos', new THREE.BufferAttribute(torusPos, 3));
  geometry.setAttribute('aGeodesicPos', new THREE.BufferAttribute(geodesicPos, 3));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute('aShade', new THREE.BufferAttribute(shades, 1));
  geometry.computeBoundingSphere();
  return geometry;
}

const VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uPointBaseSize;
  uniform float uTurbulence;
  uniform float uPulseAmp;
  uniform float uPulseFreq;
  uniform float uDispersion;
  uniform float uAudioLevel;
  uniform vec4 uMorphWeights;

  attribute vec3 aLatticePos;
  attribute vec3 aTorusPos;
  attribute vec3 aGeodesicPos;
  attribute float aSeed;
  attribute float aSize;
  attribute float aShade;

  varying float vShade;
  varying float vEnergy;

  void main() {
    vec3 morphed =
      position * uMorphWeights.x +
      aLatticePos * uMorphWeights.y +
      aTorusPos * uMorphWeights.z +
      aGeodesicPos * uMorphWeights.w;

    float len = max(length(morphed), 0.001);
    vec3 dir = morphed / len;

    // Multi-frequency procedural wave & curl-like displacement
    float phase = aSeed * 6.2831853;
    float waveA = sin(morphed.y * 3.4 + uTime * uPulseFreq + phase);
    float waveB = cos(morphed.x * 3.1 - uTime * (uPulseFreq * 0.82) + phase * 1.3);
    float waveC = sin(morphed.z * 2.9 + uTime * 1.7 + phase * 0.7);

    vec3 swirl = vec3(
      sin(morphed.y * 2.6 + uTime * 1.4 + phase),
      cos(morphed.z * 2.6 - uTime * 1.2 + phase),
      sin(morphed.x * 2.6 + uTime * 1.5 - phase)
    );

    float radialBreath = (waveA * 0.5 + waveB * 0.5) * (uPulseAmp + uAudioLevel * 0.24);
    float scatter = uDispersion * (0.6 + aSeed * 0.9);

    vec3 displaced = morphed + dir * (radialBreath + scatter) + swirl * (uTurbulence * 0.16);

    vec4 mvPosition = modelViewMatrix * vec4(displaced, 1.0);
    gl_Position = projectionMatrix * mvPosition;

    float distAtten = 280.0 / max(1.2, -mvPosition.z);
    float audioBoost = 1.0 + uAudioLevel * 0.55;
    gl_PointSize = clamp(uPointBaseSize * aSize * audioBoost * (distAtten / 60.0) * uPixelRatio, 1.2, 22.0);

    vShade = aShade;
    vEnergy = clamp(0.45 + 0.55 * (0.5 + 0.5 * waveC) + uAudioLevel * 0.45, 0.0, 1.25);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uTintColor;
  uniform float uLuminance;

  varying float vShade;
  varying float vEnergy;

  void main() {
    vec2 centered = gl_PointCoord - vec2(0.5);
    float dist = length(centered);
    if (dist > 0.5) discard;

    // Crisp bright center with smooth silver corona
    float core = smoothstep(0.28, 0.0, dist);
    float halo = smoothstep(0.5, 0.06, dist);
    float alpha = (core * 0.65 + halo * 0.48) * uLuminance * (0.65 + 0.35 * vShade);

    vec3 silverBase = vec3(0.76, 0.81, 0.88);
    vec3 pureWhite = vec3(1.0, 1.0, 1.0);
    vec3 color = mix(silverBase, pureWhite, clamp(core * 0.85 + vEnergy * 0.35, 0.0, 1.0));
    color = mix(color, uTintColor, 0.38);

    gl_FragColor = vec4(color, clamp(alpha, 0.0, 1.0));
  }
`;

export class OrbEngine {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private rootGroup: THREE.Group;
  private structureGroup: THREE.Group;
  private innerCage: THREE.LineSegments;
  private rings: THREE.Mesh[] = [];
  private tickRing: THREE.LineSegments | null = null;
  private ambientDust: THREE.Points | null = null;
  private orbPoints: THREE.Points;
  private orbMaterial: THREE.ShaderMaterial;
  private envTexture: THREE.Texture | null = null;

  private isSoftwareGl: boolean;
  private lightweight: boolean;
  private liveRefs: OrbLiveRefs;
  private frameId = 0;
  private lastTime = performance.now();
  private elapsed = 0;
  private disposed = false;

  private pointerTargetX = 0;
  private pointerTargetY = 0;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private isDragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private currentMorph = new THREE.Vector4(1, 0, 0, 0);
  private currentColor = new THREE.Color(0xdbe4f0);
  private currentTurbulence = 0.18;
  private currentPulseAmp = 0.035;
  private currentPulseFreq = 1.1;
  private currentDispersion = 0;
  private currentLuminance = 0.86;
  private currentRotSpeed = 0.14;
  private currentRingSpeed = 0.18;
  private currentRingScale = 1.0;

  private handleContextLost: (e: Event) => void;
  private handleContextRestored: () => void;

  constructor(
    container: HTMLElement,
    initialRefs: OrbLiveRefs,
    onContextLost?: () => void,
    onContextRestored?: () => void,
    transparent = false,
  ) {
    this.container = container;
    this.liveRefs = initialRefs;
    this.isSoftwareGl = detectSoftwareWebGL();
    this.lightweight = initialRefs.lightweightMode;

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);

    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isSoftwareGl && !this.lightweight,
      powerPreference: transparent ? 'low-power' : 'high-performance',
      alpha: transparent,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    const pixelRatio = this.getTargetPixelRatio();
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height);
    this.renderer.setClearColor(0x000000, transparent ? 0 : 1);

    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    if (!transparent) this.scene.background = new THREE.Color(0x000000);
    this.scene.fog = new THREE.FogExp2(0x000000, 0.042);

    this.camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 100);
    if (transparent) {
      // Keep the native rings inside the square frame at peak audio expansion.
      this.camera.zoom = 0.90;
      this.camera.updateProjectionMatrix();
    }
    this.camera.position.set(0, 0, 5.4);

    // Procedural studio environment for silver gimbal reflections
    const pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.envTexture = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.envTexture;
    pmremGenerator.dispose();

    // Balanced three-point lighting rig
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.8);
    keyLight.position.set(3.5, 4.2, 4.0);
    this.scene.add(keyLight);

    const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x0f172a, 0.65);
    this.scene.add(hemiLight);

    const rimLight = new THREE.DirectionalLight(0xe2e8f0, 1.4);
    rimLight.position.set(-4.0, -2.5, -3.5);
    this.scene.add(rimLight);

    this.rootGroup = new THREE.Group();
    this.scene.add(this.rootGroup);

    // Primary morphing particle cloud
    const particleCount = this.lightweight ? 2400 : 12000;
    const particleGeo = buildParticleGeometry(particleCount);
    this.orbMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uPixelRatio: { value: pixelRatio },
        uPointBaseSize: { value: this.lightweight ? 3.8 : 2.8 },
        uTurbulence: { value: this.currentTurbulence },
        uPulseAmp: { value: this.currentPulseAmp },
        uPulseFreq: { value: this.currentPulseFreq },
        uDispersion: { value: this.currentDispersion },
        uAudioLevel: { value: 0 },
        uMorphWeights: { value: this.currentMorph.clone() },
        uTintColor: { value: this.currentColor.clone() },
        uLuminance: { value: this.currentLuminance },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.orbPoints = new THREE.Points(particleGeo, this.orbMaterial);
    this.rootGroup.add(this.orbPoints);

    // Rotating architectural structures (composite 3-6 part group)
    this.structureGroup = new THREE.Group();
    this.rootGroup.add(this.structureGroup);

    // 1. Inner geodesic wireframe core
    const icoBase = new THREE.IcosahedronGeometry(1.08, 1);
    const icoEdges = new THREE.EdgesGeometry(icoBase);
    icoBase.dispose();
    const cageMat = new THREE.LineBasicMaterial({
      color: 0xb8c4d4,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    });
    this.innerCage = new THREE.LineSegments(icoEdges, cageMat);
    this.structureGroup.add(this.innerCage);

    // 2. Three concentric brushed-silver / platinum gimbal rings
    const ringConfigs = [
      { radius: 1.54, tube: 0.008, arc: Math.PI * 1.45, tiltX: 0.48, tiltY: 0.2, roughness: 0.18, color: 0xe2e8f0 },
      { radius: 1.74, tube: 0.0065, arc: Math.PI * 1.25, tiltX: -0.65, tiltY: 0.55, roughness: 0.34, color: 0x94a3b8 },
      { radius: 1.94, tube: 0.0055, arc: Math.PI * 0.95, tiltX: 1.12, tiltY: -0.35, roughness: 0.24, color: 0xf8fafc },
    ];

    const ringCount = this.lightweight ? 2 : 3;
    for (let i = 0; i < ringCount; i++) {
      const cfg = ringConfigs[i];
      const ringGeo = new THREE.TorusGeometry(
        cfg.radius,
        cfg.tube,
        10,
        this.lightweight ? 64 : 112,
        cfg.arc,
      );
      const ringMat = new THREE.MeshStandardMaterial({
        color: cfg.color,
        metalness: 0.92,
        roughness: cfg.roughness,
        transparent: true,
        opacity: 0.58,
      });
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.rotation.set(cfg.tiltX, cfg.tiltY, i * 0.7);
      this.rings.push(ringMesh);
      this.structureGroup.add(ringMesh);
    }

    // 3. Precision calibration tick ring & subtle outer dust field (full fidelity mode)
    if (!this.lightweight) {
      this.buildHighFidelityAccents();
    }

    if (!this.isSoftwareGl) {
      this.renderer.compile(this.scene, this.camera);
    }

    this.handleResize = this.handleResize.bind(this);
    this.handlePointerMove = this.handlePointerMove.bind(this);
    this.handlePointerDown = this.handlePointerDown.bind(this);
    this.handlePointerUp = this.handlePointerUp.bind(this);
    this.handleContextLost = (e: Event) => {
      e.preventDefault();
      onContextLost?.();
    };
    this.handleContextRestored = () => {
      onContextRestored?.();
    };

    window.addEventListener('resize', this.handleResize);
    this.renderer.domElement.addEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.addEventListener('webglcontextlost', this.handleContextLost);
    this.renderer.domElement.addEventListener('webglcontextrestored', this.handleContextRestored);

    this.tick();
  }

  private getTargetPixelRatio(): number {
    if (this.isSoftwareGl || this.lightweight) return 1;
    return Math.min(window.devicePixelRatio || 1, 2);
  }

  private buildHighFidelityAccents(): void {
    // Equatorial calibration tick marks
    const tickSegments = 72;
    const tickPositions = new Float32Array(tickSegments * 2 * 3);
    const outerR = 2.18;
    for (let i = 0; i < tickSegments; i++) {
      const a = (i / tickSegments) * Math.PI * 2;
      const innerR = i % 6 === 0 ? 2.04 : 2.11;
      const idx = i * 6;
      tickPositions[idx] = Math.cos(a) * innerR;
      tickPositions[idx + 1] = 0;
      tickPositions[idx + 2] = Math.sin(a) * innerR;
      tickPositions[idx + 3] = Math.cos(a) * outerR;
      tickPositions[idx + 4] = 0;
      tickPositions[idx + 5] = Math.sin(a) * outerR;
    }
    const tickGeo = new THREE.BufferGeometry();
    tickGeo.setAttribute('position', new THREE.BufferAttribute(tickPositions, 3));
    const tickMat = new THREE.LineBasicMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.28,
    });
    this.tickRing = new THREE.LineSegments(tickGeo, tickMat);
    this.tickRing.rotation.x = 0.34;
    this.structureGroup.add(this.tickRing);

    // Sparse ambient outer silver micro-dust
    const dustCount = 420;
    const dustPos = new Float32Array(dustCount * 3);
    for (let i = 0; i < dustCount; i++) {
      const r = 2.3 + Math.random() * 2.4;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      dustPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      dustPos[i * 3 + 1] = r * Math.cos(phi);
      dustPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const dustGeo = new THREE.BufferGeometry();
    dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
    const dustMat = new THREE.PointsMaterial({
      color: 0xcbd5e1,
      size: 0.018,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
    });
    this.ambientDust = new THREE.Points(dustGeo, dustMat);
    this.scene.add(this.ambientDust);
  }

  public updateRefs(next: Partial<OrbLiveRefs>): void {
    Object.assign(this.liveRefs, next);
  }

  public isUsingSoftwareWebGL(): boolean {
    return this.isSoftwareGl;
  }

  private handleResize(): void {
    if (this.disposed) return;
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    const pr = this.getTargetPixelRatio();
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(width, height);
    this.orbMaterial.uniforms.uPixelRatio.value = pr;
  }

  private handlePointerDown(e: PointerEvent): void {
    this.isDragging = true;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
  }

  private handlePointerUp(): void {
    this.isDragging = false;
  }

  private handlePointerMove(e: PointerEvent): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
    this.pointerTargetX = nx * 0.24;
    this.pointerTargetY = ny * 0.18;

    if (this.isDragging) {
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.dragOffsetY += dx * 0.0055;
      this.dragOffsetX += dy * 0.0055;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
    }
  }

  private afterDraw(cb: () => void): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) {
      this.frameId = window.setTimeout(cb, 80);
      return;
    }
    gl.flush();
    const poll = () => {
      if (this.disposed) {
        gl.deleteSync(sync);
        return;
      }
      const status = gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (status === gl.UNSIGNALED) {
        this.frameId = window.setTimeout(poll, 5);
      } else {
        gl.deleteSync(sync);
        this.frameId = window.setTimeout(cb, 80);
      }
    };
    this.frameId = window.setTimeout(poll, 5);
  }

  private tick = (): void => {
    if (this.disposed) return;

    const now = performance.now();
    const rawDt = Math.min(0.1, (now - this.lastTime) / 1000);
    this.lastTime = now;
    const motionScale = this.liveRefs.reducedMotion ? 0.25 : 1.0;
    const dt = rawDt * motionScale;
    this.elapsed += dt;

    const profile = STATE_PROFILES[this.liveRefs.state];
    const shape = resolveEffectiveShape(
      this.liveRefs.state,
      this.liveRefs.geometryMode,
    );

    _targetMorph.set(
      shape === 'sphere' ? 1 : 0,
      shape === 'lattice' ? 1 : 0,
      shape === 'torus' ? 1 : 0,
      shape === 'geodesic' ? 1 : 0,
    );

    const dampLambda = 4.2;
    this.currentMorph.x = THREE.MathUtils.damp(this.currentMorph.x, _targetMorph.x, dampLambda, rawDt);
    this.currentMorph.y = THREE.MathUtils.damp(this.currentMorph.y, _targetMorph.y, dampLambda, rawDt);
    this.currentMorph.z = THREE.MathUtils.damp(this.currentMorph.z, _targetMorph.z, dampLambda, rawDt);
    this.currentMorph.w = THREE.MathUtils.damp(this.currentMorph.w, _targetMorph.w, dampLambda, rawDt);

    _targetColor.setHex(profile.accentTintHex);
    this.currentColor.lerp(_targetColor, 1 - Math.exp(-5 * rawDt));

    this.currentTurbulence = THREE.MathUtils.damp(this.currentTurbulence, profile.turbulence, 5, rawDt);
    this.currentPulseAmp = THREE.MathUtils.damp(this.currentPulseAmp, profile.pulseAmplitude, 5, rawDt);
    this.currentPulseFreq = THREE.MathUtils.damp(this.currentPulseFreq, profile.pulseFrequency, 5, rawDt);
    this.currentDispersion = THREE.MathUtils.damp(this.currentDispersion, profile.dispersion, 5, rawDt);
    this.currentLuminance = THREE.MathUtils.damp(this.currentLuminance, profile.luminance, 5, rawDt);
    this.currentRotSpeed = THREE.MathUtils.damp(this.currentRotSpeed, profile.rotationSpeed, 4, rawDt);
    this.currentRingSpeed = THREE.MathUtils.damp(this.currentRingSpeed, profile.ringSpeed, 4, rawDt);
    this.currentRingScale = THREE.MathUtils.damp(this.currentRingScale, profile.ringScale, 4.5, rawDt);

    const combinedAudio = Math.max(
      this.liveRefs.audioInputLevel,
      this.liveRefs.audioOutputLevel,
    );

    // Update GPU shader uniforms
    const u = this.orbMaterial.uniforms;
    u.uTime.value = this.elapsed;
    u.uMorphWeights.value.copy(this.currentMorph);
    u.uTurbulence.value = this.currentTurbulence;
    u.uPulseAmp.value = this.currentPulseAmp;
    u.uPulseFreq.value = this.currentPulseFreq;
    u.uDispersion.value = this.currentDispersion;
    u.uAudioLevel.value = THREE.MathUtils.damp(
      u.uAudioLevel.value as number,
      combinedAudio,
      10,
      rawDt,
    );
    (u.uTintColor.value as THREE.Color).copy(this.currentColor);
    u.uLuminance.value = this.currentLuminance;

    // Procedural rotations of particle cloud and architectural rings
    this.orbPoints.rotation.y += dt * this.currentRotSpeed;
    this.orbPoints.rotation.x = Math.sin(this.elapsed * 0.28) * 0.14;

    this.innerCage.rotation.y -= dt * (this.currentRotSpeed * 0.85);
    this.innerCage.rotation.z += dt * (this.currentRotSpeed * 0.4);

    const scalePulse = this.currentRingScale + combinedAudio * 0.08;
    this.structureGroup.scale.setScalar(scalePulse);

    for (let i = 0; i < this.rings.length; i++) {
      const ring = this.rings[i];
      const dir = i % 2 === 0 ? 1 : -1;
      ring.rotation.z += dt * this.currentRingSpeed * dir * (0.65 + i * 0.25);
      ring.rotation.y += dt * this.currentRingSpeed * 0.28 * -dir;
    }

    if (this.tickRing) {
      this.tickRing.rotation.y -= dt * this.currentRingSpeed * 0.22;
    }

    if (this.ambientDust) {
      this.ambientDust.rotation.y += dt * 0.03;
    }

    // Subtle interactive pointer parallax + drag offset
    if (!this.isDragging) {
      this.dragOffsetX = THREE.MathUtils.damp(this.dragOffsetX, 0, 2.2, rawDt);
      this.dragOffsetY = THREE.MathUtils.damp(this.dragOffsetY, 0, 2.2, rawDt);
    }
    this.rootGroup.rotation.y = THREE.MathUtils.damp(
      this.rootGroup.rotation.y,
      this.pointerTargetX + this.dragOffsetY,
      5,
      rawDt,
    );
    this.rootGroup.rotation.x = THREE.MathUtils.damp(
      this.rootGroup.rotation.x,
      this.pointerTargetY + this.dragOffsetX,
      5,
      rawDt,
    );

    this.renderer.render(this.scene, this.camera);

    if (this.isSoftwareGl) {
      this.afterDraw(this.tick);
    } else {
      this.frameId = requestAnimationFrame(this.tick);
    }
  };

  public dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frameId);
    window.clearTimeout(this.frameId);

    window.removeEventListener('resize', this.handleResize);
    this.renderer.domElement.removeEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.removeEventListener('webglcontextlost', this.handleContextLost);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.handleContextRestored);

    this.orbPoints.geometry.dispose();
    this.orbMaterial.dispose();
    this.innerCage.geometry.dispose();
    (this.innerCage.material as THREE.Material).dispose();

    for (const ring of this.rings) {
      ring.geometry.dispose();
      (ring.material as THREE.Material).dispose();
    }

    if (this.tickRing) {
      this.tickRing.geometry.dispose();
      (this.tickRing.material as THREE.Material).dispose();
    }

    if (this.ambientDust) {
      this.ambientDust.geometry.dispose();
      (this.ambientDust.material as THREE.Material).dispose();
    }

    this.envTexture?.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
