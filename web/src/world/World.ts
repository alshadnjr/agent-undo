import {
  Color,
  DirectionalLight,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  PMREMGenerator,
  Quaternion,
  Raycaster,
  Scene,
  ShadowMaterial,
  Vector2,
  Vector3,
  VSMShadowMap,
  WebGLRenderer,
} from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import type { Layout, Place } from './layouts.ts'
import { COUNT, DOMINO, FALL_TIME } from './layouts.ts'

export interface Shot {
  layout: Layout
  /** Where the camera looks from: how far round, and how high up, in degrees. */
  round: number
  up: number
  /** The part of the window to fill: left, top, right, bottom, from 0 to 1. */
  region: [number, number, number, number]
}

interface Framed {
  distance: number
  target: Vector3
  /** Moves the picture sideways and up or down without turning the camera. */
  shift: Vector2
}

export interface Look {
  /** The colour of a domino, and of one that is about to go. */
  tile: string
  marked: string
  pip: string
  shadow: string
}

const FOV = 26
/** Dominoes in a line come to rest against each other. The last one lands flat. */
const REST = Math.acos(DOMINO.depth / 0.8)
const FLAT = Math.PI / 2
const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value))
const smooth = (t: number) => t * t * (3 - 2 * t)
const mix = (a: number, b: number, t: number) => a + (b - a) * t

/**
 * Every domino on the page, on one table. The page sets a few numbers, and each frame
 * is worked out from those alone. That is why time can run backwards.
 */
export class World {
  /** Which shot is showing. 0.5 is halfway between the first two. */
  view = 0
  /** Seconds since the push, for each shot. */
  readonly clocks: number[]
  /** How far along the marking is, from 0 to 1, for the second shot. */
  marking = 0
  onFrame?: (milliseconds: number) => void

  readonly #renderer: WebGLRenderer
  readonly #scene = new Scene()
  readonly #camera = new PerspectiveCamera(FOV, 1, 1, 400)
  readonly #tiles: InstancedMesh
  readonly #sun: DirectionalLight
  readonly #marks: InstancedBufferAttribute
  readonly #leans = Array.from({ length: COUNT }, () => ({ x: 0, z: 0, vx: 0, vz: 0 }))
  readonly #pointer = new Vector3(Infinity, 0, 0)
  #shots: Shot[]
  #framed: Framed[] = []
  #marked = new Set<number>()
  #size = new Vector2(1, 1)
  #drawn = ''
  #ratio: number
  #slow = 0

  constructor(canvas: HTMLCanvasElement, shots: Shot[], look: Look) {
    this.#shots = shots
    this.clocks = shots.map(() => 0)
    this.#ratio = Math.min(devicePixelRatio, 2)
    this.#renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'high-performance' })
    this.#renderer.shadowMap.enabled = true
    this.#renderer.shadowMap.type = VSMShadowMap
    this.#renderer.shadowMap.autoUpdate = false

    const room = new PMREMGenerator(this.#renderer)
    this.#scene.environment = room.fromScene(new RoomEnvironment(), 0.04).texture
    this.#scene.environmentIntensity = 0.55
    room.dispose()

    this.#sun = new DirectionalLight('#ffffff', 2.4)
    this.#sun.castShadow = true
    this.#sun.shadow.mapSize.set(2048, 2048)
    this.#sun.shadow.radius = 5
    this.#sun.shadow.blurSamples = 12
    this.#sun.shadow.bias = -0.0004
    this.#scene.add(this.#sun, this.#sun.target)

    const floor = new Mesh(new PlaneGeometry(300, 300), new ShadowMaterial({ color: look.shadow, opacity: 0.42 }))
    floor.rotation.x = -Math.PI / 2
    floor.receiveShadow = true
    this.#scene.add(floor)

    const shape = new RoundedBoxGeometry(DOMINO.depth, DOMINO.height, DOMINO.width, 3, 0.07)
    // Turns around the bottom edge in front, which is what a falling domino does.
    shape.translate(-DOMINO.depth / 2, DOMINO.height / 2, 0)
    this.#marks = new InstancedBufferAttribute(new Float32Array(COUNT), 1)
    shape.setAttribute('mark', this.#marks)
    shape.setAttribute(
      'spots',
      new InstancedBufferAttribute(
        Float32Array.from({ length: COUNT * 2 }, (_, i) => ((i * 7 + (i >> 2)) % 6) + 1),
        2,
      ),
    )
    this.#tiles = new InstancedMesh(shape, tileMaterial(look), COUNT)
    this.#tiles.castShadow = true
    this.#tiles.receiveShadow = true
    this.#tiles.frustumCulled = false
    this.#scene.add(this.#tiles)
  }

  get settled(): boolean {
    return this.#leans.every((l) => Math.abs(l.x) + Math.abs(l.z) + Math.abs(l.vx) + Math.abs(l.vz) < 0.002)
  }

  duration(shot: number): number {
    return this.#shots[shot]!.layout.duration
  }

  /** Swaps in new layouts, for example when a phone is turned round. */
  setShots(shots: Shot[], marked: Iterable<number>): void {
    this.#shots = shots
    this.#marked = new Set(marked)
    this.#frameAll()
  }

  resize(width: number, height: number): void {
    this.#size.set(width, height)
    this.#renderer.setPixelRatio(this.#ratio)
    this.#renderer.setSize(width, height, false)
    this.#camera.aspect = width / height
    this.#frameAll()
  }

  /** Follows the pointer, given in pixels. Dominoes lean away from it. */
  point(x: number, y: number): void {
    const hit = this.#ray(x, y).ray.intersectPlane(new Plane(new Vector3(0, 1, 0), -DOMINO.height / 2), new Vector3())
    if (hit) this.#pointer.copy(hit)
  }

  unpoint(): void {
    this.#pointer.set(Infinity, 0, 0)
  }

  /** The domino at a point on the screen, if there is one close enough to push. */
  pick(shot: number, x: number, y: number): number | undefined {
    const hit = this.#ray(x, y).ray.intersectPlane(new Plane(new Vector3(0, 1, 0), -DOMINO.height / 2), new Vector3())
    if (!hit) return undefined
    let best: number | undefined
    let least = 1.1
    this.#shots[shot]!.layout.places.forEach((place, i) => {
      const distance = Math.hypot(place.x - hit.x, place.z - hit.z)
      if (distance < least) [best, least] = [i, distance]
    })
    return best
  }

