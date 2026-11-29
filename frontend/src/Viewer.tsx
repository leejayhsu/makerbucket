import { Button } from "@fluxui-dev/react";
import { useEffect, useRef, useState } from "react";
import { GridHelper, type Object3D, WebGLRenderer } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  createPreviewCamera,
  disposeModel,
  fitPreviewCamera,
  loadPreviewScene,
} from "./previewScene";

export default function Viewer({ url, name }: { url: string; name: string }) {
  const stage = useRef<HTMLDivElement>(null);
  const reset = useRef<() => void>(undefined);
  const toggleGrid = useRef<() => void>(undefined);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [showGrid, setShowGrid] = useState(true);

  useEffect(() => {
    const container = stage.current!;
    const abort = new AbortController();
    let renderer: WebGLRenderer | undefined;
    let model: Object3D | undefined;
    let grid: GridHelper | undefined;
    let controls: OrbitControls | undefined;
    let resize: ResizeObserver | undefined;

    function dispose() {
      resize?.disconnect();
      controls?.dispose();
      if (model) disposeModel(model);
      model = undefined;
      grid?.dispose();
      grid = undefined;
      renderer?.dispose();
      renderer?.forceContextLoss();
      renderer?.domElement.remove();
      renderer = undefined;
      reset.current = undefined;
      toggleGrid.current = undefined;
    }

    async function setup() {
      const {
        scene,
        model: object,
        radius,
        bounds,
      } = await loadPreviewScene(url, name, abort.signal);
      if (abort.signal.aborted) {
        disposeModel(object);
        return;
      }
      model = object;

      const view = new WebGLRenderer({ alpha: true, antialias: true });
      renderer = view;
      view.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      view.domElement.setAttribute("aria-label", `3D preview of ${name}`);
      view.domElement.addEventListener("webglcontextlost", () => {
        if (!abort.signal.aborted) setStatus("error");
      });
      container.appendChild(view.domElement);

      const camera = createPreviewCamera(radius);
      const orbit = new OrbitControls(camera, view.domElement);
      controls = orbit;
      orbit.minDistance = radius * 0.15;
      orbit.maxDistance = radius * 50;

      // The Z-up preview is centered on the part. Use a relative grid because file units vary.
      const groundGrid = new GridHelper(2 * radius, 12, 0x526873, 0x738a95);
      grid = groundGrid;
      groundGrid.rotation.x = Math.PI / 2;
      groundGrid.position.z = (bounds.min.z - bounds.max.z) / 2 - radius / 1000;
      groundGrid.material.transparent = true;
      groundGrid.material.opacity = 0.55;
      groundGrid.material.depthWrite = false;
      scene.add(groundGrid);

      function render() {
        view.render(scene, camera);
      }

      function fitCamera() {
        orbit.target.set(0, 0, 0);
        fitPreviewCamera(camera, radius);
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
      toggleGrid.current = () => {
        groundGrid.visible = !groundGrid.visible;
        setShowGrid(groundGrid.visible);
        render();
      };
      render();
      setShowGrid(true);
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
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant={showGrid ? "filled" : "outline"}
            aria-pressed={showGrid}
            disabled={status !== "ready"}
            onClick={() => toggleGrid.current?.()}
          >
            Ground grid
          </Button>
          <Button type="button" disabled={status !== "ready"} onClick={() => reset.current?.()}>
            Reset view
          </Button>
        </div>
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
