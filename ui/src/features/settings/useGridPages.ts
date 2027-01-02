import { useLayoutEffect, useRef, useState } from 'react';

// Measure row heights independently of which page is currently selected.
export function useGridPages(count: number, anchor: number, visible: boolean) {
  const probe = useRef<HTMLDivElement>(null);
  const [starts, setStarts] = useState([0]);
  useLayoutEffect(() => {
    const grid = probe.current,
      viewport = grid?.closest<HTMLElement>('.bookScroll');
    if (!grid || !viewport || !visible) return;
    const measure = () => {
      if (!grid.offsetWidth) return;
      const area = grid.parentElement!.parentElement!,
        actual = area.firstElementChild!;
      const control = actual.querySelector('.grantRow > :nth-child(2)');
      if (control)
        grid.style.setProperty('--effort-height', `${control.getBoundingClientRect().height}px`);
      const top = area.getBoundingClientRect().top;
      const form = area.closest('.bookForm') || area;
      const tail = form.getBoundingClientRect().bottom - area.getBoundingClientRect().bottom;
      const height =
        viewport.getBoundingClientRect().top +
        viewport.clientHeight -
        viewport.scrollTop -
        top -
        tail -
        parseFloat(getComputedStyle(viewport).paddingBottom) -
        1;
      const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
      const next = [0];
      let used = 0;
      for (let i = 0; i < grid.children.length; i += cols) {
        const row = grid.children[i].getBoundingClientRect().height;
        if (i && used + row > height) {
          next.push(i);
          used = 0;
        }
        used += row;
      }
      setStarts((prev) =>
        prev.length === next.length && prev.every((x, i) => x === next[i]) ? prev : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(grid);
    for (const el of viewport.querySelectorAll('.grantLine,.grantBar,.settings-description'))
      observer.observe(el);
    return () => observer.disconnect();
  }, [visible, count]);
  const last = Math.max(0, starts.filter((x) => x < count).length - 1);
  const current = Math.min(last, starts.filter((x) => x <= anchor).length - 1);
  const start = starts[current];
  return { probe, starts, current, last, start, end: starts[current + 1] ?? count };
}
