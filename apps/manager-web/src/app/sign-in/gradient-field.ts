/**
 * The sign-in background: a soft mesh gradient of deep navy, charcoal and warm off-white that drifts slowly and bends
 * towards the pointer. One full-screen WebGL shader, no library and nothing fetched (see the CSP in src/proxy.ts).
 * It stops while the tab is hidden and draws one still frame when the visitor asks for reduced motion.
 */
import { BACKDROP, CHARCOAL, NAVY } from './backdrop';

export interface GradientFieldOptions {
  reducedMotion: boolean;
  onFirstFrame?: () => void;
}

/** The gradient has no detail finer than a large blur, so it is drawn at a fraction of the screen's pixels. */
const RESOLUTION = 0.5;

const VERTEX = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

// Colour pools follow slow paths through a noise-warped space. The pointer pulls the nearest pool in and lights a soft
// navy glow under it.
const FRAGMENT = `
precision highp float;
varying vec2 v_uv;
uniform vec2 u_res;
uniform float u_time;
uniform vec2 u_pointer;
uniform float u_hover;
uniform vec3 u_base;
uniform vec3 u_navy;
uniform vec3 u_ink;

vec3 permute(vec3 x) { return mod(((x * 34.0) + 1.0) * x, 289.0); }

// 2D simplex noise (Ashima Arts, MIT).
float snoise(vec2 v) {
  const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod(i, 289.0);
  vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m;
  m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

float pool(vec2 p, vec2 c, float r) {
  vec2 d = p - c;
  return exp(-dot(d, d) / (r * r));
}

void main() {
  float aspect = u_res.x / u_res.y;
  vec2 scale = vec2(aspect, 1.0);
  // p: square units, so noise and the pointer glow stay round. uv: screen units, so the colour pools stretch with the
  // screen and a phone gets the same composition as a monitor.
  vec2 p = v_uv * scale;
  vec2 m = u_pointer * scale;
  float t = u_time;

  // Organic flow: warp the screen with two layers of slow noise.
  vec2 q = vec2(snoise(p * 0.8 + vec2(0.0, t * 0.9)), snoise(p * 0.8 + vec2(4.7, -t * 0.7)));
  vec2 w = v_uv + 0.18 * q;

  // Near the pointer the colours swirl around it.
  vec2 fromPointer = p - m;
  float near = exp(-dot(fromPointer, fromPointer) * 7.0) * u_hover;
  w += (vec2(-fromPointer.y, fromPointer.x) * 0.35 * near + fromPointer * 0.12 * near) / scale;

  // Laid out like the reference: navy across the top and down the left, charcoal pooled bottom-left where it meets
  // the navy, and the warm off-white opening up along the right edge.
  vec2 navyA = vec2(0.52 + 0.14 * sin(t * 1.3), 0.96 + 0.06 * cos(t * 1.1));
  vec2 navyB = vec2(0.10 + 0.07 * cos(t * 0.9), 0.56 + 0.10 * sin(t * 1.6));
  vec2 navyC = vec2(0.52 + 0.10 * sin(t * 1.1 + 1.7), 0.20 + 0.08 * cos(t * 0.8));
  vec2 inkA = vec2(0.20 + 0.08 * sin(t * 0.8), 0.04 + 0.06 * cos(t * 1.2));
  vec2 inkB = vec2(0.42 + 0.08 * cos(t * 1.05), -0.08 + 0.05 * sin(t * 1.4));
  vec2 baseA = vec2(1.02 + 0.04 * sin(t * 0.7), 0.5 + 0.18 * cos(t * 0.6));
  // The pointer gently draws the upper navy pool towards it.
  navyA = mix(navyA, u_pointer, 0.22 * u_hover);

  float navy = pool(w, navyA, 0.52) + 0.9 * pool(w, navyB, 0.42) + 0.65 * pool(w, navyC, 0.32) + 0.55 * pool(p, m, 0.26) * u_hover;
  float ink = pool(w, inkA, 0.34) + 0.45 * pool(w, inkB, 0.24);

  vec3 colour = mix(u_base, u_navy, clamp(navy, 0.0, 1.0));
  colour = mix(colour, u_ink, clamp(ink, 0.0, 0.88));
  colour = mix(colour, u_base, clamp(pool(w, baseA, 0.34) * 0.95, 0.0, 1.0));

  // A whisper of grain stops the soft gradient from banding on 8-bit screens.
  float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  colour += (grain - 0.5) * 0.012;
  gl_FragColor = vec4(colour, 1.0);
}`;

const rgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255];

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function startGradientField(canvas: HTMLCanvasElement, options: GradientFieldOptions): () => void {
  const gl = canvas.getContext('webgl', { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'low-power' });
  // No WebGL: the page keeps its still CSS gradient, which is the intended fallback.
  if (!gl) return () => undefined;

  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) return () => undefined;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return () => undefined;
  gl.useProgram(program);

  // One triangle that covers the whole screen.
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'a_position');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const u = {
    res: gl.getUniformLocation(program, 'u_res'),
    time: gl.getUniformLocation(program, 'u_time'),
    pointer: gl.getUniformLocation(program, 'u_pointer'),
    hover: gl.getUniformLocation(program, 'u_hover'),
  };
  gl.uniform3fv(gl.getUniformLocation(program, 'u_base'), rgb(BACKDROP));
  gl.uniform3fv(gl.getUniformLocation(program, 'u_navy'), rgb(NAVY));
  gl.uniform3fv(gl.getUniformLocation(program, 'u_ink'), rgb(CHARCOAL));

  const pointer = { x: 0.5, y: 0.5, targetX: 0.5, targetY: 0.5 };
  let hover = 0;
  let hoverTarget = 0;
  let elapsed = 0;
  let last = performance.now();
  let raf = 0;
  let firstFrame = true;

  function draw() {
    gl!.uniform1f(u.time, elapsed * 0.09);
    gl!.uniform2f(u.pointer, pointer.x, pointer.y);
    gl!.uniform1f(u.hover, hover);
    gl!.drawArrays(gl!.TRIANGLES, 0, 3);
    if (firstFrame) {
      firstFrame = false;
      options.onFirstFrame?.();
    }
  }

  function frame(now: number) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    elapsed += dt;
    // Ease towards the pointer so the colours follow it like liquid, never snapping.
    const follow = Math.min(1, dt * 2.6);
    pointer.x += (pointer.targetX - pointer.x) * follow;
    pointer.y += (pointer.targetY - pointer.y) * follow;
    hover += (hoverTarget - hover) * Math.min(1, dt * 2);
    draw();
    raf = requestAnimationFrame(frame);
  }

  function resize() {
    const parent = canvas.parentElement;
    const width = parent?.clientWidth ?? window.innerWidth;
    const height = parent?.clientHeight ?? window.innerHeight;
    canvas.width = Math.max(1, Math.round(width * RESOLUTION));
    canvas.height = Math.max(1, Math.round(height * RESOLUTION));
    gl!.viewport(0, 0, canvas.width, canvas.height);
    gl!.uniform2f(u.res, canvas.width, canvas.height);
    if (options.reducedMotion) draw();
  }

  function onPointerMove(event: PointerEvent) {
    pointer.targetX = event.clientX / window.innerWidth;
    pointer.targetY = 1 - event.clientY / window.innerHeight;
    hoverTarget = 1;
  }

  function onPointerOut(event: PointerEvent) {
    // Leaving the window lets the colours settle back into their own drift.
    if (!event.relatedTarget) hoverTarget = 0;
  }

  function onVisibility() {
    cancelAnimationFrame(raf);
    if (!document.hidden) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }

  function onContextLost(event: Event) {
    event.preventDefault();
    cancelAnimationFrame(raf);
  }

  const observer = new ResizeObserver(resize);
  if (canvas.parentElement) observer.observe(canvas.parentElement);
  resize();
  canvas.addEventListener('webglcontextlost', onContextLost);

  if (options.reducedMotion) {
    elapsed = 6;
    draw();
  } else {
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('pointerout', onPointerOut);
    document.addEventListener('visibilitychange', onVisibility);
    raf = requestAnimationFrame(frame);
  }

  return () => {
    cancelAnimationFrame(raf);
    observer.disconnect();
    canvas.removeEventListener('webglcontextlost', onContextLost);
    window.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerout', onPointerOut);
    document.removeEventListener('visibilitychange', onVisibility);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
  };
}
