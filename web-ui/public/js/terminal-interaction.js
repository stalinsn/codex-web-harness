import { toast } from './dom.js';

export function webLink(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

export function openTerminalLink(event, value) {
  event.preventDefault();
  const url = webLink(value);
  if (url) window.open(url.href, '_blank', 'noopener,noreferrer');
}

export async function copyTerminalText(value) {
  try {
    await navigator.clipboard.writeText(value);
    toast('Copiado.');
  } catch {
    toast('Não foi possível copiar para a área de transferência.', 'error');
  }
}

export function bindTerminalInteraction(term, activate = openTerminalLink) {
  term.options.linkHandler = { activate };
  if (window.WebLinksAddon) term.loadAddon(new window.WebLinksAddon.WebLinksAddon(activate));
  term.attachCustomKeyEventHandler((event) => {
    if (event.altKey || (!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 'c' || !term.hasSelection()) return true;
    event.preventDefault();
    if (event.type === 'keydown') void copyTerminalText(term.getSelection());
    return false;
  });
}
