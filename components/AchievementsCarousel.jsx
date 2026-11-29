'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

function cardStep(scroller) {
  const card = scroller?.querySelector('figure');
  return (card?.offsetWidth || 240) + 16;
}

export default function AchievementsCarousel() {
  const [items, setItems] = useState([]);
  const [paused, setPaused] = useState(false);
  const scroller = useRef(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/achievements')
      .then((res) => res.json())
      .then((data) => { if (!cancelled) setItems(Array.isArray(data.items) ? data.items : []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const move = (dir) => {
    const el = scroller.current;
    if (!el || items.length < 2) return;
    const step = cardStep(el);
    const max = el.scrollWidth - el.clientWidth;
    const next = el.scrollLeft + dir * step;
    const left = next > max + 4 ? 0 : next < 0 ? max : next;
    el.scrollTo({ left, behavior: 'smooth' });
  };

  useEffect(() => {
    if (items.length < 2 || paused) return undefined;
    const timer = setInterval(() => move(1), 2800);
    return () => clearInterval(timer);
  }, [items.length, paused]);

  if (!items.length) return null;

  return (
    <section className="w-full overflow-hidden bg-white py-12 sm:py-16" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      <div className="mx-auto max-w-6xl px-4">
        <h2 className="text-center text-3xl font-black tracking-tight text-[#0A2647] md:text-5xl">Our Achievements</h2>
        <div className="relative mt-8">
          <div
            ref={scroller}
            className={`flex gap-4 overflow-x-auto scroll-smooth snap-x snap-mandatory [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${items.length === 1 ? 'justify-center' : ''}`}
            style={{ touchAction: 'pan-x' }}
          >
            {items.map((item) => (
              <figure key={item.id} className="w-[220px] shrink-0 snap-start sm:w-[260px] md:w-[280px]">
                <img
                  src={item.image}
                  alt={item.caption || 'Achievement'}
                  className="aspect-[9/16] w-full rounded-2xl object-cover shadow-lg"
                  draggable={false}
                />
                {item.caption ? <figcaption className="mt-2 text-center text-xs font-semibold text-slate-600">{item.caption}</figcaption> : null}
              </figure>
            ))}
          </div>
          {items.length > 1 && (
            <>
              <button type="button" aria-label="Previous achievement" onClick={() => move(-1)} className="absolute left-1 top-1/3 rounded-full bg-white/90 p-2 shadow">
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button type="button" aria-label="Next achievement" onClick={() => move(1)} className="absolute right-1 top-1/3 rounded-full bg-white/90 p-2 shadow">
                <ChevronRight className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
