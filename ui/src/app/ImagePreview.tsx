import { AccessibleModal } from './AccessibleModal';
import { useEffect, useRef, useState, type ImgHTMLAttributes, type ReactNode } from 'react';
import './imagePreview.css';

export function ImagePreview({
  onEnlarge,
  preloadImage,
  ...props
}: ImgHTMLAttributes<HTMLImageElement> & {
  onEnlarge?: () => void;
  preloadImage?: boolean;
}) {
  const image = useRef<HTMLImageElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    // Decode the already requested image, without another fetch or object URL.
    if (preloadImage) void image.current?.decode?.().catch(() => {});
  }, [preloadImage, props.src]);
  return (
    <>
      <button
        type="button"
        className="image-preview-trigger"
        aria-label={`Enlarge ${props.alt || 'image'}`}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          if (onEnlarge) onEnlarge();
          else setOpen(true);
        }}
      >
        <img {...props} ref={image} />
      </button>
      {open && <MediaViewer src={props.src} alt={props.alt} onClose={() => setOpen(false)} />}
    </>
  );
}

type Navigation = {
  index: number;
  count: number;
  onSelect: (index: number) => void;
};

export function MediaViewer({
  src,
  video = false,
  alt,
  onClose,
  navigation,
  children,
}: {
  src?: string | null;
  video?: boolean;
  alt?: string;
  onClose: () => void;
  navigation?: Navigation;
  children?: ReactNode;
}) {
  const [actualSize, setActualSize] = useState(false);
  const [failed, setFailed] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const browse = navigation && navigation.count > 1;
  const move = (step: number) => {
    if (!navigation) return;
    const next = navigation.index + step;
    if (next < 0 || next >= navigation.count) return;
    start.current = null;
    setActualSize(false);
    setFailed(false);
    // The focused zoom, playback or footer control may disappear on the next item.
    if (!document.activeElement?.matches('.image-viewer-arrow')) close.current?.focus();
    navigation.onSelect(next);
  };
  return (
    <AccessibleModal
      onClose={onClose}
      className="image-viewer"
      role="dialog"
      aria-label={alt || 'Image viewer'}
      restoreFocusWithoutScroll={!!navigation}
      onKeyDown={(event) => {
        if (
          !browse ||
          event.target instanceof HTMLVideoElement ||
          event.defaultPrevented ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        event.stopPropagation();
        move(event.key === 'ArrowLeft' ? -1 : 1);
      }}
    >
      <header>
        <span title={alt}>{alt || 'Image'}</span>
        {navigation && (
          <output className="image-viewer-position" aria-label="Gallery position">
            {navigation.index + 1} / {navigation.count}
          </output>
        )}
        {!video && (
          <button type="button" onClick={() => setActualSize((value) => !value)}>
            {actualSize ? 'Fit to screen' : 'Actual size'}
          </button>
        )}
        <button
          type="button"
          ref={close}
          aria-label={video ? 'Close video viewer' : 'Close image viewer'}
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <div className="image-viewer-frame">
        <div
          key={navigation?.index}
          className={`image-viewer-stage${actualSize ? ' actual-size' : ''}`}
          onTouchStart={(event) => {
            const touch = event.touches[0];
            // Leave dragging the native playback timeline to the video player.
            if (
              event.target instanceof HTMLVideoElement &&
              touch.clientY > event.target.getBoundingClientRect().bottom - 64
            ) {
              start.current = null;
              return;
            }
            start.current =
              browse && !actualSize && event.touches.length === 1
                ? { x: touch.clientX, y: touch.clientY }
                : null;
          }}
          onTouchCancel={() => {
            start.current = null;
          }}
          onTouchEnd={(event) => {
            const origin = start.current;
            start.current = null;
            if (!origin || event.touches.length || actualSize) return;
            const touch = event.changedTouches[0];
            const dx = touch.clientX - origin.x;
            const dy = touch.clientY - origin.y;
            if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx < 0 ? 1 : -1);
          }}
        >
          {failed || src === null ? (
            <p role="alert">{video ? 'Video' : 'Image'} could not be loaded.</p>
          ) : src && video ? (
            <video
              src={src}
              aria-label={alt}
              controls
              playsInline
              tabIndex={0}
              onError={() => setFailed(true)}
            />
          ) : src ? (
            <img src={src} alt={alt || 'Image'} onError={() => setFailed(true)} />
          ) : (
            <p role="status">Loading preview…</p>
          )}
        </div>
        {browse &&
          ([-1, 1] as const).map((step) => (
            <button
              key={step}
              type="button"
              className={`image-viewer-arrow ${step < 0 ? 'previous' : 'next'}`}
              aria-label={step < 0 ? 'Previous item' : 'Next item'}
              aria-disabled={
                step < 0 ? navigation.index === 0 : navigation.index === navigation.count - 1
              }
              onClick={() => move(step)}
            >
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <path d={step < 0 ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} />
              </svg>
            </button>
          ))}
      </div>
      {children && <footer className="image-viewer-footer">{children}</footer>}
    </AccessibleModal>
  );
}
