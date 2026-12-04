import {
  BufferAttribute, BufferGeometry, Color, FloatType, GLSL3, LinearFilter, Mesh, NearestFilter, OrthographicCamera, PerspectiveCamera,
  RawShaderMaterial, RedFormat, Scene, UnsignedByteType, Vector2, WebGLRenderer, WebGLRenderTarget,
} from 'three'

/** Eye-dome lighting settings: how dark depth edges get, and how far in pixels it looks for them. */
export type EdlOptions = { strength: number; radius: number }
/** Ambient occlusion settings: how dark hollows get, and how far in metres it looks for them. */
export type SsaoOptions = { strength: number; radius: number }
/** The shading that is on; neither means the cloud is drawn without the offscreen image. */
export type Shading = { edl?: EdlOptions; ssao?: SsaoOptions }

/** Background of the view as raw sRGB, the same color as the renderer's clear color. */
const background = [0x0d / 255, 0x17 / 255, 0x1d / 255]

const vertex = /* glsl */ `
  precision highp float;
  in vec3 position;
  out vec2 uv;
  void main() {
    uv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`

/** View depth in metres where a point was drawn, 0 where none was. */
const depthAt = /* glsl */ `
  float depthAt(vec2 at) {
    return texture(colors, at).a == 0.0 ? 0.0 : texture(depths, at).r;
  }
`

/**
 * Ambient occlusion from depth alone, since points have no normals. Pairs of
 * samples lie opposite each other around the pixel. Where both are nearer than the
 * pixel (in 1/depth, which is linear on screen), the pixel sits in a hollow, such as
 * where a stem meets the ground or deep inside a crown. Pairs that jump by more than
 * the radius in depth, such as a stem in front of the ground, don't count.
 * Drawn at half resolution with a rotation per pixel, which the blur evens out.
 */
const ssaoFragment = /* glsl */ `
  precision highp float;
  uniform sampler2D colors;
  uniform sampler2D depths;
  /** tan(fov / 2) across and up. */
  uniform vec2 tanHalfFov;
  uniform float radius;
  uniform float strength;
  in vec2 uv;
  out vec4 outColor;
  ${depthAt}
  const int PAIRS = 8;
  void main() {
    float depth = depthAt(uv);
    if (depth == 0.0) {
      outColor = vec4(1.0);
      return;
    }
    // The radius on screen, at most a tenth of the view so close-ups stay fast.
    vec2 reach = radius / (2.0 * depth * tanHalfFov);
    reach *= min(1.0, 0.1 / max(reach.x, reach.y));
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    float occlusion = 0.0;
    float pairs = 0.0;
    for (int i = 0; i < PAIRS; i++) {
      float angle = (float(i) + noise) * 3.14159265 / float(PAIRS);
      float stretch = 0.3 + 0.7 * fract(float(i) * 0.618034 + noise);
      vec2 offset = vec2(cos(angle), sin(angle)) * reach * stretch;
      float a = depthAt(uv + offset);
      float b = depthAt(uv - offset);
      if (a == 0.0 || b == 0.0) continue;
      pairs += 1.0;
      float scale = radius * stretch;
      float jump = max(abs(depth - a), abs(depth - b));
      float hollow = depth - 2.0 / (1.0 / a + 1.0 / b);
      occlusion += clamp(hollow / scale, 0.0, 1.0) * (1.0 - smoothstep(scale, 2.0 * scale, jump));
    }
    float ao = pairs > 0.0 ? 1.0 - strength * occlusion / pairs : 1.0;
    outColor = vec4(clamp(ao, 0.0, 1.0), 0.0, 0.0, 1.0);
  }
`

