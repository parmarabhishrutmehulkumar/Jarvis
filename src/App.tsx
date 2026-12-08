import { AssistantProvider, useAssistant } from './context/AssistantContext';
import { TopBar } from './components/TopBar';
import { ParticleOrbCanvas } from './components/ParticleOrbCanvas';
import { CoreOverlay } from './components/CoreOverlay';
import { TranscriptDrawer } from './components/TranscriptDrawer';
import { MemoryView } from './components/MemoryView';
import { TasksView } from './components/TasksView';
import { SkillsView } from './components/SkillsView';
import { SettingsView } from './components/SettingsView';
import { NativeOrb } from './components/NativeOrb';
import { ScreenCaptureIndicator } from './components/ScreenCaptureIndicator';
import { CommandCenterView } from './components/CommandCenterView';

function WorkspaceShell() {
  const { activeSection } = useAssistant();

  return (
    <div className="relative w-screen h-screen bg-black text-zinc-100 overflow-hidden">
      <TopBar />
      <ScreenCaptureIndicator className="fixed right-4 top-20 z-50" />

      {/* Persistent 3D Particle Orb Canvas */}
      <main className="w-full h-full">
        <ParticleOrbCanvas />
      </main>

      {/* Primary Assistant HUD Overlay */}
      {activeSection === 'core' && <CoreOverlay />}

      {/* Modular Workspace Views */}
      {activeSection !== 'core' && (
        <div className="fixed inset-0 top-16 z-20 overflow-y-auto bg-black/88">
          {activeSection === 'commands' && <CommandCenterView />}
          {activeSection === 'memory' && <MemoryView />}
          {activeSection === 'tasks' && <TasksView />}
          {activeSection === 'skills' && <SkillsView />}
          {activeSection === 'settings' && <SettingsView />}
        </div>
      )}

      {/* Collapsible Conversation Transcript */}
      <TranscriptDrawer />
    </div>
  );
}

export default function App() {
  const nativeOrb = window.projectXOrb;
  return (
    <AssistantProvider nativeOrb={Boolean(nativeOrb)}>
      {nativeOrb ? <NativeOrb bridge={nativeOrb} /> : <WorkspaceShell />}
    </AssistantProvider>
  );
}
