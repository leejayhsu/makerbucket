import { useEffect, useRef, useState } from "react";

const visibleThreshold = 0.001;

export type CardPreviewPreference = "photos" | "renders";
export type ThumbnailStatus = "pending" | "ready" | "unavailable";

export function CardThumbnail({
  oversized,
  imageId,
  preference,
  thumbnailId,
  status,
}: {
  oversized: boolean;
  imageId: number | null;
  preference: CardPreviewPreference;
  thumbnailId: number | null;
  status: ThumbnailStatus;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [imageFailed, setImageFailed] = useState(false);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const imageUrl = imageId !== null && !imageFailed ? `/api/files/${imageId}` : null;
  const thumbnailUrl =
    status === "ready" && thumbnailId !== null && !thumbnailFailed
      ? `/api/thumbnails/${thumbnailId}`
      : null;
  const showPhoto = imageUrl !== null && (preference === "photos" || !thumbnailUrl);
  const src = showPhoto ? imageUrl : thumbnailUrl;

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

  return (
    <span className="card-thumbnail" ref={container} aria-hidden="true">
      {src
        ? visible && (
            <img
              key={src}
              src={src}
              alt=""
              decoding="async"
              onError={() => (showPhoto ? setImageFailed(true) : setThumbnailFailed(true))}
            />
          )
        : oversized
          ? "Too large"
          : status === "pending"
            ? "3D"
            : "Unavailable"}
    </span>
  );
}