  /** Where a domino is on the screen, in pixels. */
  locate(shot: number, index: number): [number, number] {
    const { x, z } = this.#shots[shot]!.layout.places[index]!
    const point = new Vector3(x, 0, z).project(this.#camera)
    return [((point.x + 1) / 2) * this.#size.x, ((1 - point.y) / 2) * this.#size.y]
  }

  /** Starts the next fall from this domino, spreading both ways along its line. */
  pushFrom(shot: number, index: number): void {
    const { layout } = this.#shots[shot]!
    const centre = layout.places[index]!
    layout.places = layout.places.map((place) => {
      const [dx, dz] = [place.x - centre.x, place.z - centre.z]
      const towards = Math.cos(place.turn) * dx + Math.sin(place.turn) * dz < -0.01
      return {
        ...place,
        // A domino looks the same from behind, so it can be turned to fall the other way.
        turn: towards ? place.turn + Math.PI : place.turn,
        delay: Math.hypot(dx, dz) * 0.085,
        last: false,
      }
    })
    layout.duration = Math.max(...layout.places.map((place) => place.delay)) + FALL_TIME
  }

  /** Draws a frame, if anything has changed. Returns false if there was nothing to do. */
  render(delta: number): boolean {
    this.#lean(delta)
    const state = [
      this.view,
      this.marking,
      ...this.clocks,
      this.settled ? 0 : performance.now(),
      ...this.#size,
      this.#ratio,
    ].join()
    if (state === this.#drawn) return false
    this.#drawn = state
    const started = performance.now()
    this.#placeTiles()
    this.#placeCamera()
    this.#renderer.shadowMap.needsUpdate = true
    this.#renderer.render(this.#scene, this.#camera)
    this.onFrame?.(performance.now() - started)
    this.#govern(delta)
    return true
  }

  dispose(): void {
    this.#tiles.geometry.dispose()
    this.#renderer.dispose()
  }

  /** If a device can't keep up, draw fewer pixels rather than fewer frames. */
  #govern(delta: number): void {
    this.#slow = delta > 0.024 && delta < 0.2 ? this.#slow + 1 : Math.max(0, this.#slow - 2)
    if (this.#slow < 24 || this.#ratio <= 1) return
    this.#ratio = Math.max(1, this.#ratio - 0.5)
    this.#slow = 0
    this.#renderer.setPixelRatio(this.#ratio)
  }

  #ray(x: number, y: number): Raycaster {
    const ray = new Raycaster()
    ray.setFromCamera(new Vector2((x / this.#size.x) * 2 - 1, 1 - (y / this.#size.y) * 2), this.#camera)
    return ray
  }

  #lean(delta: number): void {
    const step = Math.min(delta, 1 / 30)
    const places = this.#shots[Math.round(this.view)]!.layout.places
    const still = Math.abs(this.view - Math.round(this.view)) < 0.01
    this.#leans.forEach((lean, i) => {
      const place = places[i]!
      const dx = place.x - this.#pointer.x
      const dz = place.z - this.#pointer.z
      const near = still ? clamp(1 - Math.hypot(dx, dz) / 3.4) : 0
      const size = Math.hypot(dx, dz) || 1
      const push = near * near * 0.34
      lean.vx += ((near ? (dx / size) * push : 0) - lean.x) * 190 * step - lean.vx * 15 * step
      lean.vz += ((near ? (dz / size) * push : 0) - lean.z) * 190 * step - lean.vz * 15 * step
      lean.x += lean.vx * step
      lean.z += lean.vz * step
    })
  }

  #placeTiles(): void {
    const from = clamp(Math.floor(this.view), 0, this.#shots.length - 1)
    const to = Math.min(from + 1, this.#shots.length - 1)
    const part = this.view - from
    const matrix = new Matrix4()
    const position = new Vector3()
    const turn = new Quaternion()
    const tip = new Quaternion()
    const lean = new Quaternion()
    const one = new Vector3(1, 1, 1)
    const up = new Vector3(0, 1, 0)
    const edge = new Vector3(0, 0, -1)
    const axis = new Vector3()

    for (let i = 0; i < COUNT; i++) {
      const a = this.#shots[from]!.layout.places[i]!
      const b = this.#shots[to]!.layout.places[i]!
      // Each domino sets off a little after the one before.
      const own = smooth(clamp(part * 1.7 - (i / COUNT) * 0.7))
      const angle = mix(this.#angle(a, this.clocks[from]!), this.#angle(b, this.clocks[to]!), own)
      const spin = a.turn + shortest(b.turn - a.turn) * own
      position.set(mix(a.x, b.x, own), Math.sin(own * Math.PI) * (3 + (i % 5) * 0.7), mix(a.z, b.z, own))
      position.x += Math.cos(spin) * (DOMINO.depth / 2)
      position.z += Math.sin(spin) * (DOMINO.depth / 2)
      turn.setFromAxisAngle(up, -spin)
      tip.setFromAxisAngle(edge, angle)
      const { x, z } = this.#leans[i]!
      const upright = 1 - clamp(angle / 0.4)
      axis.set(z, 0, -x)
      const bend = axis.length()
      lean.setFromAxisAngle(bend ? axis.divideScalar(bend) : up, bend * upright)
      turn.multiply(tip).premultiply(lean)
      this.#tiles.setMatrixAt(i, matrix.compose(position, turn, one))

      const inTable = from === 1 ? 1 - own : to === 1 ? own : 0
      this.#marks.setX(
        i,
        this.#marked.has(i)
          ? clamp(this.marking * 2 - ((b.delay === Infinity ? 0 : a.delay) % 2.2) * 0.45) * inTable
          : 0,
      )
    }
    this.#tiles.instanceMatrix.needsUpdate = true
    this.#marks.needsUpdate = true
  }

  #angle(place: Place, clock: number): number {
    if (place.delay === Infinity) return 0
    const t = clamp((clock - place.delay) / FALL_TIME)
    const rest = place.last ? FLAT : REST
    // Speeds up like a real fall, with a small knock at the end.
    const fall = t < 0.8 ? (t / 0.8) ** 2.4 : 1 - Math.sin(((t - 0.8) / 0.2) * Math.PI) * 0.045
    return rest * fall
  }

  #placeCamera(): void {
    const from = clamp(Math.floor(this.view), 0, this.#shots.length - 1)
    const to = Math.min(from + 1, this.#shots.length - 1)
    const part = smooth(clamp(this.view - from))
    const [a, b] = [this.#shots[from]!, this.#shots[to]!]
    const [fa, fb] = [this.#framed[from]!, this.#framed[to]!]
    const target = fa.target.clone().lerp(fb.target, part)
    this.#aim(mix(a.round, b.round, part), mix(a.up, b.up, part), mix(fa.distance, fb.distance, part), target)
    const { x: width, y: height } = this.#size
    this.#camera.setViewOffset(
      width,
      height,
      mix(fa.shift.x, fb.shift.x, part) * width,
      mix(fa.shift.y, fb.shift.y, part) * height,
      width,
      height,
    )
    this.#light(target, Math.max(16, mix(reach(a.layout), reach(b.layout), part) + 4))
  }

  #aim(round: number, up: number, distance: number, target: Vector3): void {
    const [r, u] = [(round * Math.PI) / 180, (up * Math.PI) / 180]
    this.#camera.position.set(
      target.x + Math.sin(r) * Math.cos(u) * distance,
      target.y + Math.sin(u) * distance,
      target.z + Math.cos(r) * Math.cos(u) * distance,
    )
    this.#camera.lookAt(target)
    this.#camera.updateMatrixWorld()
  }

  #light(target: Vector3, size: number): void {
    this.#sun.target.position.copy(target)
    this.#sun.position.copy(target).add(new Vector3(-0.55, 1.15, -0.5).multiplyScalar(40))
    const { camera } = this.#sun.shadow
    if (Math.abs(camera.right - size) > 0.01) {
      Object.assign(camera, { left: -size, right: size, top: size, bottom: -size, near: 1, far: 110 })
      camera.updateProjectionMatrix()
    }
  }

  #frameAll(): void {
    this.#framed = this.#shots.map((shot) => this.#frame(shot))
    this.#drawn = ''
  }