/** Averages the occlusion over 4 by 4 pixels of similar depth, which hides the sampling pattern. */
const blurFragment = /* glsl */ `
  precision highp float;
  uniform sampler2D colors;
  uniform sampler2D depths;
  uniform sampler2D occlusion;
  /** One pixel of the occlusion image, in texture coordinates. */
  uniform vec2 pixel;
  in vec2 uv;
  out vec4 outColor;
  ${depthAt}
  void main() {
    float depth = depthAt(uv);
    if (depth == 0.0) {
      outColor = vec4(1.0);
      return;
    }
    float sum = 0.0;
    float weights = 0.0;
    for (int y = -2; y < 2; y++) {
      for (int x = -2; x < 2; x++) {
        vec2 at = uv + (vec2(x, y) + 0.5) * pixel;
        float other = depthAt(at);
        if (other == 0.0) continue;
        float weight = exp(-abs(other - depth) / (0.02 * depth));
        sum += texture(occlusion, at).r * weight;
        weights += weight;
      }
    }
    outColor = vec4(weights > 0.0 ? sum / weights : 1.0, 0.0, 0.0, 1.0);
  }
`

/**
 * Composes the cloud onto the canvas with its shading. Eye-dome lighting is as in
 * Potree: it compares the log depth of each pixel with eight neighbours on a circle
 * and darkens it by how much nearer they are. Pixels without a point next to points
 * get the strongest response, which outlines the silhouettes.
 */
const composeFragment = /* glsl */ `
  precision highp float;
  uniform sampler2D colors;
  uniform sampler2D depths;
  uniform sampler2D occlusion;
  uniform bool useEdl;
  uniform bool useSsao;
  uniform vec2 pixel;
  uniform float edlRadius;
  uniform float edlStrength;
  uniform vec3 background;
  in vec2 uv;
  out vec4 outColor;

  float logDepth(vec2 at) {
    float depth = texture(depths, at).r;
    return depth > 0.0 ? log2(depth) : 0.0;
  }

  float edl(bool empty) {
    float depth = empty ? 0.0 : logDepth(uv);
    float sum = 0.0;
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.78539816;
      vec2 at = uv + vec2(cos(angle), sin(angle)) * edlRadius * pixel;
      if (texture(colors, at).a == 0.0) continue;
      sum += empty ? 100.0 : max(0.0, depth - logDepth(at));
    }
    return exp(-sum / 8.0 * 300.0 * edlStrength);
  }

  void main() {
    vec4 color = texture(colors, uv);
    bool empty = color.a == 0.0;
    float shade = useEdl ? edl(empty) : 1.0;
    if (useSsao && !empty) shade *= texture(occlusion, uv).r;
    outColor = vec4((empty ? background : color.rgb) * shade, 1.0);
  }
`

function pass(fragmentShader: string, uniforms: Record<string, { value: unknown }>) {
  return new RawShaderMaterial({ glslVersion: GLSL3, vertexShader: vertex, fragmentShader, depthTest: false, depthWrite: false, uniforms })
}

function occlusionTarget() {
  const target = new WebGLRenderTarget(1, 1, { type: UnsignedByteType, format: RedFormat, depthBuffer: false })
  target.texture.minFilter = target.texture.magFilter = LinearFilter
  target.texture.generateMipmaps = false
  return target
}

/**
 * Screen-space shading for points. The cloud is drawn into an offscreen target with
 * its colors and linear view depth; occlusion is worked out from that at half
 * resolution, and everything is composed onto the canvas.
 */
export class Effects {
  /** Colors in attachment 0 (alpha 0 where no point was drawn), view depth in metres in attachment 1. */
  private readonly target = new WebGLRenderTarget(1, 1, { count: 2, type: UnsignedByteType, depthBuffer: true })
  private readonly occlusion = occlusionTarget()
  private readonly blurred = occlusionTarget()
  private readonly ssao = pass(ssaoFragment, {
    colors: { value: this.target.textures[0] },
    depths: { value: this.target.textures[1] },
    tanHalfFov: { value: new Vector2(1, 1) },
    radius: { value: 0.5 },
    strength: { value: 1 },
  })
  private readonly blur = pass(blurFragment, {
    colors: { value: this.target.textures[0] },
    depths: { value: this.target.textures[1] },
    occlusion: { value: this.occlusion.texture },
    pixel: { value: new Vector2(1, 1) },
  })
  private readonly compose = pass(composeFragment, {
    colors: { value: this.target.textures[0] },
    depths: { value: this.target.textures[1] },
    occlusion: { value: this.blurred.texture },
    useEdl: { value: false },
    useSsao: { value: false },
    pixel: { value: new Vector2(1, 1) },
    edlRadius: { value: 1.4 },
    edlStrength: { value: 1 },
    background: { value: background },
  })
  private readonly quad = new Mesh(new BufferGeometry(), this.compose)
  private readonly quadScene = new Scene()
  private readonly quadCamera = new OrthographicCamera()

