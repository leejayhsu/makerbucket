import { Button } from "@fluxui-dev/react";
import { useEffect, useRef, useState } from "react";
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
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { loadModelPreview } from "./modelPreview";
import { maxPreviewMeshes, maxPreviewVertices } from "./previewLimits";

function disposeModel(model: Object3D) {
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

export default function Viewer({ url, name }: { url: string; name: string }) {
  const stage = useRef<HTMLDivElement>(null);
  const reset = useRef<() => void>(undefined);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    const container = stage.current!;
    const abort = new AbortController();
    let renderer: WebGLRenderer | undefined;
    let model: Object3D | undefined;
    let controls: OrbitControls | undefined;
    let resize: ResizeObserver | undefined;

    function dispose() {
      resize?.disconnect();
      controls?.dispose();
      if (model) disposeModel(model);
      model = undefined;
      renderer?.dispose();
      renderer?.forceContextLoss();
      renderer?.domElement.remove();
      renderer = undefined;
      reset.current = undefined;
    }

    async function setup() {
      const response = await fetch(url, { signal: abort.signal });
      if (!response.ok) throw new Error("Failed to load model.");
      const bytes = await response.arrayBuffer();
      if (abort.signal.aborted) return;

      const object = await loadModelPreview(name, bytes, abort.signal);
      if (abort.signal.aborted) {
        disposeModel(object);
        return;
      }
      model = object;
      let vertices = 0;
      let meshCount = 0;
      object.traverse((child) => {
        if (!(child instanceof Mesh)) return;
        meshCount++;
        vertices += child.geometry.index?.count ?? child.geometry.getAttribute("position").count;
      });
      if (vertices < 3 || vertices > maxPreviewVertices || meshCount > maxPreviewMeshes) {
        throw new Error("Unsupported triangle count.");
      }
      const sphere = new Box3().setFromObject(object).getBoundingSphere(new Sphere());
      const radius = sphere.radius;
      if (!Number.isFinite(radius) || radius <= 0) throw new Error("Invalid STL bounds.");
      object.position.sub(sphere.center);

      const scene = new Scene();
      scene.add(object);
      scene.add(new HemisphereLight(0xffffff, 0xa5b4c5, 2));
      const keyLight = new DirectionalLight(0xffffff, 2.5);
      keyLight.position.set(2, -3, 4);
      scene.add(keyLight);

      const view = new WebGLRenderer({ alpha: true, antialias: true });
      renderer = view;
      view.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      view.domElement.setAttribute("aria-label", `3D preview of ${name}`);
      view.domElement.addEventListener("webglcontextlost", () => {
        if (!abort.signal.aborted) setStatus("error");
      });
      container.appendChild(view.domElement);

      const camera = new PerspectiveCamera(45, 1, radius / 500, radius * 100);
      camera.up.set(0, 0, 1);
      camera.position.set(1, -1.5, 1).normalize();
      const orbit = new OrbitControls(camera, view.domElement);
      controls = orbit;
      orbit.minDistance = radius * 0.15;
      orbit.maxDistance = radius * 50;

      function render() {
        view.render(scene, camera);
      }

      function fitCamera() {
        const vertical = Math.PI / 8;
        const horizontal = Math.atan(Math.tan(vertical) * camera.aspect);
        const distance = (radius / Math.sin(Math.min(vertical, horizontal))) * 1.15;
        orbit.target.set(0, 0, 0);
        camera.position.set(1, -1.5, 1).normalize().multiplyScalar(distance);
        orbit.update();
      }

      function layout() {
        const width = container.clientWidth;
        const height = container.clientHeight;
        if (width === 0 || height === 0) return;
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        view.setSize(width, height, false);
        render();
      }

      layout();
      fitCamera();
      orbit.addEventListener("change", render);
      resize = new ResizeObserver(layout);
      resize.observe(container);
      reset.current = fitCamera;
      render();
      setStatus("ready");
    }

    setup().catch(() => {
      if (!abort.signal.aborted) {
        dispose();
        setStatus("error");
      }
    });
    return () => {
      abort.abort();
      dispose();
    };
  }, [url, name]);

  return (
    <div className="panel viewer">
      <div className="viewer-toolbar">
        <strong>{name}</strong>
        <Button type="button" disabled={status !== "ready"} onClick={() => reset.current?.()}>
          Reset view
        </Button>
      </div>
      <div className="canvas-stage" ref={stage}>
        {status === "loading" && <p role="status">Loading model…</p>}
        {status === "error" && (
          <p role="status">Preview unavailable. You can still download the original file.</p>
        )}
      </div>
      <p className="viewer-help">Drag to rotate · Right-drag to pan · Scroll or pinch to zoom</p>
    </div>
  );
}
