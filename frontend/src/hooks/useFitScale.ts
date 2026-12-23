import { useLayoutEffect, useState, type RefObject } from 'react';
import { fitScale, gapForScale } from '../lib/menuPrintOptions';

const PX_PER_MM = 96 / 25.4;

/** The text size at which `ref`'s content fits one page of `width` x `height`
 *  mm, at most `max`; null when it cannot fit. Inactive, it is just `max`.
 *
 *  Measured on a hidden copy at the paper's real width, because the sheet on
 *  screen is narrower than the paper on a phone. `content` is whatever the
 *  sheet renders: a new value measures again. */
export function useFitScale(
  ref: RefObject<HTMLElement>,
  { active, max, width, height, content }: { active: boolean; max: number; width: number; height: number; content: unknown },
): number | null {
  const [fitted, setFitted] = useState<number | null>(max);

  useLayoutEffect(() => {
    if (!active) return;
    let cancelled = false;

    const measure = () => {
      const source = ref.current;
      if (cancelled || !source) return;
      const box = document.createElement('div');
      box.className = 'no-print';
      // flow-root: the content's outer margins count as height.
      box.style.cssText = `position:absolute;left:-10000px;top:0;visibility:hidden;display:flow-root;width:${width}mm`;
      const copy = source.cloneNode(true) as HTMLElement;
      box.appendChild(copy);
      document.body.appendChild(box);
      try {
        setFitted(fitScale((scale) => {
          applyScale(copy, scale);
          return box.getBoundingClientRect().height <= height * PX_PER_MM;
        }, max));
      } finally {
        box.remove();
      }
    };

    measure();
    // A web font that arrives later changes every line.
    void document.fonts?.ready.then(measure);
    return () => { cancelled = true; };
  }, [ref, active, max, width, height, content]);

  return active ? fitted : max;
}

function applyScale(el: HTMLElement, scale: number) {
  el.style.setProperty('zoom', String(scale));
  el.style.setProperty('--print-scale', String(scale));
  el.style.setProperty('--print-gap', String(gapForScale(scale)));
}
