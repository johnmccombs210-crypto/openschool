export function writeU64Be(view: DataView, offset: number, value: number | bigint): void {
  const integer = typeof value === "bigint" ? value : BigInt(Math.max(0, Math.floor(value)));
  const bounded = integer < 0n
    ? 0n
    : integer > 0xffff_ffff_ffff_ffffn
      ? 0xffff_ffff_ffff_ffffn
      : integer;
  view.setBigUint64(offset, bounded, false);
}

export function encodeInputPacket(kind: number, fields: number[], timestampUs: number | bigint): Uint8Array {
  const packet = new Uint8Array(kind === 7 || kind === 10 ? 22 : 18);
  const view = new DataView(packet.buffer);
  view.setUint32(0, kind, true);
  if (kind === 3 || kind === 4) {
    view.setUint16(4, fields[0] ?? 0, false);
    view.setUint16(6, fields[1] ?? 0, false);
    view.setUint16(8, 0, false);
    writeU64Be(view, 10, timestampUs);
    return packet;
  }
  if (kind === 8 || kind === 9) {
    view.setUint8(4, fields[0] ?? 0);
    view.setUint8(5, 0);
    view.setUint32(6, 0, false);
    writeU64Be(view, 10, timestampUs);
    return packet;
  }
  if (kind === 7 || kind === 10) {
    view.setInt32(4, fields[0] ?? 0, false);
    view.setInt32(8, fields[1] ?? 0, false);
    packet.set([0, 0, 0, 0, 0, 0], 12);
    writeU64Be(view, 14, timestampUs);
    return packet;
  }
  throw new RangeError(`Unsupported browser input event type ${kind}`);
}

export function encodeGamepadPacket(
  controllerId: number,
  buttons: number,
  leftTrigger: number,
  rightTrigger: number,
  leftX: number,
  leftY: number,
  rightX: number,
  rightY: number,
  timestampUs: number | bigint,
  bitmap = 0x0101,
): Uint8Array {
  const packet = new Uint8Array(38);
  const view = new DataView(packet.buffer);
  view.setUint32(0, 12, true);
  view.setUint16(4, 26, true);
  view.setUint16(6, controllerId & 3, true);
  view.setUint16(8, bitmap, true);
  view.setUint16(10, 20, true);
  view.setUint16(12, buttons, true);
  view.setUint16(14, (leftTrigger & 0xff) | ((rightTrigger & 0xff) << 8), true);
  view.setInt16(16, leftX, true);
  view.setInt16(18, leftY, true);
  view.setInt16(20, rightX, true);
  view.setInt16(22, rightY, true);
  view.setUint16(24, 0, true);
  view.setUint16(26, 85, true);
  view.setUint16(28, 0, true);
  writeU64Be(view, 30, timestampUs);
  return packet;
}

export function keyVirtualCode(code: string): number | null {
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
  if (/^Numpad[0-9]$/.test(code)) return code.charCodeAt(6);
  const functionKey = code.match(/^F([1-9]|1[0-2])$/);
  if (functionKey) return 0x70 + Number(functionKey[1]) - 1;
  const map: Record<string, number> = {
    Escape: 0x1b, Enter: 0x0d, NumpadEnter: 0x0d, Tab: 0x09, Space: 0x20, Backspace: 0x08,
    Insert: 0x2d, Delete: 0x2e, Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
    ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
    ShiftLeft: 0xa0, ShiftRight: 0xa1, ControlLeft: 0xa2, ControlRight: 0xa3,
    AltLeft: 0xa4, AltRight: 0xa5, MetaLeft: 0x5b, MetaRight: 0x5c,
    CapsLock: 0x14, NumLock: 0x90, ScrollLock: 0x91, PrintScreen: 0x2c, Pause: 0x13,
    Minus: 0xbd, Equal: 0xbb, BracketLeft: 0xdb, BracketRight: 0xdd, Backslash: 0xdc,
    Semicolon: 0xba, Quote: 0xde, Backquote: 0xc0, Comma: 0xbc, Period: 0xbe, Slash: 0xbf,
    NumpadAdd: 0x6b, NumpadSubtract: 0x6d, NumpadMultiply: 0x6a, NumpadDivide: 0x6f,
    NumpadDecimal: 0x6e,
  };
  return map[code] ?? null;
}

export function modifierMask(event: KeyboardEvent): number {
  return (event.shiftKey ? 1 : 0)
    | (event.ctrlKey ? 2 : 0)
    | (event.altKey ? 4 : 0)
    | (event.metaKey ? 8 : 0);
}
