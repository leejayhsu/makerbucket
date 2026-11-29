import { WebGLRenderer } from "three";
import { createPreviewCamera, disposeModel, loadPreviewScene } from "./previewScene";

export async function renderThumbnail(url: string, name: string, signal: AbortSignal) {
  const { scene, model, radius } = await loadPreviewScene(url, name, signal);
  let renderer: WebGLRenderer | undefined;
  try {
    signal.throwIfAborted();
    const width = 240;
    const height = 160;
    const camera = createPreviewCamera(radius, width / height);
    renderer = new WebGLRenderer({ alpha: true, antialias: true });
    renderer.setSize(width, height, false);
    renderer.render(scene, camera);
    if (renderer.getContext().isContextLost()) {
      throw new Error("Thumbnail renderer lost its context.");
    }
    // Read the pixels in the same turn as rendering, before WebGL discards the buffer.
    return renderer.domElement.toDataURL("image/webp");
  } finally {
    disposeModel(model);
    renderer?.dispose();
    renderer?.forceContextLoss();
  }
}
