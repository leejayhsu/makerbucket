import { BufferAttribute, BufferGeometry, Group, Mesh, MeshStandardMaterial } from "three";
import type { StepMesh } from "./stepPreview.worker";
import { maxPreviewVertices } from "./previewLimits";

async function loadStl(bytes: ArrayBuffer, signal: AbortSignal) {
  if (bytes.byteLength < 84) throw new Error("STL is too short.");
  const faces = new DataView(bytes).getUint32(80, true);
  if (84 + faces * 50 === bytes.byteLength) {
    if (faces === 0 || faces * 3 > maxPreviewVertices)
      throw new Error("Unsupported triangle count.");
  } else {
    // Without the "solid" marker, STLLoader treats the triangle count as a binary allocation size.
    const header = new TextDecoder("ascii").decode(new Uint8Array(bytes, 0, 9));
    if (!header.includes("solid")) throw new Error("Invalid STL header.");
  }
  const { STLLoader } = await import("three/addons/loaders/STLLoader.js");
  signal.throwIfAborted();
  const geometry = new STLLoader().parse(bytes);
  return new Mesh(geometry, new MeshStandardMaterial({ color: 0x34a799, roughness: 0.75 }));
}

async function loadThreeMf(bytes: ArrayBuffer, signal: AbortSignal) {
  const [{ unzipSync }, { ThreeMFLoader }] = await Promise.all([
    import("fflate"),
    import("three/addons/loaders/3MFLoader.js"),
  ]);
  signal.throwIfAborted();
  let unpackedBytes = 0;
  let entries = 0;
  // Inspect the ZIP directory before Three.js inflates the archive.
  unzipSync(new Uint8Array(bytes), {
    filter(file) {
      unpackedBytes += file.originalSize;
      if (unpackedBytes > 48 * 1024 * 1024 || ++entries > 512) {
        throw new Error("3MF preview exceeds the archive limit.");
      }
      return false;
    },
  });
  return new ThreeMFLoader().parse(bytes);
}

async function loadStep(bytes: ArrayBuffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./stepPreview.worker.ts", import.meta.url), {
    type: "module",
  });
  let timeout: number | undefined;
  let cancel: (() => void) | undefined;
  try {
    const parts = await new Promise<StepMesh[]>((resolve, reject) => {
      cancel = () => {
        worker.terminate();
        reject(signal.reason);
      };
      signal.addEventListener("abort", cancel, { once: true });
      timeout = window.setTimeout(() => reject(new Error("STEP preview timed out.")), 30_000);
      worker.onmessage = ({ data }: MessageEvent<StepMesh[] | null>) => {
        if (data) resolve(data);
        else reject(new Error("Could not tessellate STEP file."));
      };
      worker.onerror = () => reject(new Error("Could not initialize STEP preview."));
      worker.postMessage(bytes, [bytes]);
    });
    signal.throwIfAborted();
    const group = new Group();
    const material = new MeshStandardMaterial({ color: 0x34a799, roughness: 0.75 });
    for (const part of parts) {
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(part.positions, 3));
      geometry.setIndex(new BufferAttribute(part.indices, 1));
      if (part.normals) geometry.setAttribute("normal", new BufferAttribute(part.normals, 3));
      else geometry.computeVertexNormals();
      group.add(new Mesh(geometry, material));
    }
    return group;
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    window.clearTimeout(timeout);
    worker.terminate();
  }
}

export function loadModelPreview(name: string, bytes: ArrayBuffer, signal: AbortSignal) {
  switch (name.split(".").pop()?.toLowerCase()) {
    case "3mf":
      return loadThreeMf(bytes, signal);
    case "step":
    case "stp":
      return loadStep(bytes, signal);
    default:
      return loadStl(bytes, signal);
  }
}
