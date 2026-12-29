import { useEffect, useRef, type DragEvent } from 'react';

type Source = { folder: string } | { pictures: string[] };
type Side = 'before' | 'after' | 'inside';
export function useGalleryDrag(
  busy: boolean,
  drop: (source: Source, target: string | null, side: Side) => void,
) {
  const source = useRef<Source | null>(null);
  const marked = useRef<HTMLElement | null>(null);
  const frame = useRef(0);
  const clearMark = () => {
    if (marked.current) delete marked.current.dataset.galleryDrop;
    marked.current = null;
  };
  const stop = () => {
    cancelAnimationFrame(frame.current);
    clearMark();
    source.current = null;
  };
  useEffect(() => stop, []);
  function draggable(item: Source) {
    return {
      draggable: !busy,
      onDragStart(event: DragEvent<HTMLElement>) {
        if (busy || (event.target as Element).closest('footer, input, a')) {
          event.preventDefault();
          return;
        }
        source.current = item;
        const transfer = event.dataTransfer;
        transfer.effectAllowed = 'move';
        transfer.clearData();
        transfer.setData('application/x-forge-gallery', 'move');
        if ('pictures' in item) {
          const preview = document.createElement('div');
          preview.className = 'forge-gallery-ghost';
          const img = event.currentTarget.querySelector('img');
          if (img) preview.append(img.cloneNode());
          preview.append(String(item.pictures.length));
          document.body.append(preview);
          transfer.setDragImage(preview, 24, 24);
          requestAnimationFrame(() => preview.remove());
        }
      },
      onDragEnd: stop,
    };
  }
  function target(id: string | null, tile = false) {
    function side(event: DragEvent<HTMLElement>): Side {
      if (!tile || !source.current || 'pictures' in source.current) return 'inside';
      const box = event.currentTarget.getBoundingClientRect();
      const x = (event.clientX - box.left) / box.width;
      return x < 0.3 ? 'before' : x > 0.7 ? 'after' : 'inside';
    }
    function accepts() {
      return (
        !busy && source.current && (!('folder' in source.current) || source.current.folder !== id)
      );
    }
    return {
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!accepts()) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (marked.current !== event.currentTarget) clearMark();
        marked.current = event.currentTarget;
        marked.current.dataset.galleryDrop = side(event);
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (
          marked.current === event.currentTarget &&
          !event.currentTarget.contains(event.relatedTarget as Node | null)
        )
          clearMark();
      },
      onDrop(event: DragEvent<HTMLElement>) {
        if (!accepts() || !source.current) return;
        event.preventDefault();
        const item = source.current;
        const position = side(event);
        stop();
        drop(item, id, position);
      },
    };
  }
  const scroll = {
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!source.current) return;
      cancelAnimationFrame(frame.current);
      const el = event.currentTarget;
      const box = el.getBoundingClientRect();
      const step = event.clientY < box.top + 32 ? -9 : event.clientY > box.bottom - 32 ? 9 : 0;
      if (!step) return;
      function tick() {
        const prior = el.scrollTop;
        el.scrollTop += step;
        if (el.scrollTop !== prior) frame.current = requestAnimationFrame(tick);
      }
      frame.current = requestAnimationFrame(tick);
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null))
        cancelAnimationFrame(frame.current);
    },
  };
  return { draggable, target, scroll, stop };
}
