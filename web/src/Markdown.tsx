// The ONLY component allowed to render HTML (architecture.md "Rendering untrusted text", D-36).
import { useMemo } from 'preact/hooks';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { isSafeHref } from './links';

const marked = new Marked({ gfm: true, breaks: false });
// Raw HTML in markdown is rendered as escaped text, never as HTML. HTML comments (e.g. the init
// templates' <!-- guidance --> lines) are dropped; html tokens never come from code blocks/spans,
// so comments shown as code stay visible.
export function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}
marked.use({
  renderer: {
    html({ text }: { text: string }) {
      const rest = stripHtmlComments(text);
      if (!rest.trim()) return '';
      return rest.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
  },
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const href = node.getAttribute('href') ?? '';
    if (!isSafeHref(href)) node.removeAttribute('href');
    node.setAttribute('rel', 'noopener noreferrer');
    if (/^https?:/i.test(href)) node.setAttribute('target', '_blank');
  }
});

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(text ?? '', { async: false }) as string;
    return DOMPurify.sanitize(raw, {
      FORBID_TAGS: ['img', 'style', 'iframe', 'form', 'input', 'svg', 'math'],
      FORBID_ATTR: ['style', 'srcset'],
      ALLOW_DATA_ATTR: false,
    });
  }, [text]);
  return <div class="md" dangerouslySetInnerHTML={{ __html: html }} />;
}
