import { useEffect, useRef, useState } from "react";
import { previewByteLimit } from "./previewLimits";
import type { ThumbnailQueue } from "./thumbnailQueue";

const visibleThreshold = 0.001;

export type CardPreviewPreference = "photos" | "renders";

export function CardThumbnail({
  file,
  imageId,
  preference,
  queue,
}: {
  file: { id: number; name: string; size: number } | null;
  imageId: number | null;
  preference: CardPreviewPreference;
  queue: ThumbnailQueue;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [result, setResult] = useState<string | null>();
  const imageUrl = imageId !== null && !imageFailed ? `/api/files/${imageId}` : null;
  const oversized = file !== null && file.size > previewByteLimit;
  const url = file ? `/api/files/${file.id}` : null;
  const name = file?.name;
  const canRender = url !== null && !!name && !oversized;
  const preferRender = preference === "renders" || !imageUrl;
  const showImage = imageUrl && (!preferRender || !canRender || result === null);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible(entries.at(-1)!.intersectionRatio >= visibleThreshold);
      },
      { threshold: visibleThreshold },
    );
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (visible && preferRender && canRender) {
      return queue.enqueue(url, name, setResult);
    }
  }, [visible, preferRender, canRender, url, name, queue]);

  return (
    <span className="card-thumbnail" ref={container} aria-hidden="true">
      {showImage ? (
        visible && (
          <img src={imageUrl} alt="" decoding="async" onError={() => setImageFailed(true)} />
        )
      ) : visible && result ? (
        <img src={result} alt="" />
      ) : oversized ? (
        "Too large"
      ) : !canRender || (visible && result === null) ? (
        "Unavailable"
      ) : (
        "3D"
      )}
    </span>
  );
}
