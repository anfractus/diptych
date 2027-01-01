import React, { useEffect, useRef, useState } from 'react';
import { Text, useInput } from 'ink';
import { isMouseInput } from '../terminal/mouse.js';
import chalk from 'chalk';
import { wrapLines } from '../render/markdown.js';

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (v: string) => void;
  focus: boolean;
  width: number;
  maxLines?: number;
  mask?: boolean;
  placeholder?: string;
}

/** Global ctrl shortcuts; the input box lets these through. */
const GLOBAL_CTRL = new Set(['c', 'n', 'p', 't', 'r', 'l']);

export function visibleInputLines(value: string, width: number, maxLines: number, mask = false): number {
  const shown = mask ? '•'.repeat(value.length) : value.replace(/\n/g, '⏎');
  return Math.min(maxLines, Math.max(1, wrapLines(`${shown} `, width).length));
}

export function TextInput({ value, onChange, onSubmit, focus, width, maxLines = 5, mask, placeholder }: Props) {
  const [cursor, setCursor] = useState(value.length);
  // The value this input last produced. Any other value was set from outside (cleared
  // after sending, a refused message left to send later, a command recalled), and the
  // cursor goes to its end, so what is typed next follows it.
  const own = useRef(value);
  const outside = value !== own.current;
  const pos = outside ? value.length : Math.min(cursor, value.length);
  useEffect(() => {
    if (value === own.current) return;
    own.current = value;
    setCursor(value.length);
  }, [value]);
  const edit = (next: string, at: number) => {
    own.current = next;
    onChange(next);
    setCursor(at);
  };

  useInput(
    (input, key) => {
      if (key.ctrl && GLOBAL_CTRL.has(input)) return;
      // A mouse report that arrived as the mouse was being turned off is not text.
      if (isMouseInput(input)) return;
      if (key.tab || key.escape || key.upArrow || key.downArrow || key.pageUp || key.pageDown) return;

      if (key.return) {
        if (key.meta) return edit(value.slice(0, pos) + '\n' + value.slice(pos), pos + 1);
        // What the box shows next is up to the one it is sent to (see above).
        onSubmit(value);
        return;
      }
      if (key.leftArrow) return setCursor(Math.max(0, pos - 1));
      if (key.rightArrow) return setCursor(Math.min(value.length, pos + 1));
      if (key.ctrl && input === 'a') return setCursor(0);
      if (key.ctrl && input === 'e') return setCursor(value.length);
      if (key.ctrl && input === 'u') return edit(value.slice(pos), 0);
      if (key.ctrl && input === 'w') {
        const before = value.slice(0, pos).replace(/\S+\s*$/, '');
        return edit(before + value.slice(pos), before.length);
      }
      if (key.backspace || key.delete) {
        if (pos === 0) return;
        return edit(value.slice(0, pos - 1) + value.slice(pos), pos - 1);
      }
      if (key.ctrl || key.meta || !input) return;
      // Keep line breaks in pasted text (\r\n → \n).
      const text = input.replace(/\r\n?/g, '\n');
      edit(value.slice(0, pos) + text + value.slice(pos), pos + text.length);
    },
    { isActive: focus },
  );

  if (!value && placeholder) {
    // Pass a single string: Ink sometimes doesn't re-measure child parts added later.
    const text = (focus ? chalk.inverse(' ') : ' ') + chalk.gray(placeholder);
    return <Text wrap="truncate-end">{text}</Text>;
  }

  const shown = mask ? '•'.repeat(value.length) : value.replace(/\n/g, '⏎');
  const before = shown.slice(0, pos);
  const at = shown[pos] ?? ' ';
  const after = shown.slice(pos + 1);
  const composed = focus ? before + chalk.inverse(at) + after : shown;
  const lines = wrapLines(composed, width);
  return <Text>{lines.slice(-maxLines).join('\n')}</Text>;
}
