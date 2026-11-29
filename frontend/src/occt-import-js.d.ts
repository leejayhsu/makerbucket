declare module "occt-import-js" {
  interface OcctMesh {
    attributes: {
      position: { array: ArrayLike<number> };
      normal?: { array: ArrayLike<number> };
    };
    index: { array: ArrayLike<number> };
  }

  export default function init(options: { locateFile: (path: string) => string }): Promise<{
    ReadStepFile(bytes: Uint8Array, options: null): { success: boolean; meshes: OcctMesh[] };
  }>;
}
