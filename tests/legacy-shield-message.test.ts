import { describe, expect, it } from 'vitest';
import { outcomeOf } from '../mcp-server/src/tools/types.js';

const LEGACY = 'MOUSE_MOVEMENT_LOCK_UNAVAILABLE: could not install the input shield, so the tool action was not sent.';

describe('legacy shield refusal', () => {
  it('enriches the bare pre-diagnosis message with cause and remedy', () => {
    const result = outcomeOf({ success: false, error: LEGACY });
    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    expect(text).toContain(LEGACY);
    expect(text).toContain('older extension build');
    expect(text).toContain('chrome://extensions');
    expect(text).toContain('Load unpacked');
  });

  it('leaves the current full shield message untouched', () => {
    const full = `${LEGACY} The mouse-movement lock is on. Fix: reload the extension (chrome://extensions).`;
    const result = outcomeOf({ success: false, error: full });
    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    expect(text).toBe(full);
  });
});
