/// <reference lib="webworker" />
import initOcct from "occt-import-js";
import wasmUrl from "occt-import-js/dist/occt-import-js.wasm?url";
import { maxPreviewMeshes, maxPreviewVertices } from "./previewLimits";

export type StepMesh = {
  positions: Float32Array;
  normals?: Float32Array;
  indices: Uint32Array;
};

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    const occt = await initOcct({
      locateFile: (path) => (path.endsWith(".wasm") ? wasmUrl : path),
    });
    const { success, meshes } = occt.ReadStepFile(new Uint8Array(data), null);
    if (!success || !meshes.length || meshes.length > maxPreviewMeshes) {
      throw new Error("STEP preview produced no usable meshes.");
    }
    const output: StepMesh[] = [];
    const transfer: ArrayBuffer[] = [];
    let vertices = 0;
    let indices = 0;
    for (const mesh of meshes) {
      const { position, normal } = mesh.attributes;
      vertices += position.array.length / 3;
      indices += mesh.index.array.length;
      if (vertices > maxPreviewVertices || indices > maxPreviewVertices) {
        throw new Error("STEP preview exceeds the mesh limit.");
      }
      const part = {
        positions: Float32Array.from(position.array),
        normals: normal ? Float32Array.from(normal.array) : undefined,
        indices: Uint32Array.from(mesh.index.array),
      };
      output.push(part);
      transfer.push(part.positions.buffer, part.indices.buffer);
      if (part.normals) transfer.push(part.normals.buffer);
    }
    scope.postMessage(output, transfer);
  } catch {
    scope.postMessage(null);
  }
};
