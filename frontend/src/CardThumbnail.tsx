import { useEffect, useRef, useState } from "react";
import { previewByteLimit } from "./previewLimits";
import type { ThumbnailQueue } from "./thumbnailQueue";

const visibleThreshold = 0.001;

export function CardThumbnail({
  file,
  queue,
}: {
  file: { id: number; name: string; size: number } | null;
  queue: ThumbnailQueue;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [result, setResult] = useState<string | null>();
  const oversized = file !== null && file.size > previewByteLimit;
  const url = file ? `/api/files/${file.id}` : null;
  const name = file?.name;

  useEffect(() => {
    if (!url || !name || oversized || typeof IntersectionObserver === "undefined") return;
    let cancel: (() => void) | undefined;
    let visible = false;
    const observer = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.at(-1)!.intersectionRatio >= visibleThreshold;
        if (visible === intersecting) return;
        visible = intersecting;
        if (visible) {
          cancel = queue.enqueue(url, name, setResult);
        } else {
          cancel?.();
          cancel = undefined;
          setResult(undefined);
        }
      },
      { threshold: visibleThreshold },
    );
    observer.observe(container.current!);
    return () => {
      observer.disconnect();
      cancel?.();
    };
  }, [url, name, oversized, queue]);

  return (
    <span className="card-thumbnail" ref={container} aria-hidden="true">
      {result ? (
        <img src={result} alt="" />
      ) : oversized ? (
        "Too large"
      ) : !file || result === null ? (
        "Unavailable"
      ) : (
        "3D"
      )}
    </span>
  );
}