  constructor() {
    for (const texture of this.target.textures) {
      texture.minFilter = texture.magFilter = NearestFilter
      texture.generateMipmaps = false
    }
    const depth = this.target.textures[1]
    depth.type = FloatType
    depth.format = RedFormat
    // One triangle that covers the screen.
    this.quad.geometry.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3))
    this.quad.frustumCulled = false
    this.quadScene.add(this.quad)
  }

  /** Whether the GPU can render to float textures, which the depth attachment needs. */
  static supported(renderer: WebGLRenderer) {
    return renderer.extensions.has('EXT_color_buffer_float')
  }

  /** Sets the size of the drawing buffer in device pixels. */
  setSize(width: number, height: number) {
    this.target.setSize(width, height)
    const halfWidth = Math.ceil(width / 2)
    const halfHeight = Math.ceil(height / 2)
    this.occlusion.setSize(halfWidth, halfHeight)
    this.blurred.setSize(halfWidth, halfHeight)
    this.compose.uniforms.pixel.value.set(1 / width, 1 / height)
    this.blur.uniforms.pixel.value.set(1 / halfWidth, 1 / halfHeight)
  }

  /** Sets the shading. The EDL radius is in CSS pixels; `pixelRatio` turns it into device pixels. */
  setShading({ edl, ssao }: Shading, pixelRatio: number) {
    const compose = this.compose.uniforms
    compose.useEdl.value = !!edl
    compose.useSsao.value = !!ssao
    if (edl) {
      compose.edlStrength.value = edl.strength
      compose.edlRadius.value = edl.radius * pixelRatio
    }
    if (ssao) {
      this.ssao.uniforms.strength.value = ssao.strength
      this.ssao.uniforms.radius.value = ssao.radius
    }
  }

  /** Draws the scene into the target, then shades and composes it onto the canvas. */
  render(renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera) {
    const clearColor = renderer.getClearColor(new Color())
    const clearAlpha = renderer.getClearAlpha()
    // Alpha 0 marks pixels without a point, and the depth attachment clears to 0 with it.
    renderer.setClearColor(0, 0)
    try {
      renderer.setRenderTarget(this.target)
      renderer.render(scene, camera)
      if (this.compose.uniforms.useSsao.value) {
        const tanY = Math.tan(camera.fov * Math.PI / 360) / camera.zoom
        this.ssao.uniforms.tanHalfFov.value.set(tanY * camera.aspect, tanY)
        this.drawQuad(renderer, this.ssao, this.occlusion)
        this.drawQuad(renderer, this.blur, this.blurred)
      }
    } finally {
      renderer.setClearColor(clearColor, clearAlpha)
      renderer.setRenderTarget(null)
    }
    this.drawQuad(renderer, this.compose, null)
  }

  private drawQuad(renderer: WebGLRenderer, material: RawShaderMaterial, target: WebGLRenderTarget | null) {
    this.quad.material = material
    renderer.setRenderTarget(target)
    renderer.render(this.quadScene, this.quadCamera)
  }

  dispose() {
    for (const target of [this.target, this.occlusion, this.blurred]) target.dispose()
    for (const material of [this.ssao, this.blur, this.compose]) material.dispose()
    this.quad.geometry.dispose()
  }
}
