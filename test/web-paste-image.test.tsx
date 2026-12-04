// @vitest-environment happy-dom
/** @jsxImportSource preact */
// Pasting an image into New request: it is saved through onAttach, its path lands in the text at
// the cursor, a preview shows, and Add request waits for the upload. Text pastes are left alone.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { NewRequestDialog } from '../web/src/App';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const imageItem = (f: File) => ({ kind: 'file', type: f.type, getAsFile: () => f });
const textItem = () => ({ kind: 'string', type: 'text/plain', getAsFile: () => null });

describe('New request: paste an image', () => {
  it('uploads the image, inserts its path at the cursor and shows a preview', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:preview', revokeObjectURL: () => undefined }));
    let release!: (p: string) => void;
    const onAttach = vi.fn(() => new Promise<string>((r) => (release = r)));
    render(<NewRequestDialog onClose={() => undefined} onCreate={async () => undefined} onAttach={onAttach} />);
    const ta = screen.getByLabelText('What do you want?') as HTMLTextAreaElement;
    fireEvent.input(ta, { target: { value: 'Fix the give page' } });
    ta.setSelectionRange(17, 17);
    const file = new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(ta, { clipboardData: { items: [textItem(), imageItem(file)] } });
    expect(onAttach).toHaveBeenCalledWith(file);
    expect((screen.getByRole('button', { name: /Add request/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Attaching image/)).toBeTruthy();
    release('board/attachments/20261203-170000-abcdef12.png');
    await waitFor(() => expect(ta.value).toBe('Fix the give page\n[Pasted image: board/attachments/20261203-170000-abcdef12.png — open this file to see it]\n'));
    expect((screen.getByAltText(/Pasted image/) as HTMLImageElement).src).toBe('blob:preview');
    expect((screen.getByRole('button', { name: /Add request/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a text-only paste is not intercepted; a failed upload shows its error', async () => {
    const onAttach = vi.fn(() => Promise.reject(new Error('Images are limited to 5 MB.')));
    render(<NewRequestDialog onClose={() => undefined} onCreate={async () => undefined} onAttach={onAttach} />);
    const ta = screen.getByLabelText('What do you want?');
    fireEvent.paste(ta, { clipboardData: { items: [textItem()] } });
    expect(onAttach).not.toHaveBeenCalled();
    fireEvent.paste(ta, { clipboardData: { items: [imageItem(new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }))] } });
    await waitFor(() => expect(screen.getByText('Images are limited to 5 MB.')).toBeTruthy());
  });
});
