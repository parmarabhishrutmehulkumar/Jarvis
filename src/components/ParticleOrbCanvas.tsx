import { useEffect, useRef, useState } from 'react';
import { useAssistant } from '../context/AssistantContext';
import { OrbEngine } from '../visualizer/OrbEngine';
import { STATE_PROFILES } from '../state/assistantMachine';

export function ParticleOrbCanvas({ transparent = false }: { transparent?: boolean }) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<OrbEngine | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);

  const {
    state,
    settings,
    audioInputLevelRef,
    audioOutputLevelRef,
  } = useAssistant();
  const lightweightMode = transparent || settings.lightweightMode;

  const liveSyncRef = useRef({
    state,
    geometryMode: settings.orbGeometry,
    lightweightMode,
  });

  liveSyncRef.current = {
    state,
    geometryMode: settings.orbGeometry,
    lightweightMode,
  };

  // Recreate WebGL engine only when lightweightMode changes (or initial mount)
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let engine: OrbEngine | null = null;
    try {
      engine = new OrbEngine(
        container,
        {
          state: liveSyncRef.current.state,
          geometryMode: liveSyncRef.current.geometryMode,
          lightweightMode,
          audioInputLevel: audioInputLevelRef.current,
          audioOutputLevel: audioOutputLevelRef.current,
          reducedMotion,
        },
        () => setWebglFailed(true),
        () => setWebglFailed(false),
        transparent,
      );
      engineRef.current = engine;
      setWebglFailed(false);
    } catch {
      setWebglFailed(true);
    }

    // Lightweight RAF mirror to forward live audio levels from refs to engine without React re-renders
    let audioSyncId = 0;
    const syncAudio = () => {
      if (engineRef.current) {
        engineRef.current.updateRefs({
          audioInputLevel: audioInputLevelRef.current,
          audioOutputLevel: audioOutputLevelRef.current,
        });
      }
      audioSyncId = requestAnimationFrame(syncAudio);
    };
    audioSyncId = requestAnimationFrame(syncAudio);

    return () => {
      cancelAnimationFrame(audioSyncId);
      engine?.dispose();
      engineRef.current = null;
    };
  }, [lightweightMode, audioInputLevelRef, audioOutputLevelRef, transparent]);

  // Sync state machine and geometry mode into existing engine without recreating canvas
  useEffect(() => {
    engineRef.current?.updateRefs({
      state,
      geometryMode: settings.orbGeometry,
    });
  }, [state, settings.orbGeometry]);

  const profile = STATE_PROFILES[state];

  return (
    <div className={`relative w-full h-full overflow-hidden ${transparent ? '' : 'bg-black'}`}>
      <div
        ref={mountRef}
        className="w-full h-full cursor-grab active:cursor-grabbing"
        aria-label="PROJECT X 3D particle orb visualizer"
      />

      {webglFailed && (
        <div className={`absolute inset-0 flex flex-col items-center justify-center text-center px-6 ${transparent ? '' : 'bg-black'}`}>
          <div className="w-44 h-44 rounded-full border border-white/20 flex items-center justify-center mb-6">
            <div className="w-28 h-28 rounded-full border border-white/35 flex items-center justify-center">
              <div className="w-12 h-12 rounded-full bg-white/80" />
            </div>
          </div>
          {!transparent && <><p className="text-xs font-mono tracking-widest text-zinc-400">
            {profile.label}
          </p>
          <p className="text-sm text-zinc-500 mt-2 max-w-sm">
            WebGL rendering is currently unavailable in this browser context.
          </p></>}
        </div>
      )}
    </div>
  );
}
