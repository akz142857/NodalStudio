import { Mesh, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, WebGLRenderer } from "three";

export type CardFoilTheme = "circuit" | "jade";

export interface CardFoil {
  draw: (tilt: number, sweep: number, intensity: number, patternLight: number) => void;
  dispose: () => void;
}

const vertexShader = `
  varying vec2 samplePoint;
  void main() {
    samplePoint = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
  }
`;

const circuitFragmentShader = `
  varying vec2 samplePoint;
  uniform float angle;
  uniform float sweep;
  uniform float illumination;
  uniform float aspect;

  void main() {
    vec2 uv = samplePoint;
    vec2 p = (uv - vec2(.50, .54)) * vec2(aspect, 1.);
    float radius = length(p);
    float polar = length(p) > 0. ? atan(p.y, p.x) : 0.;
    vec3 normal = normalize(vec3(sin(angle), .14, cos(angle)));
    vec3 halfVector = normalize(vec3(.34, .15, 1.));
    float reflection = .30 + .70 * pow(max(0., dot(normal, halfVector)), 6.);
    float stripe = dot(p, normalize(vec2(.91, .43))) - .75 * sweep - .42 * sin(angle);
    float broad = exp(-26. * stripe * stripe);
    float fine = exp(-380. * stripe * stripe);
    float winding = smoothstep(.29, .32, radius) * (1. - smoothstep(.485, .52, radius));
    float engraving = .32 + .68 * pow(.5 + .5 * cos(232. * radius - 10. * polar), 2.);
    float rim = radius - .537;
    float contour = exp(-13400. * rim * rim);
    float coil = exp(-490. * (radius - .435) * (radius - .435));
    float arc = .15 + .85 * pow(.5 + .5 * cos(polar - 4.2 * angle - .50 + sweep), 7.);
    float foilPhase = 3.1 * stripe + .30 * polar + 1.85 * angle + .26 * sin(11. * p.y);
    vec3 spectral = .5 + .5 * cos(6.2832 * (foilPhase + vec3(.01, .33, .63)));
    vec3 cooled = mix(vec3(.32, .67, .76), spectral, .80);
    vec3 hue = mix(cooled, vec3(1., .79, .49), clamp(fine * .46 + contour * .36, 0., 1.));
    float edge = smoothstep(0., .045, uv.x) * (1. - smoothstep(.95, 1., uv.x)) *
      smoothstep(0., .045, uv.y) * (1. - smoothstep(.95, 1., uv.y));
    float alpha = illumination * edge * reflection * ((.23 * broad + .40 * fine) * winding *
      (.24 + .76 * engraving) + .37 * contour * broad + .48 * coil * arc * engraving + .055 * broad);
    gl_FragColor = vec4(hue, clamp(alpha, 0., .69));
  }
`;

const jadeFragmentShader = `
  varying vec2 samplePoint;
  uniform float angle;
  uniform float sweep;
  uniform float illumination;
  uniform float patternLight;
  uniform float aspect;

  float line(float distance, float sharpness) {
    return exp(-sharpness * distance * distance);
  }

  void main() {
    vec2 uv = samplePoint;
    vec2 p = (uv - vec2(.50, .58)) * vec2(aspect, 1.);
    float radius = length(p);
    float phase = length(p) > 0. ? atan(p.y, p.x) : 0.;
    float inner = line(radius - .274, 8200.);
    float outer = line(radius - .408, 15000.);
    float engravingBand = smoothstep(.347, .354, radius) * (1. - smoothstep(.376, .383, radius));
    float engraving = engravingBand * pow(.5 + .5 * cos(30. * phase), 8.);
    float pattern = .48 * inner + .74 * outer + .66 * engraving;

    float scan = dot(p, normalize(vec2(.87, .49))) - .84 * sweep - .20 * sin(angle);
    float highlight = line(scan, 610.);
    float reflection = line(scan, 38.);
    vec2 inset = min(uv, 1. - uv);
    float edgeDistance = min(inset.x, inset.y);
    float fadeAtBorder = smoothstep(0., .025, edgeDistance);
    float rim = line(edgeDistance - .045, 2400.);

    float jade = .36 * patternLight * pattern;
    float metal = illumination * ((.49 * highlight + .19 * reflection) * pattern
      + .30 * highlight * rim + .045 * reflection);
    vec3 color = mix(vec3(.55, .93, .76), vec3(1., .88, .64), metal / max(.001, jade + metal));
    gl_FragColor = vec4(color, min(.68, fadeAtBorder * (jade + metal)));
  }
`;

export function createCardFoil(host: HTMLDivElement, onContextLost: () => void, theme: CardFoilTheme): CardFoil | undefined {
  const width = host.clientWidth;
  const height = host.clientHeight;
  if (!width || !height) return undefined;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("webgl2", {
    alpha: true, antialias: false, premultipliedAlpha: true, powerPreference: "low-power",
  });
  if (!context) return undefined;

  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ canvas, context, alpha: true, premultipliedAlpha: true });
  } catch {
    context.getExtension("WEBGL_lose_context")?.loseContext();
    return undefined;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height, false);
  renderer.setClearColor(0, 0);

  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 8);
  camera.position.z = 2;
  const uniforms = {
    angle: { value: 0 }, sweep: { value: 0 }, illumination: { value: 0 },
    patternLight: { value: 0 }, aspect: { value: width / height },
  };
  const geometry = new PlaneGeometry(2, 2);
  const material = new ShaderMaterial({
    uniforms, vertexShader, fragmentShader: theme === "jade" ? jadeFragmentShader : circuitFragmentShader,
    transparent: true, depthWrite: false, depthTest: false, toneMapped: false,
  });
  scene.add(new Mesh(geometry, material));

  const dispose = () => {
    canvas.removeEventListener("webglcontextlost", onContextLost);
    geometry.dispose();
    material.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  };

  let shaderFailed = false;
  renderer.debug.onShaderError = () => { shaderFailed = true; };
  try {
    renderer.render(scene, camera);
    if (shaderFailed || context.isContextLost()) { dispose(); return undefined; }
  } catch {
    dispose();
    return undefined;
  }
  canvas.addEventListener("webglcontextlost", onContextLost, { once: true });
  host.append(canvas);

  return {
    draw(tilt, scan, intensity, patternLight) {
      uniforms.angle.value = tilt * Math.PI / 180;
      uniforms.sweep.value = scan;
      uniforms.illumination.value = intensity;
      uniforms.patternLight.value = patternLight;
      renderer.render(scene, camera);
    },
    dispose,
  };
}
