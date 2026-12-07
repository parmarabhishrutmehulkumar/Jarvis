import { useEffect, useState } from 'react';

export function ScreenCaptureIndicator({ className }: { className: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let timer: number | undefined;
    const update = (event: Event) => {
      window.clearTimeout(timer);
      if ((event as CustomEvent<boolean>).detail) setVisible(true);
      timer = window.setTimeout(() => setVisible(false), (event as CustomEvent<boolean>).detail ? 15000 : 1100);
    };
    window.addEventListener('ophion-screen-capture', update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('ophion-screen-capture', update);
    };
  }, []);
  if (!visible) return null;
  return <span className={`${className} pointer-events-none whitespace-nowrap rounded-full border border-silver/30 bg-black/90 px-3 py-1 text-[11px] text-white`} role="status">Screen capture</span>;
}
