import { $, toast } from './dom.js';

const checkIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
const copyIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg>';
const resetTimers = new WeakMap();

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch { /* Try the selection based fallback below. */ }

  if (typeof document.execCommand !== 'function') throw new Error('A cópia não está disponível neste navegador.');
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.append(field);
  field.focus();
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('Não consegui copiar o bloco de código.');
}

// Quotes (> …) in answers get their own copy button: they are usually prompts to paste.
function addQuoteButtons(root) {
  for (const quote of root.querySelectorAll('blockquote:not([data-copy-ready])')) {
    if (quote.closest('.composer, textarea')) continue;
    quote.dataset.copyReady = '1';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quote-copy';
    button.dataset.copyQuote = '';
    button.title = 'Copiar citação';
    button.setAttribute('aria-label', 'Copiar citação');
    button.innerHTML = copyIcon;
    quote.append(button);
  }
}

export function bindCodeCopy() {
  const messages = $('#messages');
  addQuoteButtons(messages);
  new MutationObserver(() => addQuoteButtons(messages)).observe(messages, { childList: true, subtree: true });
  messages.addEventListener('click', async (event) => {
    const quoteButton = event.target.closest('[data-copy-quote]');
    if (quoteButton) {
      const quote = quoteButton.closest('blockquote');
      const clone = quote.cloneNode(true);
      clone.querySelectorAll('.quote-copy').forEach((b) => b.remove());
      try {
        await copyText((clone.innerText || clone.textContent || '').trim());
        quoteButton.innerHTML = checkIcon; quoteButton.classList.add('copied');
        setTimeout(() => { if (quoteButton.isConnected) { quoteButton.innerHTML = copyIcon; quoteButton.classList.remove('copied'); } }, 1400);
      } catch (error) { toast(error.message || 'Não consegui copiar.', 'error'); }
      return;
    }
    const button = event.target.closest('[data-copy-code]');
    if (!button) return;
    const code = button.closest('.code-block')?.querySelector('code');
    if (!code) return;

    try {
      await copyText(code.textContent || '');
      clearTimeout(resetTimers.get(button));
      button.innerHTML = checkIcon;
      button.title = 'Copiado';
      button.setAttribute('aria-label', 'Código copiado');
      button.classList.add('copied');
      resetTimers.set(button, setTimeout(() => {
        if (!button.isConnected) return;
        button.innerHTML = copyIcon;
        button.title = 'Copiar código';
        button.setAttribute('aria-label', 'Copiar bloco de código');
        button.classList.remove('copied');
      }, 1400));
    } catch (error) {
      toast(error.message || 'Não consegui copiar o bloco de código.', 'error');
    }
  });
}
