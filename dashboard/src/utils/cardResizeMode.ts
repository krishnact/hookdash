type Listener = () => void;

let active = false;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setActive(next: boolean): void {
  if (active === next) return;
  active = next;
  document.body.classList.toggle('card-resize-mode', active);
  emit();
}

function syncFromKeyboard(e: KeyboardEvent): void {
  setActive(e.ctrlKey && e.shiftKey);
}

function clearMode(): void {
  setActive(false);
}

let started = false;

export function initCardResizeMode(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('keydown', syncFromKeyboard);
  window.addEventListener('keyup', syncFromKeyboard);
  window.addEventListener('blur', clearMode);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearMode();
  });
}

export function subscribeCardResizeMode(listener: Listener): () => void {
  initCardResizeMode();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getCardResizeMode(): boolean {
  return active;
}
