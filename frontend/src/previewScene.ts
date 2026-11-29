import {
  Box3,
  type BufferGeometry,
  DirectionalLight,
  HemisphereLight,
  type Material,
  Mesh,
  type Object3D,
  PerspectiveCamera,
  Scene,
  Sphere,
  Texture,
} from "three";
import { loadModelPreview } from "./modelPreview";
import { maxPreviewMeshes, maxPreviewVertices } from "./previewLimits";

export function disposeModel(model: Object3D) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  model.traverse((child) => {
    if (!(child instanceof Mesh)) return;
    geometries.add(child.geometry);
    if (Array.isArray(child.material)) child.material.forEach((item) => materials.add(item));
    else materials.add(child.material);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof Texture) textures.add(value);
    }
    material.dispose();
  }
  for (const geometry of geometries) geometry.dispose();
  for (const texture of textures) texture.dispose();
}

export async function loadPreviewScene(url: string, name: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("Failed to load model.");
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();

  const model = await loadModelPreview(name, bytes, signal);
  try {
    signal.throwIfAborted();
    let vertices = 0;
    let meshCount = 0;
    model.traverse((child) => {
      if (!(child instanceof Mesh)) return;
      meshCount++;
      vertices += child.geometry.index?.count ?? child.geometry.getAttribute("position").count;
    });
    if (vertices < 3 || vertices > maxPreviewVertices || meshCount > maxPreviewMeshes) {
      throw new Error("Unsupported triangle count.");
    }
    const bounds = new Box3().setFromObject(model);
    const sphere = bounds.getBoundingSphere(new Sphere());
    const radius = sphere.radius;
    if (!Number.isFinite(radius) || radius <= 0) throw new Error("Invalid model bounds.");
    model.position.sub(sphere.center);

    const scene = new Scene();
    scene.add(model);
    scene.add(new HemisphereLight(0xffffff, 0xa5b4c5, 2));
    const keyLight = new DirectionalLight(0xffffff, 2.5);
    keyLight.position.set(2, -3, 4);
    scene.add(keyLight);
    return { scene, model, radius, bounds };
  } catch (error) {
    disposeModel(model);
    throw error;
  }
}

export function createPreviewCamera(radius: number, aspect = 1) {
  const camera = new PerspectiveCamera(45, aspect, radius / 500, radius * 100);
  camera.up.set(0, 0, 1);
  fitPreviewCamera(camera, radius);
  return camera;
}

export function fitPreviewCamera(camera: PerspectiveCamera, radius: number) {
  const vertical = Math.PI / 8;
  const horizontal = Math.atan(Math.tan(vertical) * camera.aspect);
  const distance = (radius / Math.sin(Math.min(vertical, horizontal))) * 1.15;
  camera.position.set(1, -1.5, 1).normalize().multiplyScalar(distance);
  camera.lookAt(0, 0, 0);
}