  /** Finds the distance and shift that make a layout exactly fill its part of the window. */
  #frame({ layout, round, up, region }: Shot): Framed {
    const target = new Vector3(0, DOMINO.height / 2, 0)
    this.#camera.clearViewOffset()
    this.#camera.updateProjectionMatrix()
    const wanted = { width: region[2] - region[0], height: region[3] - region[1] }
    let distance = 60
    let box = { left: 0, right: 0, top: 0, bottom: 0 }
    const point = new Vector3()
    for (let i = 0; i < 12; i++) {
      this.#aim(round, up, distance, target)
      box = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity }
      for (const place of layout.places) {
        for (const y of [0, DOMINO.height]) {
          point.set(place.x, y, place.z).project(this.#camera)
          box.left = Math.min(box.left, point.x / 2 + 0.5)
          box.right = Math.max(box.right, point.x / 2 + 0.5)
          box.top = Math.min(box.top, 0.5 - point.y / 2)
          box.bottom = Math.max(box.bottom, 0.5 - point.y / 2)
        }
      }
      distance *= Math.max((box.right - box.left) / wanted.width, (box.bottom - box.top) / wanted.height)
    }
    const shift = new Vector2(
      (box.left + box.right) / 2 - (region[0] + region[2]) / 2,
      (box.top + box.bottom) / 2 - (region[1] + region[3]) / 2,
    )
    return { distance, target, shift }
  }
}

