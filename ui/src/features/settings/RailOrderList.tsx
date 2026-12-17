import { useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';

export function RailOrderList<Item extends { id: string; name: string }>({
  label,
  items,
  emptyMessage,
  className,
  onReorder,
  renderItem,
}: {
  label: string;
  items: Item[];
  emptyMessage?: string;
  className?: string;
  onReorder: (order: string[]) => void;
  renderItem: (item: Item) => ReactNode;
}) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const rowToRefocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    rowToRefocus.current?.focus();
    rowToRefocus.current = null;
  });

  const clearDrag = () => {
    setDraggedId(null);
    setDropTargetId(null);
  };
  const reorder = (sourceId: string, targetId: string) => {
    const next = items.map((item) => item.id);
    const sourceIndex = next.indexOf(sourceId);
    const targetIndex = next.indexOf(targetId);
    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;
    next.splice(sourceIndex, 1);
    next.splice(targetIndex, 0, sourceId);
    onReorder(next);
    setAnnouncement(
      `${items[sourceIndex].name} moved to position ${targetIndex + 1} of ${items.length}.`,
    );
  };
  const drop = (event: DragEvent<HTMLElement>, targetId: string) => {
    event.preventDefault();
    const sourceId = event.dataTransfer.getData('text/plain') || draggedId;
    if (sourceId) reorder(sourceId, targetId);
    clearDrag();
  };

  return (
    <div className="agent-sidebar-order">
      <h3 className="field-label">{label} order</h3>
      <span
        role="status"
        aria-label={`${label} order update`}
        aria-live="polite"
        className="agent-sidebar-order-announcement"
      >
        {announcement}
      </span>
      {items.length === 0 && <p className="hint">{emptyMessage}</p>}
      <div
        className={`agent-sidebar-order-list${className ? ` ${className}` : ''}`}
        role="list"
        aria-label={`Reorder ${label}`}
      >
        {items.map((item, index) => (
          <div
            key={item.id}
            draggable
            role="listitem"
            tabIndex={0}
            aria-label={`${item.name}, move with Alt+Up or Alt+Down, position ${index + 1} of ${items.length}`}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            onKeyDown={(event) => {
              if (
                event.target !== event.currentTarget ||
                !event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
              )
                return;
              event.preventDefault();
              const targetIndex = index + (event.key === 'ArrowUp' ? -1 : 1);
              if (targetIndex < 0 || targetIndex >= items.length) return;
              rowToRefocus.current = event.currentTarget;
              reorder(item.id, items[targetIndex].id);
            }}
            className={`${draggedId === item.id ? 'dragging' : ''} ${dropTargetId === item.id && draggedId !== item.id ? 'drop-target' : ''}`}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', item.id);
              setDraggedId(item.id);
            }}
            onDragOver={(event) => {
              if (!draggedId) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setDropTargetId(item.id);
            }}
            onDragLeave={() => setDropTargetId((current) => (current === item.id ? null : current))}
            onDrop={(event) => drop(event, item.id)}
            onDragEnd={clearDrag}
          >
            <span className="agent-sidebar-order-handle" aria-hidden="true">
              ⠿
            </span>
            {renderItem(item)}
          </div>
        ))}
      </div>
    </div>
  );
}
