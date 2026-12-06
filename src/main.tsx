import {createRoot} from 'react-dom/client';
import './index.css';

const root = createRoot(document.getElementById('root')!);
const approval = window.projectXApproval;
if (approval) {
  document.documentElement.classList.add('native-approval-host');
  void import('./components/NativeApproval').then(({ default: NativeApproval }) => root.render(<NativeApproval bridge={approval} />));
} else {
  if (window.projectXOrb) document.documentElement.classList.add('native-orb-host');
  void import('./App').then(({ default: App }) => root.render(<App />));
}