const reach = (layout: Layout) => Math.max(...layout.places.map((p) => Math.hypot(p.x, p.z)))
const shortest = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle))

/** Painted pips and a dividing line, worked out per pixel so that they stay sharp up close. */
function tileMaterial(look: Look): MeshStandardMaterial {
  const material = new MeshStandardMaterial({ color: look.tile, roughness: 0.38, metalness: 0 })
  material.onBeforeCompile = (shader) => {
    shader.uniforms.markColor = { value: new Color(look.marked) }
    shader.uniforms.pipColor = { value: new Color(look.pip) }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float mark;
        attribute vec2 spots;
        varying float vMark;
        varying vec2 vSpots;
        varying vec3 vPlace;`,
      )
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvMark = mark;\nvSpots = spots;\nvPlace = position;')
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 markColor;
        uniform vec3 pipColor;
        varying float vMark;
        varying vec2 vSpots;
        varying vec3 vPlace;
        float disc(vec2 p, vec2 at) {
          float d = length(p - at) - 0.085;
          float edge = fwidth(d);
          return 1.0 - smoothstep(-edge, edge, d);
        }
        float pips(vec2 p, float n) {
          float s = 0.25;
          float ink = 0.0;
          if (mod(n, 2.0) > 0.5) ink += disc(p, vec2(0.0));
          if (n > 1.5) ink += disc(p, vec2(-s, s)) + disc(p, vec2(s, -s));
          if (n > 3.5) ink += disc(p, vec2(s, s)) + disc(p, vec2(-s, -s));
          if (n > 5.5) ink += disc(p, vec2(-s, 0.0)) + disc(p, vec2(s, 0.0));
          return min(ink, 1.0);
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        diffuseColor.rgb = mix(diffuseColor.rgb, markColor, vMark);
        float face = step(${(DOMINO.depth / 2 - 0.03).toFixed(3)}, abs(vPlace.x + ${(DOMINO.depth / 2).toFixed(3)}));
        vec2 onFace = vec2(vPlace.z, vPlace.y - ${(DOMINO.height / 2).toFixed(3)});
        float half_ = ${(DOMINO.height / 4).toFixed(3)};
        float ink = onFace.y > 0.0 ? pips(onFace - vec2(0.0, half_), vSpots.x) : pips(onFace + vec2(0.0, half_), vSpots.y);
        float rule = (1.0 - smoothstep(0.012, 0.03, abs(onFace.y))) * step(abs(onFace.x), 0.36);
        diffuseColor.rgb = mix(diffuseColor.rgb, pipColor, max(ink, rule) * face);`,
      )
  }
  return material
}
