import { useEffect, useRef, useState } from 'react';
import { useAssistant } from '../context/AssistantContext';
import { AssistantState } from '../types/assistant';
import { ParticleOrbCanvas } from './ParticleOrbCanvas';
import { ScreenCaptureIndicator } from './ScreenCaptureIndicator';

export interface NativeOrbBridge {
  setVisible(visible: boolean): void;
  getSize(): Promise<number | null>;
  resize(size: number): void;
  beginMove(): Promise<MoveStart | null>;
  move(start: MoveStart): void;
  onPreview(callback: (visible: boolean) => void): () => void;
}

type MoveStart = { cursor: { x: number; y: number }; bounds: { x: number; y: number } };

declare global {
  interface Window { projectXOrb?: NativeOrbBridge }
}

export function NativeOrb({ bridge }: { bridge: NativeOrbBridge }) {
  const { state, micActive, micOpening, lastError } = useAssistant();
  const resizing = useRef<{ pointer: number; x: number; y: number; size: Promise<number | null> } | null>(null);
  const moving = useRef<{ pointer: number; start: Promise<MoveStart | null> } | null>(null);
  const [preview, setPreview] = useState(false);
  const [visible, setVisible] = useState(false);
  const [departing, setDeparting] = useState(false);
  const [errorVisible, setErrorVisible] = useState(false);

  useEffect(() => {
    if (state !== AssistantState.ERROR) {
      setErrorVisible(false);
      return;
    }
    setErrorVisible(true);
    const timer = window.setTimeout(() => setErrorVisible(false), 4600);
    return () => window.clearTimeout(timer);
  }, [state, lastError]);

  useEffect(() => bridge.onPreview(setPreview), [bridge]);
  const engaged = micOpening || micActive || errorVisible || preview;
  useEffect(() => {
    if (engaged) {
      setDeparting(false);
      setVisible(true);
      bridge.setVisible(true);
      return;
    }
    if (!visible) return;
    setDeparting(true);
    const timer = window.setTimeout(() => {
      bridge.setVisible(false);
      setVisible(false);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [engaged, visible, bridge]);

  if (!visible) return null;
  const label = departing ? 'Returning to sleep' : micOpening ? 'Awakening' :
    state === AssistantState.STANDBY ? 'Listening' : state.toLowerCase();

  return (
    <main className={`native-orb${departing ? ' native-orb-departing' : ''}`} data-phase={label.toLowerCase()} aria-label="OPHION voice assistant"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        moving.current = { pointer: event.pointerId, start: bridge.beginMove() };
      }}
      onPointerMove={(event) => {
        const drag = moving.current;
        if (drag?.pointer !== event.pointerId) return;
        void drag.start.then((start) => { if (start && moving.current === drag) bridge.move(start); });
      }}
      onLostPointerCapture={() => { moving.current = null; }}>
      <div className="native-orb-canvas"><ParticleOrbCanvas transparent /></div>
      <ScreenCaptureIndicator className="absolute left-1/2 top-4 -translate-x-1/2" />
      <div className="native-orb-status" role="status">
        {label}
        {state === AssistantState.ERROR && lastError && !departing && <small>{lastError}</small>}
      </div>
      <div className="native-orb-resize" title="Drag to resize the orb" aria-label="Resize orb"
        onPointerDown={(event) => {
          event.stopPropagation();
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          resizing.current = { pointer: event.pointerId, x: event.screenX, y: event.screenY, size: bridge.getSize() };
        }}
        onPointerMove={(event) => {
          const start = resizing.current;
          if (!start || start.pointer !== event.pointerId) return;
          const change = ((event.screenX - start.x) + (event.screenY - start.y)) / 2;
          void start.size.then((size) => { if (size !== null && resizing.current === start) bridge.resize(size + change); });
        }}
        onLostPointerCapture={() => { resizing.current = null; }}
      />
    </main>
  );
}
